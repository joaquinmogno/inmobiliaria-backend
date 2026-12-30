import { resolvePaymentCard } from '../services/credit-card.service';
import { Router } from 'express';
import { invalidatePerformanceCache } from '../services/performance-cache.service';
import { financialError, financialOperation } from '../services/financial-operation.service';
import { getTenantCollectionStateByCurrency, getOwnerPaymentStateByCurrency, liquidationCurrencyRelations } from '../services/liquidation-currency.service';
import { AuthRequest, requireRecentAuthentication } from '../middlewares/auth.middleware';
import { Decimal } from '@prisma/client/runtime/library';
import { DestinoCreditoInquilino, EstadoCreditoInquilino, EstadoLiquidacion, Prisma } from '@prisma/client';
import { auditService } from '../services/audit.service';
import { validateBody } from '../middlewares/validation.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { formatCurrency } from '../utils/currency';
import { argentinaTodayAsDate, assertOperationalDateIsNotFuture, parseDateOnly } from '../utils/argentina-date';
import { ajusteLiquidacionSchema, aplicarCreditoInquilinoSchema } from '../validation/liquidaciones.schemas';
import { assertCashPeriodOpen } from '../services/cash-closing.service';
import { issuedCreditAmounts, getOwnerPaymentSettlement, getTenantSettlement } from '../services/tenant-credit.service';
import { syncInstallmentsForLiquidationSettlement } from '../services/installment-plan-lifecycle.service';
import { createLiquidationVoucherSnapshot } from '../services/liquidation-voucher.service';
import { calculateLiquidationAdjustment } from '../services/liquidation-adjustment.service';

const router = Router();

const applyTenantCredit = async ({
    tx,
    creditId,
    liquidacionDestinoId,
    montoSolicitado,
    inmobiliariaId,
    usuarioId
}: {
    tx: Prisma.TransactionClient;
    creditId: number;
    liquidacionDestinoId: number;
    montoSolicitado: Decimal;
    inmobiliariaId: number;
    usuarioId: number;
}) => {
    const credit = await tx.creditoInquilino.findFirst({
        where: { id: creditId, inmobiliariaId, estado: EstadoCreditoInquilino.DISPONIBLE },
        include: { liquidacionOrigen: { select: { id: true } } }
    });
    if (!credit) throw Object.assign(new Error('El saldo a favor no está disponible'), { statusCode: 409, code: 'TENANT_CREDIT_NOT_AVAILABLE' });
    if (credit.liquidacionOrigenId === liquidacionDestinoId) {
        throw Object.assign(new Error('El saldo a favor debe aplicarse a otra liquidación'), { statusCode: 409, code: 'TENANT_CREDIT_SAME_LIQUIDATION' });
    }

    const destination = await tx.liquidacion.findFirst({
        where: {
            id: liquidacionDestinoId,
            inmobiliariaId,
            contratoId: credit.contratoId,
            moneda: credit.moneda,
            estado: EstadoLiquidacion.CONFIRMADA
        },
        include: { pagos: { where: { anuladoEn: null } }, aplicacionesCredito: true, creditosInquilinoOrigen: issuedCreditAmounts, movimientos: liquidationCurrencyRelations.movimientos }
    });
    if (!destination) throw Object.assign(new Error('La liquidación destino no corresponde al mismo contrato, moneda o estado'), { statusCode: 409, code: 'TENANT_CREDIT_INVALID_TARGET' });

    const { movimientos, creditosInquilinoOrigen, ...target } = destination;
    const { saldo: saldoDestino } = getTenantSettlement(destination);
    if (saldoDestino.lessThanOrEqualTo(0)) throw Object.assign(new Error('La liquidación destino no tiene saldo pendiente'), { statusCode: 409, code: 'TENANT_CREDIT_TARGET_WITHOUT_DEBT' });
    if (montoSolicitado.greaterThan(credit.saldoPendiente) || montoSolicitado.greaterThan(saldoDestino)) {
        throw Object.assign(new Error(`El importe supera el saldo a favor o la deuda de destino (${formatCurrency(Decimal.min(credit.saldoPendiente, saldoDestino).toString(), credit.moneda)})`), { statusCode: 409, code: 'TENANT_CREDIT_AMOUNT_EXCEEDS_BALANCE' });
    }

    const application = await tx.aplicacionCreditoInquilino.create({
        data: { creditoInquilinoId: credit.id, liquidacionId: target.id, monto: montoSolicitado, creadoPorId: usuarioId }
    });
    const nuevoSaldoCredito = new Decimal(credit.saldoPendiente.toString()).minus(montoSolicitado);
    await tx.creditoInquilino.update({
        where: { id: credit.id },
        data: {
            saldoPendiente: nuevoSaldoCredito,
            estado: nuevoSaldoCredito.isZero() ? EstadoCreditoInquilino.APLICADO : EstadoCreditoInquilino.DISPONIBLE
        }
    });
    await tx.liquidacion.update({
        where: { id: target.id },
        data: {
            estadoCobroInquilino: getTenantCollectionStateByCurrency({
                ...target, movimientos, creditosInquilinoOrigen,
                aplicacionesCredito: [...target.aplicacionesCredito, application]
            }),
            version: { increment: 1 }
        }
    });
    await syncInstallmentsForLiquidationSettlement({ tx, liquidacionId: target.id, usuarioId });

    return { application, target, nuevoSaldoCredito };
};

const releaseCreditApplicationsForCorrection = async ({
    tx,
    liquidacionId,
    montoALiberar
}: {
    tx: Prisma.TransactionClient;
    liquidacionId: number;
    montoALiberar: Decimal;
}) => {
    let restante = montoALiberar;
    const applications = await tx.aplicacionCreditoInquilino.findMany({
        where: { liquidacionId },
        include: { creditoInquilino: true },
        orderBy: [{ fechaAplicacion: 'desc' }, { id: 'desc' }]
    });

    for (const application of applications) {
        if (restante.lessThanOrEqualTo(0)) break;
        const montoAplicado = new Decimal(application.monto.toString());
        const montoALiberarDeAplicacion = Decimal.min(restante, montoAplicado);
        const saldoAplicacion = montoAplicado.minus(montoALiberarDeAplicacion);
        if (saldoAplicacion.isZero()) {
            await tx.aplicacionCreditoInquilino.delete({ where: { id: application.id } });
        } else {
            await tx.aplicacionCreditoInquilino.update({ where: { id: application.id }, data: { monto: saldoAplicacion } });
        }
        await tx.creditoInquilino.update({
            where: { id: application.creditoInquilinoId },
            data: {
                saldoPendiente: { increment: montoALiberarDeAplicacion },
                estado: EstadoCreditoInquilino.DISPONIBLE
            }
        });
        restante = restante.minus(montoALiberarDeAplicacion);
    }
    if (restante.greaterThan(0)) {
        throw Object.assign(new Error('No se pudo liberar el saldo a favor aplicado'), { statusCode: 409, code: 'TENANT_CREDIT_RELEASE_INCOMPLETE' });
    }
};

// Nota de crédito/débito: conserva el documento de ajuste y, si el inquilino
// ya había pagado de más, liquida ese excedente como devolución, saldo a favor
// o compensación contra otra liquidación. Nunca se duplica la deuda.
router.post('/:id/ajustes', requirePermission('liquidaciones.ajustar'), requireRecentAuthentication, validateBody(ajusteLiquidacionSchema, 'INVALID_ADJUSTMENT'), async (req, res) => {
    const liquidacionId = Number(req.params.id);
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const {
        tipo, concepto, motivo, montoInquilino, montoPropietario,
        destinoCredito, liquidacionDestinoId, fechaDevolucion, metodoDevolucion, tarjetaIdDevolucion, cuentaBancariaIdDevolucion, observacionesDevolucion
    } = req.body;
    try {
        const result = await financialOperation(req as AuthRequest, async tx => {
            const liquidation = await tx.liquidacion.findFirst({
                where: { id: liquidacionId, inmobiliariaId },
                include: {
                    pagos: { where: { anuladoEn: null }, select: { monto: true, moneda: true } },
                    aplicacionesCredito: true,
                    creditosInquilinoOrigen: issuedCreditAmounts,
                    pagosPropietario: { where: { anuladoEn: null }, select: { monto: true, moneda: true } }
                }
            });
            if (!liquidation) throw Object.assign(new Error('Liquidación no encontrada'), { statusCode: 404, code: 'LIQUIDATION_NOT_FOUND' });
            if (liquidation.estado !== EstadoLiquidacion.CONFIRMADA) throw Object.assign(new Error('Sólo una liquidación confirmada admite ajustes'), { statusCode: 409, code: 'LIQUIDATION_NOT_CONFIRMED' });

            if (req.body.expectedVersion !== undefined && req.body.expectedVersion !== liquidation.version) {
                throw Object.assign(new Error('La liquidación cambió. Revisá los saldos actualizados antes de emitir el ajuste.'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }

            const adjustmentAmounts = calculateLiquidationAdjustment({
                tipo,
                montoInquilino,
                montoPropietario
            });
            const {
                montoInquilino: tenantAdjustment,
                montoPropietario: ownerAdjustment,
                impactoInquilino,
                impactoPropietario,
                montoHistorico
            } = adjustmentAmounts;
            const correctedTenant = new Decimal(liquidation.netoACobrar.toString()).plus(impactoInquilino);
            if (correctedTenant.lessThan(liquidation.montoAlquilerAnticipado || 0)) throw Object.assign(new Error('La corrección no puede reducir el alquiler cubierto por un anticipo recibido por el propietario. Revisá el anticipo antes de continuar.'), { statusCode: 409, code: 'ADJUSTMENT_BELOW_PREPAID_RENT' });
            const correctedOwner = new Decimal(liquidation.montoPropietario.toString()).plus(impactoPropietario);
            if (correctedTenant.lessThan(0) || (!Number(liquidation.montoAlquilerAnticipado) && correctedOwner.lessThan(0))) throw Object.assign(new Error('El ajuste dejaría un importe negativo'), { statusCode: 409, code: 'NEGATIVE_ADJUSTED_TOTAL' });
            if (correctedTenant.greaterThan('99999999.99') || correctedOwner.abs().greaterThan('99999999.99')) {
                throw Object.assign(new Error('El total ajustado supera el máximo de 99.999.999,99.'), { statusCode: 409, code: 'ADJUSTED_TOTAL_OUT_OF_RANGE' });
            }
            const { pagado: ownerAlreadyPaid } = getOwnerPaymentSettlement(liquidation);
            const correctedOwnerSettlement = getOwnerPaymentSettlement({ ...liquidation, montoPropietario: correctedOwner, pagosPropietario: [], cobradoPropietarioARS: 0, cobradoPropietarioUSD: 0 });
            const ownerCollected = liquidation.moneda === 'ARS' ? liquidation.cobradoPropietarioARS : liquidation.cobradoPropietarioUSD;
            if (Number(ownerCollected) > 0 && new Decimal(ownerCollected).greaterThan(correctedOwnerSettlement.saldoACobrar)) throw Object.assign(new Error('La corrección reduciría el saldo del propietario por debajo de lo ya cobrado. Anulá primero el cobro que corresponda.'), { statusCode: 409, code: 'OWNER_COLLECTION_EXCEEDS_CORRECTED_TOTAL' });
            if (ownerAlreadyPaid.greaterThan(correctedOwnerSettlement.saldo)) {
                throw Object.assign(new Error('El ajuste reduciría el importe del propietario por debajo de lo ya entregado. Registrá primero la devolución o la corrección de esa entrega.'), {
                    statusCode: 409, code: 'OWNER_PAYMENT_EXCEEDS_CORRECTED_TOTAL'
                });
            }

            const settlementBeforeCorrection = getTenantSettlement(liquidation);
            const excessSettlement = Decimal.max(new Decimal(0), settlementBeforeCorrection.totalAplicado.minus(correctedTenant));
            const cashExcess = Decimal.max(new Decimal(0), settlementBeforeCorrection.pagos.minus(correctedTenant.minus(liquidation.montoAlquilerAnticipado || 0)));
            const creditApplicationExcess = excessSettlement.minus(cashExcess);

            // Si una parte del excedente provenía de otro saldo a favor, se lo
            // devuelve a su crédito de origen antes de generar un nuevo crédito.
            if (creditApplicationExcess.greaterThan(0)) {
                await releaseCreditApplicationsForCorrection({ tx, liquidacionId, montoALiberar: creditApplicationExcess });
            }

            if (cashExcess.greaterThan(0) && tipo !== 'CREDITO') {
                throw Object.assign(new Error('Sólo una nota de crédito al inquilino puede generar un saldo a favor'), { statusCode: 409, code: 'INVALID_TENANT_CREDIT_SETTLEMENT' });
            }
            if (cashExcess.greaterThan(0) && !destinoCredito) {
                throw Object.assign(new Error('Elegí si el excedente se devuelve, queda a favor o se compensa'), { statusCode: 409, code: 'TENANT_CREDIT_DESTINATION_REQUIRED' });
            }

            const adjustment = await tx.ajusteLiquidacion.create({
                // `monto` conserva compatibilidad histórica. Los importes
                // documentales reales son los específicos de cada parte.
                data: {
                    liquidacionId,
                    tipo,
                    concepto,
                    motivo,
                    monto: montoHistorico,
                    montoInquilino: tenantAdjustment,
                    montoPropietario: ownerAdjustment,
                    moneda: liquidation.moneda,
                    impactoInquilino,
                    impactoPropietario,
                    creadoPorId: usuarioId
                }
            });

            let creditoInquilino: { id: number; montoOriginal: Decimal; saldoPendiente: Decimal; destino: DestinoCreditoInquilino; estado: EstadoCreditoInquilino } | null = null;
            let compensacion: unknown = null;
            if (cashExcess.greaterThan(0)) {
                const credit = await tx.creditoInquilino.create({
                    data: {
                        liquidacionOrigenId: liquidation.id,
                        ajusteLiquidacionId: adjustment.id,
                        contratoId: liquidation.contratoId,
                        inmobiliariaId,
                        montoOriginal: cashExcess,
                        saldoPendiente: cashExcess,
                        moneda: liquidation.moneda,
                        destino: destinoCredito!,
                        creadoPorId: usuarioId
                    }
                });

                if (destinoCredito === 'DEVOLUCION') {
                    const refundDate = fechaDevolucion ? parseDateOnly(fechaDevolucion) : argentinaTodayAsDate();
                    assertOperationalDateIsNotFuture(refundDate, 'La fecha de devolución');
                    const refundCard = await resolvePaymentCard(tx, { inmobiliariaId, ambito: 'CAJA', metodoPago: metodoDevolucion, tarjetaId: req.body.tarjetaIdDevolucion });
                    const refundAccount = metodoDevolucion === 'EFECTIVO' ? 'CAJA' : metodoDevolucion === 'TARJETA_CREDITO' ? 'TARJETA' : 'BANCO';
                    const cuentaBancariaDevolucion = refundAccount !== 'BANCO' ? null : await tx.cuentaBancaria.findFirst({
                        where: { id: cuentaBancariaIdDevolucion, inmobiliariaId, activa: true, moneda: liquidation.moneda },
                        select: { id: true }
                    });
                    if (refundAccount === 'BANCO' && !cuentaBancariaDevolucion) {
                        throw Object.assign(new Error('Seleccioná una cuenta bancaria activa de la misma moneda para la devolución.'), { statusCode: 400, code: 'BANK_ACCOUNT_REQUIRED' });
                    }
                    await assertCashPeriodOpen(tx, { inmobiliariaId, fecha: refundDate, cuenta: refundAccount, moneda: liquidation.moneda, cuentaBancariaId: cuentaBancariaDevolucion?.id });
                    const refundMovement = await tx.movimientoCaja.create({
                        data: {
                            inmobiliariaId,
                            tipo: 'EGRESO',
                            concepto: `Devolución saldo a favor - Liquidación #${liquidation.id}`,
                            monto: cashExcess,
                            moneda: liquidation.moneda,
                            fecha: refundDate,
                            metodoPago: metodoDevolucion,
                            cuenta: refundAccount,
                            ...refundCard,
                            cuentaBancariaId: cuentaBancariaDevolucion?.id,
                            observaciones: observacionesDevolucion || `Nota de crédito #${adjustment.id}: ${concepto}`,
                            creadoPorId: usuarioId,
                            contratoId: liquidation.contratoId,
                            liquidacionId: liquidation.id
                        }
                    });
                    creditoInquilino = await tx.creditoInquilino.update({
                        where: { id: credit.id },
                        data: { saldoPendiente: new Decimal(0), estado: EstadoCreditoInquilino.DEVUELTO, movimientoDevolucionId: refundMovement.id }
                    });
                } else if (destinoCredito === 'COMPENSACION') {
                    const applied = await applyTenantCredit({
                        tx,
                        creditId: credit.id,
                        liquidacionDestinoId: liquidacionDestinoId!,
                        montoSolicitado: cashExcess,
                        inmobiliariaId,
                        usuarioId
                    });
                    creditoInquilino = await tx.creditoInquilino.findUniqueOrThrow({ where: { id: credit.id } });
                    compensacion = { liquidacionDestinoId: applied.target.id, monto: applied.application.monto.toString() };
                } else {
                    creditoInquilino = credit;
                }
            }

            const currentSource = await tx.liquidacion.findUniqueOrThrow({
                where: { id: liquidacionId },
                include: liquidationCurrencyRelations
            });
            const updated = await tx.liquidacion.update({
                where: { id: liquidacionId },
                data: {
                    netoACobrar: correctedTenant,
                    montoPropietario: correctedOwner,
                    estadoCobroInquilino: getTenantCollectionStateByCurrency({ ...currentSource, netoACobrar: correctedTenant }),
                    estadoPagoPropietario: getOwnerPaymentStateByCurrency({ ...currentSource, montoPropietario: correctedOwner }),
                    version: { increment: 1 }
                }
            });
            await syncInstallmentsForLiquidationSettlement({ tx, liquidacionId, usuarioId });
            const comprobante = await createLiquidationVoucherSnapshot({ tx, liquidacionId, inmobiliariaId, usuarioId, evento: 'AJUSTE' });
            await auditService.log({
                usuarioId, inmobiliariaId, accion: 'AJUSTAR_LIQUIDACION', entidad: 'Liquidacion', entidadId: liquidacionId, severidad: 'WARNING',
                detalle: JSON.stringify({ ajusteId: adjustment.id, moneda: liquidation.moneda, tipo, concepto, motivo, montoInquilino, montoPropietario, destinoCredito, liquidacionDestinoId })
            }, tx);
            return { adjustment, creditoInquilino, compensacion, liquidacion: updated, comprobante };
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(result);
    } catch (error) {
        const failure = financialError(error);
        res.status(failure.statusCode).json({ message: failure.message, code: failure.code });
    }
});

// Aplica un saldo a favor ya emitido a una liquidación pendiente del mismo
// contrato y moneda. No genera caja: compensa una deuda con dinero recibido antes.
router.post('/creditos-inquilino/:id/aplicar', requirePermission('liquidaciones.ajustar'), requireRecentAuthentication, validateBody(aplicarCreditoInquilinoSchema, 'INVALID_CREDIT_APPLICATION'), async (req, res) => {
    const creditId = Number(req.params.id);
    const { liquidacionDestinoId, monto } = req.body;
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    if (!Number.isInteger(creditId) || creditId <= 0) return res.status(400).json({ message: 'Saldo a favor inválido' });
    try {
        const result = await financialOperation(req as AuthRequest, async tx => {
            const applied = await applyTenantCredit({
                tx, creditId, liquidacionDestinoId, montoSolicitado: new Decimal(monto), inmobiliariaId, usuarioId
            });
            await auditService.log({
                usuarioId, inmobiliariaId, accion: 'APLICAR_SALDO_A_FAVOR', entidad: 'CreditoInquilino', entidadId: creditId,
                detalle: `Crédito aplicado a liquidación #${liquidacionDestinoId} por ${formatCurrency(monto, applied.target.moneda)}`
            }, tx);
            return applied;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(result);
    } catch (error) {
        const failure = financialError(error);
        res.status(failure.statusCode).json({ message: failure.message, code: failure.code });
    }
});

export default router;
