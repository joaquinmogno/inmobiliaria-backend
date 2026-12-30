import { issuedCreditAmounts } from '../services/tenant-credit.service';
import { resolvePaymentCard } from '../services/credit-card.service';
import { financialOperation, financialError } from '../services/financial-operation.service';
import { Router } from 'express';
import { invalidatePerformanceCache } from '../services/performance-cache.service';
import { prisma } from '../prisma';
import { AuthRequest, requireRecentAuthentication } from '../middlewares/auth.middleware';
import { Decimal } from '@prisma/client/runtime/library';
import { EstadoLiquidacion, OrigenPagoPropietario, Prisma } from '@prisma/client';
import { auditService } from '../services/audit.service';
import { validateBody } from '../middlewares/validation.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { userHasPermission } from '../services/permissions.service';
import { formatCurrency } from '../utils/currency';
import { argentinaTodayAsDate, assertOperationalDateIsNotFuture, parseDateOnly } from '../utils/argentina-date';
import { pagoPropietarioSchema, anulacionPagoPropietarioSchema } from '../validation/liquidaciones.schemas';
import { buildLiquidationCashConcept } from '../services/liquidacion-financial.service';
import { assertCashPeriodOpen, prepareCashCorrection } from '../services/cash-closing.service';
import { isValidBankAlias, isValidCbu, maskedBankDestination } from '../utils/bank-account';
import { getOutstandingOwnerAdvances } from '../services/owner-advance.service';
import { createLiquidationVoucherSnapshot } from '../services/liquidation-voucher.service';
import { getLiquidationCurrencySummaries, getOwnerPaymentStateByCurrency } from '../services/liquidation-currency.service';

const router = Router();

// Registra entregas parciales al propietario. Sólo se permite adelantar fondos
// antes de cobrar al inquilino a quien tenga la capacidad explícita.
router.patch('/:id/pagar-propietario', requirePermission('liquidaciones.pagar_propietario'), validateBody(pagoPropietarioSchema), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;
    const { fechaPago, metodoPago, tarjetaId, cuentaBancariaId, comprobante, observaciones, motivoAdelanto, propietarioId, monto, moneda, expectedVersion } = req.body;

    try {
        const paymentDate = fechaPago ? parseDateOnly(fechaPago) : argentinaTodayAsDate();
        assertOperationalDateIsNotFuture(paymentDate, 'La fecha de pago al propietario');
        const result = await financialOperation(req as AuthRequest, async (tx) => {
          const result = await (async () => {
            await tx.$queryRaw`SELECT id FROM "Liquidacion" WHERE id = ${Number(id)} AND "inmobiliariaId" = ${inmobiliariaId} FOR UPDATE`;
            const liquidacion = await tx.liquidacion.findFirst({
                where: { id: Number(id), inmobiliariaId },
                include: {
                    movimientos: true,
                    propietarioPago: true,
                    creditosInquilinoOrigen: issuedCreditAmounts,
                    pagos: { where: { anuladoEn: null }, select: { monto: true, moneda: true } },
                    pagosPropietario: { where: { anuladoEn: null }, select: { monto: true, moneda: true } },
                    contrato: {
                        include: {
                            propiedad: true,
                            propietarios: { where: { esPrincipal: true }, include: { persona: true } }
                        }
                    }
                }
            });

            if (!liquidacion) {
                throw Object.assign(new Error('Liquidación no encontrada'), { statusCode: 404 });
            }

            if (liquidacion.estado !== EstadoLiquidacion.CONFIRMADA) {
                throw Object.assign(new Error('La liquidación no admite nuevos pagos al propietario'), { statusCode: 409, code: 'INVALID_LIQUIDATION_STATE' });
            }

            const paymentCurrency = moneda || liquidacion.moneda;
            const currencySummary = getLiquidationCurrencySummaries(liquidacion).find(summary => summary.moneda === paymentCurrency);
            const montoPropietario = new Decimal(currencySummary?.montoPropietario || 0);
            const montoYaPagado = new Decimal(currencySummary?.pagadoPropietario || 0);
            const saldoPropietario = new Decimal(currencySummary?.saldoPropietario || 0);
            const montoAPagar = new Decimal(monto.toString());
            if (montoPropietario.lessThanOrEqualTo(0)) {
                throw Object.assign(new Error(`No hay importe pendiente para entregar al propietario en ${paymentCurrency}`), { statusCode: 409, code: 'OWNER_TOTAL_NOT_POSITIVE' });
            }
            if (montoAPagar.greaterThan(saldoPropietario)) {
                throw Object.assign(new Error(`El pago supera el saldo pendiente del propietario (${formatCurrency(saldoPropietario.toString(), paymentCurrency)})`), { statusCode: 409, code: 'OWNER_PAYMENT_EXCEEDS_BALANCE' });
            }
            const totalCobrado = new Decimal(currencySummary?.cobradoInquilino || 0);
            // Sólo el efectivo ya cobrado puede financiar esta entrega. El
            // excedente es capital propio expuesto, aunque el inquilino tenga
            // créditos aplicados que reduzcan su deuda documental.
            const coberturaDisponible = Decimal.max(new Decimal(0), totalCobrado.minus(montoYaPagado));
            const montoFondosCobrados = Decimal.min(montoAPagar, coberturaDisponible);
            const montoAdelantoPropio = montoAPagar.minus(montoFondosCobrados);
            const esAdelanto = montoAdelantoPropio.greaterThan(0);
            if (esAdelanto && !(await userHasPermission((req as AuthRequest).user!.id, (req as AuthRequest).user!.tipo, 'liquidaciones.adelantar_propietario'))) {
                throw Object.assign(new Error('No tenés permiso para adelantar fondos al propietario antes de cobrar al inquilino'), { statusCode: 403, code: 'OWNER_ADVANCE_PERMISSION_REQUIRED' });
            }
            if (esAdelanto && (!motivoAdelanto || motivoAdelanto.trim().length < 5)) {
                throw Object.assign(new Error('Indicá el motivo del adelanto de fondos propios'), { statusCode: 422, code: 'OWNER_ADVANCE_REASON_REQUIRED' });
            }
            if (esAdelanto) {
                const vencidos = (await getOutstandingOwnerAdvances(tx, inmobiliariaId))
                    .filter(adelanto => adelanto.contratoId === liquidacion.contratoId && adelanto.antiguedadDias > 30);
                if (vencidos.length) {
                    throw Object.assign(new Error('El contrato ya tiene adelantos con más de 30 días sin recuperar. Regularizalos o autorizá una excepción antes de generar otro adelanto.'), {
                        statusCode: 409, code: 'OWNER_ADVANCE_OVERDUE_BLOCKED'
                    });
                }
            }
            const principalOwner = liquidacion.propietarioPago
                || (liquidacion.contrato.propietarios.length === 1 ? liquidacion.contrato.propietarios[0].persona : null);
            if (!principalOwner) {
                throw Object.assign(new Error('La liquidación no tiene un destinatario histórico válido'), { statusCode: 409, code: 'OWNER_RECIPIENT_REQUIRED' });
            }
            if (principalOwner.id !== Number(propietarioId)) {
                throw Object.assign(new Error(`El pago debe registrarse a nombre de ${principalOwner.nombreCompleto}`), { statusCode: 409, code: 'OWNER_RECIPIENT_MISMATCH' });
            }
            const validCbu = Boolean(principalOwner.cbu && isValidCbu(principalOwner.cbu));
            const validAlias = Boolean(principalOwner.aliasBancario && isValidBankAlias(principalOwner.aliasBancario));
            if (metodoPago === 'TRANSFERENCIA' && !validCbu && !validAlias) {
                throw Object.assign(new Error(`No se puede registrar una transferencia: ${principalOwner.nombreCompleto} no tiene un CBU o alias válido informado`), {
                    statusCode: 409, code: 'OWNER_BANK_DESTINATION_REQUIRED'
                });
            }
            if (metodoPago === 'TRANSFERENCIA' && !principalOwner.titularidadBancariaVerificada) {
                throw Object.assign(new Error(`No se puede registrar una transferencia: falta confirmar la titularidad de la cuenta de ${principalOwner.nombreCompleto}`), {
                    statusCode: 409, code: 'OWNER_BANK_HOLDER_UNVERIFIED'
                });
            }
            const destinoBancario = metodoPago === 'TRANSFERENCIA'
                ? maskedBankDestination(validCbu ? principalOwner.cbu : null, validAlias ? principalOwner.aliasBancario : null)
                : null;
            const card = await resolvePaymentCard(tx, { inmobiliariaId, ambito: 'CAJA', metodoPago, tarjetaId });
            const cuentaPago = metodoPago === 'EFECTIVO' ? 'CAJA' : metodoPago === 'TARJETA_CREDITO' ? 'TARJETA' : 'BANCO';
            const cuentaBancaria = cuentaPago !== 'BANCO' ? null : await tx.cuentaBancaria.findFirst({ where: { id: cuentaBancariaId, inmobiliariaId, activa: true, moneda: paymentCurrency }, select: { id: true } });
            if (cuentaPago === 'BANCO' && !cuentaBancaria) throw Object.assign(new Error('Seleccioná una cuenta bancaria activa para la transferencia o cheque.'), { statusCode: 400, code: 'BANK_ACCOUNT_REQUIRED' });
            await assertCashPeriodOpen(tx, { inmobiliariaId, fecha: paymentDate, cuenta: cuentaPago, moneda: paymentCurrency, cuentaBancariaId: cuentaBancaria?.id });

            const cashMovement = await tx.movimientoCaja.create({
                data: {
                    inmobiliariaId,
                    tipo: 'EGRESO',
                    concepto: buildLiquidationCashConcept(`Pago a ${principalOwner.nombreCompleto}`, liquidacion),
                    monto: montoAPagar,
                    moneda: paymentCurrency,
                    fecha: paymentDate,
                    metodoPago: metodoPago || 'EFECTIVO',
                    cuenta: cuentaPago,
                    ...card,
                    cuentaBancariaId: cuentaBancaria?.id,
                    comprobante: comprobante || undefined,
                    observaciones: observaciones || undefined,
                    creadoPorId: (req as AuthRequest).user!.id,
                    contratoId: liquidacion.contratoId,
                    liquidacionId: liquidacion.id
                    , esPagoPropietario: true
                }
            });

            const nuevoMontoPagado = montoYaPagado.plus(montoAPagar);
            const pagoPropietario = await tx.pagoPropietario.create({
                data: {
                    liquidacionId: liquidacion.id,
                    propietarioId: principalOwner.id,
                    inmobiliariaId,
                    monto: montoAPagar,
                    moneda: paymentCurrency,
                    fechaPago: paymentDate,
                    metodoPago: metodoPago || 'EFECTIVO',
                    cuenta: cuentaPago,
                    comprobante: comprobante || undefined,
                    observaciones: observaciones || undefined,
                    motivoAdelanto: esAdelanto ? motivoAdelanto.trim() : undefined,
                    origen: montoAdelantoPropio.isZero()
                        ? OrigenPagoPropietario.FONDOS_COBRADOS
                        : montoFondosCobrados.isZero() ? OrigenPagoPropietario.ADELANTO_PROPIO : OrigenPagoPropietario.MIXTO,
                    montoFondosCobrados,
                    montoAdelantoPropio,
                    creadoPorId: (req as AuthRequest).user!.id,
                    movimientoCajaId: cashMovement.id
                }
            });
            const paymentStateSource = { ...liquidacion, pagosPropietario: [...liquidacion.pagosPropietario, pagoPropietario] };
            const estadoPagoPropietario = getOwnerPaymentStateByCurrency(paymentStateSource);
            const primarySummary = getLiquidationCurrencySummaries(paymentStateSource).find(summary => summary.moneda === liquidacion.moneda)!;

            const claimed = await tx.liquidacion.updateMany({
                where: { id: Number(id), inmobiliariaId, estado: EstadoLiquidacion.CONFIRMADA, ...(expectedVersion ? { version: expectedVersion } : {}) },
                data: {
                    estadoPagoPropietario,
                    montoPagadoPropietario: primarySummary.pagadoPropietario,
                    fechaPagoPropietario: paymentDate,
                    metodoPagoPropietario: metodoPago || 'EFECTIVO',
                    propietarioPagoId: principalOwner.id,
                    propietarioNombre: liquidacion.propietarioNombre || principalOwner.nombreCompleto,
                    pagoPropietarioMovimientoId: cashMovement.id,
                    version: { increment: 1 }
                }
            });
            if (claimed.count !== 1) {
                throw Object.assign(new Error('La liquidación cambió mientras registrabas la entrega. Actualizá la pantalla e intentá nuevamente'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }
            const actualizada = await tx.liquidacion.findUniqueOrThrow({ where: { id: liquidacion.id } });
            await createLiquidationVoucherSnapshot({ tx, liquidacionId: liquidacion.id, inmobiliariaId, usuarioId: (req as AuthRequest).user!.id, evento: 'PAGO_PROPIETARIO' });

            return {
                ...actualizada,
                montoPropietario: montoPropietario.toString(), montoPagadoPropietario: primarySummary.pagadoPropietario.toString(),
                saldoPropietario: String(getLiquidationCurrencySummaries(paymentStateSource).find(s => s.moneda === paymentCurrency)!.saldoPropietario), esAdelanto,
                moneda: paymentCurrency,
                propiedadDireccion: liquidacion.contrato?.propiedad?.direccion || 'Sin dirección',
                propietarioNombre: principalOwner.nombreCompleto,
                propietarioPagoId: principalOwner.id,
                pagoPropietarioMovimientoId: cashMovement.id,
                pagoPropietarioId: pagoPropietario.id,
                montoFondosCobrados: montoFondosCobrados.toString(),
                montoAdelantoPropio: montoAdelantoPropio.toString(),
                capitalPropioExpuesto: Decimal.max(new Decimal(0), nuevoMontoPagado.minus(totalCobrado)).toString(),
                periodoTexto: new Date(liquidacion.periodo).toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
                destinoBancario
            };
        })();

        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id,
            inmobiliariaId,
            accion: 'PAGO_PROPIETARIO',
            entidad: 'Liquidacion',
            entidadId: Number(id),
            detalle: `${result.esAdelanto ? 'Adelanto' : 'Pago'} a ${result.propietarioNombre} por ${formatCurrency(monto, result.moneda)}; pendiente para propietario: ${formatCurrency(result.saldoPropietario, result.moneda)} - ${result.propiedadDireccion} - ${result.periodoTexto}${result.destinoBancario ? ` - ${result.destinoBancario}` : ''}`
        }, tx);
          return result;
        });

        invalidatePerformanceCache(inmobiliariaId);
        res.json(result);
    } catch (error: any) {
        console.error(error);
        error = financialError(error);
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id, inmobiliariaId,
            accion: 'PAGO_PROPIETARIO', entidad: 'Liquidacion', entidadId: Number(id),
            detalle: error.message, resultado: 'FALLIDO', severidad: 'WARNING'
        });
        res.status(error.statusCode || 400).json({ message: error.message || 'Error al registrar pago al propietario', code: error.code });
    }
});

router.post(
    '/:id/pagos-propietario/:pagoId/anular',
    requirePermission('liquidaciones.anular_pago_propietario'),
    requireRecentAuthentication,
    validateBody(anulacionPagoPropietarioSchema),
    async (req, res) => {
        const liquidacionId = Number(req.params.id);
        const pagoPropietarioId = Number(req.params.pagoId);
        const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
        const { motivo } = req.body;
        if (!Number.isInteger(liquidacionId) || !Number.isInteger(pagoPropietarioId)) {
            return res.status(400).json({ message: 'Pago al propietario inválido' });
        }

        try {
            const result = await prisma.$transaction(async tx => {
                const pago = await tx.pagoPropietario.findFirst({
                    where: { id: pagoPropietarioId, liquidacionId, inmobiliariaId },
                    include: {
                        movimientoCaja: { include: { reversion: true } },
                        propietario: { select: { nombreCompleto: true } },
                        liquidacion: { select: { contratoId: true, montoPropietario: true } }
                    }
                });
                if (!pago) throw Object.assign(new Error('Entrega al propietario no encontrada'), { statusCode: 404, code: 'OWNER_PAYMENT_NOT_FOUND' });
                if (pago.anuladoEn) throw Object.assign(new Error('La entrega ya fue anulada'), { statusCode: 409, code: 'OWNER_PAYMENT_ALREADY_VOIDED' });
                if (!pago.movimientoCaja || pago.movimientoCaja.reversion) {
                    throw Object.assign(new Error('No se encontró el asiento reversible de esta entrega'), { statusCode: 409, code: 'OWNER_CASH_ENTRY_NOT_REVERSIBLE' });
                }

                const anulacionEn = new Date();
                const fechaCorreccion = argentinaTodayAsDate(anulacionEn);
                const { originalPeriodClosed } = await prepareCashCorrection(tx, {
                    inmobiliariaId, fechaCorreccion, movimientoOriginal: pago.movimientoCaja
                });
                const claimed = await tx.pagoPropietario.updateMany({
                    where: { id: pago.id, anuladoEn: null },
                    data: { anuladoEn: anulacionEn, anuladoPorId: usuarioId, motivoAnulacion: motivo, version: { increment: 1 } }
                });
                if (claimed.count !== 1) throw Object.assign(new Error('La entrega ya fue anulada'), { statusCode: 409, code: 'OWNER_PAYMENT_ALREADY_VOIDED' });
                // Un cierre no se reescribe: se mantiene el asiento original
                // y la contrapartida se registra en el período abierto actual.
                // Si el período sigue abierto, ambos asientos quedan fuera del
                // saldo económico al estar el original anulado.
                if (!originalPeriodClosed) {
                    await tx.movimientoCaja.update({
                        where: { id: pago.movimientoCaja.id },
                        data: { anuladoEn: anulacionEn, anuladoPorId: usuarioId, motivoAnulacion: motivo }
                    });
                }
                const reversal = await tx.movimientoCaja.create({
                    data: {
                        inmobiliariaId,
                        tipo: 'INGRESO',
                        concepto: `Reversión entrega a ${pago.propietario.nombreCompleto} - Liquidación #${liquidacionId}`,
                        monto: pago.monto,
                        moneda: pago.moneda,
                        fecha: fechaCorreccion,
                        metodoPago: pago.metodoPago,
                        cuenta: pago.cuenta,
                        cuentaBancariaId: pago.movimientoCaja.cuentaBancariaId,
                        tarjetaId: pago.movimientoCaja.tarjetaId,
                        tarjetaDescripcion: pago.movimientoCaja.tarjetaDescripcion,
                        observaciones: motivo,
                        creadoPorId: usuarioId,
                        contratoId: pago.liquidacion.contratoId,
                        liquidacionId,
                        esPagoPropietario: true,
                        reversionDeId: pago.movimientoCaja.id
                    }
                });
                const settlementSource = await tx.liquidacion.findUniqueOrThrow({
                    where: { id: liquidacionId },
                    include: {
                        movimientos: true,
                        creditosInquilinoOrigen: issuedCreditAmounts,
                        pagos: { where: { anuladoEn: null }, select: { monto: true, moneda: true } },
                        pagosPropietario: { where: { anuladoEn: null }, select: { monto: true, moneda: true } },
                        aplicacionesCredito: { select: { monto: true } }
                    }
                });
                const settlement = getLiquidationCurrencySummaries(settlementSource);
                const primarySettlement = settlement.find(summary => summary.moneda === settlementSource.moneda)!;
                const updated = await tx.liquidacion.update({
                    where: { id: liquidacionId },
                    data: {
                        estadoPagoPropietario: getOwnerPaymentStateByCurrency(settlementSource),
                        montoPagadoPropietario: primarySettlement.pagadoPropietario,
                        version: { increment: 1 }
                    }
                });
                await createLiquidationVoucherSnapshot({ tx, liquidacionId, inmobiliariaId, usuarioId, evento: 'ANULACION_PAGO_PROPIETARIO' });
                await auditService.log({
                    usuarioId, inmobiliariaId, accion: 'ANULAR_PAGO_PROPIETARIO', entidad: 'PagoPropietario', entidadId: pagoPropietarioId,
                    severidad: 'WARNING', detalle: `Entrega de propietario #${pagoPropietarioId} anulada. Motivo: ${motivo}.`
                }, tx);
                return {
                    liquidacion: updated,
                    pagoPropietarioId: pago.id,
                    movimientoReversion: reversal,
                    asientoHistoricoConservado: originalPeriodClosed
                };
            }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
            invalidatePerformanceCache(inmobiliariaId);
            res.json(result);
        } catch (error: any) {
            res.status(error.statusCode || 400).json({ message: error.message || 'No se pudo anular la entrega al propietario', code: error.code });
        }
    }
);

export default router;
