import { financialError } from '../services/financial-operation.service';
import { Router } from 'express';
import { invalidatePerformanceCache } from '../services/performance-cache.service';
import { prisma } from '../prisma';
import { AuthRequest } from '../middlewares/auth.middleware';
import { Decimal } from '@prisma/client/runtime/library';
import { EstadoLiquidacion, Prisma } from '@prisma/client';
import { auditService } from '../services/audit.service';
import { validateBody } from '../middlewares/validation.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { firstDayOfUtcMonth, monthNumber } from '../utils/argentina-date';
import { confirmacionLiquidacionSchema } from '../validation/liquidaciones.schemas';
import { getEffectiveRentForPeriod, recalculateLiquidationTotals } from '../services/liquidacion-financial.service';
import { getAgencyAdvanceExposure, getOwnerPaymentSettlement, getTenantSettlement } from '../services/tenant-credit.service';
import { createLiquidationVoucherSnapshot } from '../services/liquidation-voucher.service';
import { getLiquidationCurrencySummaries, getTenantCollectionStateByCurrency, getOwnerPaymentStateByCurrency } from '../services/liquidation-currency.service';

const router = Router();

// Confirmar liquidación (Borrador -> Pendiente de Pago)
router.patch('/:id/confirmar', requirePermission('liquidaciones.confirmar'), validateBody(confirmacionLiquidacionSchema), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const actualizada = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "Liquidacion" WHERE id = ${Number(id)} AND "inmobiliariaId" = ${inmobiliariaId} FOR UPDATE`;
            const liquidacion = await tx.liquidacion.findFirst({
                where: { id: Number(id), inmobiliariaId },
                include: {
                    movimientos: true,
                    contrato: {
                        include: {
                            propiedad: true,
                            propietarios: { where: { esPrincipal: true }, include: { persona: true } },
                            inquilinos: { where: { esPrincipal: true }, include: { persona: true } },
                            actualizaciones: {
                                select: { fechaActualizacion: true, fechaVigencia: true, montoAnterior: true }
                            }
                        }
                    }
                }
            });

            if (!liquidacion) throw Object.assign(new Error('Liquidación no encontrada'), { statusCode: 404 });

            if (liquidacion.estado !== 'BORRADOR') {
                throw Object.assign(new Error('Solo se pueden confirmar liquidaciones en estado borrador'), { statusCode: 409, code: 'LIQUIDATION_NOT_EDITABLE' });
            }

            if (liquidacion.contrato.propietarios.length !== 1 || liquidacion.contrato.inquilinos.length !== 1) {
                throw Object.assign(new Error('Definí un único propietario y un único inquilino principal antes de confirmar'), { statusCode: 409, code: 'MAIN_PARTIES_REQUIRED' });
            }

            const contract = liquidacion.contrato;
            if (contract.fechaEntregaLlaves && monthNumber(contract.fechaEntregaLlaves) === monthNumber(liquidacion.periodo) && !liquidacion.alquilerExcepcional) {
                throw Object.assign(new Error('Revisá y guardá manualmente el alquiler final por los días hasta la entrega de llaves. No se calcula automáticamente.'), { statusCode: 409, code: 'FINAL_RENT_MANUAL_REVIEW_REQUIRED' });
            }
            if (contract.fechaEntregaLlaves && liquidacion.periodo > firstDayOfUtcMonth(contract.fechaEntregaLlaves)) {
                throw Object.assign(new Error('No se pueden confirmar períodos posteriores a la entrega de llaves'), { statusCode: 409, code: 'PERIOD_AFTER_KEY_DELIVERY' });
            }
            if (!contract.fechaEntregaLlaves && contract.requiereActualizacion && !contract.fechaProximaActualizacion) {
                throw Object.assign(new Error('Falta definir la fecha de próxima actualización del alquiler en el contrato'), { statusCode: 409, code: 'RENT_UPDATE_DATE_MISSING' });
            }
            if (!contract.fechaEntregaLlaves && contract.requiereActualizacion && contract.fechaProximaActualizacion
                && monthNumber(contract.fechaProximaActualizacion) <= monthNumber(liquidacion.periodo)) {
                throw Object.assign(new Error('Antes de confirmar, cargá el alquiler actualizado y guardalo para los próximos períodos'), { statusCode: 409, code: 'RENT_UPDATE_REQUIRED' });
            }
            const expectedRent = getEffectiveRentForPeriod(contract.montoAlquiler, contract.actualizaciones, liquidacion.periodo);
            if (!liquidacion.alquilerExcepcional && !new Decimal(liquidacion.montoAlquilerBase.toString()).equals(expectedRent)) {
                throw Object.assign(new Error('El borrador tiene un alquiler anterior al vigente en el contrato. Actualizalo antes de confirmar'), { statusCode: 409, code: 'RENT_AMOUNT_OUTDATED' });
            }
            const rentMovements = liquidacion.movimientos.filter(movement => movement.tipo === 'INGRESO' && movement.concepto === 'Alquiler Mensual');
            if (rentMovements.length !== 1 || !new Decimal(rentMovements[0].monto.toString()).equals(liquidacion.montoAlquilerBase)) {
                throw Object.assign(new Error('El concepto de alquiler mensual no coincide con el importe preparado. Revisalo antes de confirmar'), { statusCode: 409, code: 'RENT_MOVEMENT_INVALID' });
            }

            const recalculated = await recalculateLiquidationTotals(liquidacion.id, tx);
            if (new Decimal(recalculated.netoACobrar.toString()).lessThanOrEqualTo(0)) {
                throw Object.assign(new Error('El total a cobrar al inquilino debe ser mayor que cero'), { statusCode: 409, code: 'TENANT_TOTAL_NOT_POSITIVE' });
            }
            if (!Number(recalculated.montoAlquilerAnticipado) && new Decimal(recalculated.montoPropietario.toString()).lessThanOrEqualTo(0)) {
                throw Object.assign(new Error('El importe a entregar al propietario debe ser mayor que cero'), { statusCode: 409, code: 'OWNER_TOTAL_NOT_POSITIVE' });
            }
            const currencySummaries = getLiquidationCurrencySummaries(recalculated);
            const invalidCurrencySummary = currencySummaries.find(summary =>
                (summary.totalIngresos > 0 || summary.totalDescuentos > 0)
                && (Number(recalculated.montoAlquilerAnticipado) > 0 ? summary.netoACobrar < summary.alquilerAnticipado : (summary.netoACobrar <= 0 || summary.montoPropietario < 0))
            );
            if (invalidCurrencySummary) {
                throw Object.assign(new Error(`La liquidación en ${invalidCurrencySummary.moneda} debe dejar un importe válido para el inquilino y el propietario`), {
                    statusCode: 409,
                    code: 'INVALID_MULTI_CURRENCY_TOTAL'
                });
            }

            const owner = liquidacion.contrato.propietarios[0].persona;
            const tenant = liquidacion.contrato.inquilinos[0].persona;
            const claimed = await tx.liquidacion.updateMany({
                where: {
                    id: liquidacion.id,
                    inmobiliariaId,
                    estado: EstadoLiquidacion.BORRADOR,
                    ...(req.body.expectedVersion ? { version: req.body.expectedVersion } : {})
                },
                data: {
                    estado: EstadoLiquidacion.CONFIRMADA,
                    estadoCobroInquilino: getTenantCollectionStateByCurrency(recalculated),
                    estadoPagoPropietario: getOwnerPaymentStateByCurrency(recalculated),
                    version: { increment: 1 },
                    fechaConfirmacion: new Date(),
                    confirmadoPorId: (req as AuthRequest).user!.id,
                    propiedadDireccion: liquidacion.contrato.propiedad.direccion,
                    inquilinoNombre: tenant.nombreCompleto,
                    propietarioPagoId: owner.id,
                    propietarioNombre: owner.nombreCompleto
                }
            });
            if (claimed.count !== 1) {
                throw Object.assign(new Error('La liquidación cambió mientras estabas trabajando. Revisala antes de confirmar'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }
            await createLiquidationVoucherSnapshot({
                tx,
                liquidacionId: liquidacion.id,
                inmobiliariaId,
                usuarioId: (req as AuthRequest).user!.id
            });
            // La respuesta de confirmación se usa inmediatamente para actualizar
            // el detalle. Incluimos los componentes del saldo para que nunca se
            // informe $0 mientras la liquidación ya está confirmada.
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id,
            inmobiliariaId,
            accion: 'CONFIRMAR_LIQUIDACION',
            entidad: 'Liquidacion',
            entidadId: Number(id),
            detalle: 'Liquidación confirmada y pasada a pendiente de pago'
        }, tx);
            return tx.liquidacion.findUniqueOrThrow({
                where: { id: liquidacion.id },
                include: {
                    movimientos: true,
                    pagos: { where: { anuladoEn: null } },
                    aplicacionesCredito: true,
                    pagosPropietario: { where: { anuladoEn: null }, select: { monto: true } }
                }
            });
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        const tenantSettlement = getTenantSettlement(actualizada);
        const ownerSettlement = getOwnerPaymentSettlement(actualizada);



        invalidatePerformanceCache(inmobiliariaId);
        res.json({
            ...actualizada,
            montoPagadoPropietario: ownerSettlement.pagado.toNumber(),
            resumenOperativo: {
                cobradoInquilino: tenantSettlement.pagos.toNumber(),
                creditoAplicadoInquilino: tenantSettlement.creditosAplicados.toNumber(),
                saldoInquilino: tenantSettlement.saldo.toNumber(),
                pagadoPropietario: ownerSettlement.pagado.toNumber(),
                saldoPropietario: ownerSettlement.saldo.toNumber(),
                capitalPropioExpuesto: getAgencyAdvanceExposure(actualizada).toNumber()
            }
        });
    } catch (error: any) {
        error = financialError(error);
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id, inmobiliariaId,
            accion: 'CONFIRMAR_LIQUIDACION', entidad: 'Liquidacion', entidadId: Number(id),
            resultado: 'FALLIDO', severidad: 'WARNING', detalle: error.message
        });
        res.status(error.statusCode || 500).json({ message: error.message || 'Error al confirmar liquidación', code: error.code });
    }
});

export default router;
