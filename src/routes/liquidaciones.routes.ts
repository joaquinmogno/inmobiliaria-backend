import { acquireInstallationLock, INSTALLATION_LOCKS } from '../utils/advisory-lock';
import rentPrepaymentRouter from './rent-prepayment.routes';
import { Router } from 'express';
import { invalidatePerformanceCache } from '../services/performance-cache.service';
import { prisma } from '../prisma';
import { authenticateToken, AuthRequest } from '../middlewares/auth.middleware';
import { Decimal } from '@prisma/client/runtime/library';
import { EstadoLiquidacion, Prisma } from '@prisma/client';
import { auditService, getAuditRequestMetadata } from '../services/audit.service';
import { validateBody } from '../middlewares/validation.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { userHasPermission } from '../services/permissions.service';
import { formatCurrency } from '../utils/currency';
import { assertSameCurrency } from '../services/currency-rules.service';
import { firstDayOfUtcMonth, monthNumber, parseDateOnly } from '../utils/argentina-date';
import {
    honorariosSchema,
    alquilerBorradorSchema,
    liquidacionCreateSchema,
    movimientoSchema,
    notaLiquidacionSchema,
    notaInternaContratoSchema,
    generarPeriodoSchema,
    decisionLiquidacionMensualSchema,
    reabrirDecisionLiquidacionMensualSchema
} from '../validation/liquidaciones.schemas';
import { getEffectiveRentForPeriod, getLiquidationDueDate, recalculateLiquidationTotals, replaceDraftMonthlyRent } from '../services/liquidacion-financial.service';
import liquidationQueryRouter from './liquidaciones-query.routes';
import { generateMonthlyLiquidations } from '../services/liquidation-workflow.service';
import { nextContractUpdateDate } from '../utils/contract-update-schedule';
import { updateLiquidationNote } from '../services/liquidation-note.service';
import { updateContractInternalNote } from '../services/contract-internal-note.service';
import confirmationRouter from './liquidation-confirmation.routes';
import adjustmentRouter from './liquidation-adjustments.routes';
import ownerPaymentsRouter from './liquidation-owner-payments.routes';
import voucherPdfRouter from './liquidation-pdf.routes';

const router = Router();

router.use(authenticateToken);
router.use(liquidationQueryRouter);
router.use('/:id', async (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const liquidationId = Number(req.params.id);
    if (!Number.isInteger(liquidationId) || liquidationId <= 0) return next();
    try {
        const liquidation = await prisma.liquidacion.findFirst({ where: { id: liquidationId, inmobiliariaId: (req as AuthRequest).user!.inmobiliariaId }, select: { contratoId: true } });
        if (!liquidation) return next();
        if (await prisma.actaRescision.count({ where: { contratoId: liquidation.contratoId } })) return res.status(409).json({ message: 'El contrato tiene un cierre sin reclamos emitido. No se pueden alterar sus liquidaciones.', code: 'CONTRACT_CLOSURE_IMMUTABLE' });
        return next();
    } catch (error) { return next(error); }
});

router.use(rentPrepaymentRouter);

// Preparación mensual idempotente: genera únicamente contratos listos y deja
// las excepciones para revisión individual.
router.post('/generar-periodo', requirePermission('liquidaciones.crear'), validateBody(generarPeriodoSchema), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const { periodo, contratoIds, selecciones } = req.body;
    const liquidationPeriod = parseDateOnly(periodo);

    try {
        const { created, skipped } = await generateMonthlyLiquidations({
            inmobiliariaId,
            usuarioId,
            period: liquidationPeriod,
            contratoIds,
            selections: selecciones
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(created.length ? 201 : 200).json({ periodo, created, skipped });
    } catch (error: any) {
        console.error('Error generating monthly liquidations:', error);
        await auditService.log({
            usuarioId, inmobiliariaId, accion: 'GENERAR_LIQUIDACIONES_PERIODO', entidad: 'Liquidacion',
            detalle: JSON.stringify({ periodo, error: error.message, code: error.code }), resultado: 'FALLIDO', severidad: 'WARNING'
        });
        res.status(error.statusCode || 500).json({ message: error.message || 'No se pudieron generar las liquidaciones del período', code: error.code });
    }
});

router.post('/preparacion/descartar', requirePermission('liquidaciones.crear'), validateBody(decisionLiquidacionMensualSchema), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const contratoId = Number(req.body.contratoId);
    const period = parseDateOnly(req.body.periodo);
    const contract = await prisma.contrato.findFirst({ where: { id: contratoId, inmobiliariaId }, select: { id: true } });
    if (!contract) return res.status(404).json({ message: 'Contrato no encontrado' });
    const existing = await prisma.liquidacion.findUnique({ where: { contratoId_periodo: { contratoId, periodo: period } }, select: { id: true } });
    if (existing) return res.status(409).json({ message: 'La liquidación ya fue generada y no puede omitirse', code: 'LIQUIDATION_ALREADY_EXISTS' });

    const decision = await prisma.$transaction(async tx => {
        const decision = await tx.decisionLiquidacionMensual.upsert({
            where: { contratoId_periodo: { contratoId, periodo: period } },
            update: { motivo: req.body.motivo, usuarioId, fechaCreacion: new Date() },
            create: { contratoId, periodo: period, motivo: req.body.motivo, usuarioId, inmobiliariaId }
        });
        await auditService.log({
            usuarioId, inmobiliariaId, accion: 'OMITIR_LIQUIDACION_PERIODO', entidad: 'Contrato', entidadId: contratoId,
            detalle: `Período ${req.body.periodo}. Motivo: ${req.body.motivo}`, severidad: 'WARNING'
        }, tx);
        return decision;
    });
    invalidatePerformanceCache(inmobiliariaId);
    res.json(decision);
});

router.post('/preparacion/reabrir', requirePermission('liquidaciones.crear'), validateBody(reabrirDecisionLiquidacionMensualSchema), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const contratoId = Number(req.body.contratoId);
    const period = parseDateOnly(req.body.periodo);
    const deleted = await prisma.$transaction(async tx => {
        const deleted = await tx.decisionLiquidacionMensual.deleteMany({ where: { contratoId, periodo: period, inmobiliariaId } });
        if (!deleted.count) return deleted;
        await auditService.log({
            usuarioId, inmobiliariaId, accion: 'REABRIR_LIQUIDACION_PERIODO', entidad: 'Contrato', entidadId: contratoId,
            detalle: `Período ${req.body.periodo}`
        }, tx);
        return deleted;
    });
    if (!deleted.count) return res.status(404).json({ message: 'No existe una omisión para reabrir' });
    invalidatePerformanceCache(inmobiliariaId);
    res.json({ message: 'El contrato volvió a la preparación mensual' });
});

// Crear una nueva liquidación (Borrador)
router.post('/', requirePermission('liquidaciones.crear'), validateBody(liquidacionCreateSchema), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { contratoId, periodo, montoHonorarios, porcentajeHonorarios, cuotasIds } = req.body; // periodo: "YYYY-MM-01"

    try {
        const liquidationPeriod = parseDateOnly(periodo);
        const runTransaction = () => prisma.$transaction(async (tx) => {
            await acquireInstallationLock(tx, INSTALLATION_LOCKS.monthlyLiquidations, inmobiliariaId);
            const contrato = await tx.contrato.findFirst({
                where: { id: Number(contratoId), inmobiliariaId },
                include: {
                    propiedad: true,
                    inquilinos: { where: { esPrincipal: true }, include: { persona: true } },
                    propietarios: { where: { esPrincipal: true }, include: { persona: true } },
                    actualizaciones: {
                        select: { fechaActualizacion: true, fechaVigencia: true, montoAnterior: true },
                        orderBy: { fechaActualizacion: 'desc' }
                    }
                }
            });

            if (!contrato) {
                throw Object.assign(new Error('Contrato no encontrado'), { statusCode: 404 });
            }

            if (!contrato.administrado) {
                throw Object.assign(
                    new Error('Solo se pueden generar liquidaciones para contratos administrados'),
                    { statusCode: 409, code: 'CONTRACT_NOT_MANAGED' }
                );
            }

            const contractStartPeriod = firstDayOfUtcMonth(contrato.fechaInicio);
            const contractEndPeriod = firstDayOfUtcMonth(contrato.fechaEntregaLlaves || contrato.fechaFin);
            if (liquidationPeriod < contractStartPeriod || liquidationPeriod > contractEndPeriod) {
                throw Object.assign(
                    new Error('El período debe estar comprendido entre el inicio del contrato y la entrega de llaves o fin de vigencia'),
                    { statusCode: 409, code: 'LIQUIDATION_PERIOD_OUTSIDE_CONTRACT' }
                );
            }

            const finalSettlementOpen = Boolean(contrato.fechaEntregaLlaves)
                && ['EN_CIERRE', 'FINALIZADO'].includes(contrato.estado)
                && await tx.actaRescision.count({ where: { contratoId: contrato.id } }) === 0;
            if (contrato.estado !== 'ACTIVO' && !finalSettlementOpen) {
                throw Object.assign(
                    new Error('Solo se pueden generar liquidaciones para contratos activos o en cierre después de entregar las llaves'),
                    { statusCode: 409, code: 'CONTRACT_NOT_ACTIVE' }
                );
            }
            if (contrato.propietarios.length !== 1 || contrato.inquilinos.length !== 1) {
                throw Object.assign(
                    new Error('El contrato debe tener un único propietario y un único inquilino principal'),
                    { statusCode: 409, code: 'CONTRACT_MAIN_PARTIES_REQUIRED' }
                );
            }

            const effectiveRent = getEffectiveRentForPeriod(
                contrato.montoAlquiler,
                contrato.actualizaciones,
                liquidationPeriod
            );
            const resolvedPercentage = porcentajeHonorarios !== undefined
                ? new Decimal(porcentajeHonorarios.toString())
                : contrato.porcentajeHonorarios;
            const resolvedFee = montoHonorarios !== undefined
                ? new Decimal(montoHonorarios.toString())
                : resolvedPercentage
                    ? effectiveRent.mul(resolvedPercentage).div(100)
                    : contrato.montoHonorarios;

            const liquidacion = await tx.liquidacion.create({
                data: {
                    periodo: parseDateOnly(periodo),
                    estado: 'BORRADOR',
                    contratoId: Number(contratoId),
                    inmobiliariaId,
                    creadoPorId: (req as AuthRequest).user!.id,
                    montoHonorarios: resolvedFee,
                    porcentajeHonorarios: resolvedPercentage,
                    montoAlquilerBase: effectiveRent,
                    montoPropietario: 0,
                    fechaVencimiento: getLiquidationDueDate(liquidationPeriod, contrato.diaVencimiento),
                    moneda: contrato.moneda,
                    pagaHonorarios: 'PROPIETARIO',
                    propiedadDireccion: contrato.propiedad.direccion,
                    inquilinoNombre: contrato.inquilinos[0].persona.nombreCompleto,
                    propietarioPagoId: contrato.propietarios[0].persona.id,
                    propietarioNombre: contrato.propietarios[0].persona.nombreCompleto
                }
            });

            await tx.movimiento.create({
                data: {
                    tipo: 'INGRESO',
                    concepto: 'Alquiler Mensual',
                    monto: effectiveRent,
                    moneda: contrato.moneda,
                    liquidacionId: liquidacion.id
                }
            });

            for (const cuotaId of cuotasIds || []) {
                const cuota = await tx.cuotaPlan.findFirst({
                    where: {
                        id: Number(cuotaId),
                        estado: 'PENDIENTE',
                        liquidacionId: null,
                        movimientoId: null,
                        plan: { contratoId: contrato.id, inmobiliariaId }
                    },
                    include: { plan: true }
                });

                if (!cuota) {
                    throw Object.assign(new Error('Una o más cuotas ya fueron utilizadas o no pertenecen al contrato'), { statusCode: 409 });
                }

                assertSameCurrency(cuota.moneda, contrato.moneda, 'No se pueden liquidar cuotas con una moneda distinta a la del contrato');
                assertSameCurrency(cuota.plan.moneda, contrato.moneda, 'No se pueden liquidar planes con una moneda distinta a la del contrato');

                // Los acuerdos pueden recuperarse en un período elegido por las
                // partes. Una cuota futura sólo se incorpora por selección
                // explícita del operador; la preparación automática no la usa.

                const claimed = await tx.cuotaPlan.updateMany({
                    where: {
                        id: cuota.id,
                        estado: 'PENDIENTE',
                        liquidacionId: null,
                        movimientoId: null
                    },
                    data: { liquidacionId: liquidacion.id }
                });

                if (claimed.count !== 1) {
                    throw Object.assign(new Error('La cuota fue utilizada por otra operación'), { statusCode: 409 });
                }

                const movimiento = await tx.movimiento.create({
                    data: {
                        tipo: cuota.plan.tipoMovimiento,
                        concepto: `${cuota.plan.concepto} (Cuota ${cuota.numeroCuota})`,
                        monto: cuota.monto,
                        moneda: contrato.moneda,
                        liquidacionId: liquidacion.id,
                        esParaInmobiliaria: cuota.plan.esParaInmobiliaria
                    }
                });

                await tx.cuotaPlan.update({
                    where: { id: cuota.id },
                    data: { movimientoId: movimiento.id }
                });
            }

            const actualizada = await recalculateLiquidationTotals(liquidacion.id, tx);
            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'CREAR_LIQUIDACION',
                entidad: 'Liquidacion',
                entidadId: actualizada.id,
                detalle: `Liquidación creada para contrato ${contratoId}, periodo ${periodo}`
            }, tx);
            return actualizada;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        let actualizada;
        try {
            actualizada = await runTransaction();
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
                actualizada = await runTransaction();
            } else {
                throw error;
            }
        }
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(actualizada);
    } catch (error: any) {
        console.error(error);
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            return res.status(409).json({ message: 'Ya existe una liquidación para este contrato y período' });
        }
        res.status(error.statusCode || 500).json({
            message: error.message || 'Error al crear liquidación',
            ...(error.code ? { code: error.code } : {})
        });
    }
});

// Agregar un movimiento
router.post('/:id/movimientos', requirePermission('liquidaciones.editar'), validateBody(movimientoSchema), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;
    const { tipo, concepto, monto, moneda, observaciones, esParaInmobiliaria, expectedVersion } = req.body;

    try {
        const liquidacion = await prisma.liquidacion.findFirst({
            where: { id: Number(id), inmobiliariaId }
        });

        if (!liquidacion) {
            return res.status(404).json({ message: 'Liquidación no encontrada' });
        }

        if (liquidacion.estado !== EstadoLiquidacion.BORRADOR) {
            return res.status(409).json({
                message: 'La liquidación está confirmada y sus conceptos ya no pueden modificarse',
                code: 'LIQUIDATION_NOT_EDITABLE'
            });
        }

        const actualizada = await prisma.$transaction(async tx => {
            const claimed = await tx.liquidacion.updateMany({
                where: {
                    id: Number(id),
                    inmobiliariaId,
                    estado: EstadoLiquidacion.BORRADOR,
                    ...(expectedVersion ? { version: expectedVersion } : {})
                },
                data: { version: { increment: 1 } }
            });
            if (claimed.count !== 1) {
                throw Object.assign(new Error('La liquidación cambió mientras estabas trabajando. Actualizá la pantalla'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }
            await tx.movimiento.create({
                data: {
                    tipo,
                    concepto,
                    monto: monto ? monto.toString() : 0,
                    moneda: moneda || liquidacion.moneda,
                    observaciones,
                    esParaInmobiliaria,
                    liquidacionId: Number(id)
                }
            });
            const actualizada = await recalculateLiquidationTotals(Number(id), tx);
            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'AGREGAR_MOVIMIENTO',
                entidad: 'Liquidacion',
                entidadId: Number(id),
                detalle: `${tipo}: ${concepto} por ${formatCurrency(monto, moneda || liquidacion.moneda)}`
            }, tx);
            return actualizada;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(actualizada);
    } catch (error: any) {
        res.status(error.statusCode || 500).json({ message: error.message || 'Error al agregar movimiento', code: error.code });
    }
});

// Eliminar un movimiento
router.delete('/movimientos/:movimientoId', requirePermission('liquidaciones.editar'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { movimientoId } = req.params;

    try {
        const movimiento = await prisma.movimiento.findUnique({
            where: { id: Number(movimientoId) },
            include: { liquidacion: true }
        });

        if (!movimiento || movimiento.liquidacion.inmobiliariaId !== inmobiliariaId) {
            return res.status(404).json({ message: 'Movimiento no encontrado' });
        }

        if (movimiento.liquidacion.estado !== EstadoLiquidacion.BORRADOR) {
            return res.status(409).json({
                message: 'La liquidación está confirmada y sus conceptos ya no pueden modificarse',
                code: 'LIQUIDATION_NOT_EDITABLE'
            });
        }

        const actualizada = await prisma.$transaction(async tx => {
            // Si el concepto nació de una cuota, liberarla junto con el movimiento.
            // Borrar solo Movimiento dejaría la cuota asociada a una liquidación y
            // bloquearía tanto su reutilización como la eliminación del plan.
            await tx.cuotaPlan.updateMany({
                where: { movimientoId: Number(movimientoId), liquidacionId: movimiento.liquidacionId },
                data: { movimientoId: null, liquidacionId: null, estado: 'PENDIENTE' }
            });
            const claimed = await tx.liquidacion.updateMany({
                where: { id: movimiento.liquidacionId, inmobiliariaId, estado: EstadoLiquidacion.BORRADOR },
                data: { version: { increment: 1 } }
            });
            if (claimed.count !== 1) {
                throw Object.assign(new Error('La liquidación cambió mientras estabas trabajando. Actualizá la pantalla'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }
            await tx.movimiento.delete({ where: { id: Number(movimientoId) } });
            const actualizada = await recalculateLiquidationTotals(movimiento.liquidacionId, tx);
            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'ELIMINAR_MOVIMIENTO',
                entidad: 'Liquidacion',
                entidadId: movimiento.liquidacionId,
                detalle: `${movimiento.tipo}: ${movimiento.concepto} por monto ${movimiento.monto}`
            }, tx);
            return actualizada;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.json(actualizada);
    } catch (error: any) {
        res.status(error.statusCode || 500).json({ message: error.message || 'Error al eliminar movimiento', code: error.code });
    }
});

router.use(confirmationRouter);

router.patch('/:id/nota-interna', requirePermission('liquidaciones.editar'), validateBody(notaInternaContratoSchema), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const liquidacionId = Number(req.params.id);
    if (!Number.isInteger(liquidacionId) || liquidacionId <= 0) return res.status(400).json({ message: 'Liquidación inválida' });
    try {
        const note = await prisma.$transaction(tx => updateContractInternalNote(tx, {
            ...req.body, liquidacionId, inmobiliariaId, usuarioId, auditMetadata: getAuditRequestMetadata(req)
        }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        invalidatePerformanceCache(inmobiliariaId);
        res.json(note);
    } catch (error: any) {
        const conflict = error.code === 'P2034';
        res.status(conflict ? 409 : error.statusCode || 500).json({
            message: conflict ? 'La nota interna cambió mientras estabas trabajando. Cerrá y volvé a abrir la ficha para ver la nota vigente.' : error.message || 'No se pudo guardar la nota interna',
            code: conflict ? 'STALE_WRITE' : error.code
        });
    }
});

router.patch('/:id/nota', requirePermission('liquidaciones.editar'), validateBody(notaLiquidacionSchema), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const liquidacionId = Number(req.params.id);
    if (!Number.isInteger(liquidacionId) || liquidacionId <= 0) {
        return res.status(400).json({ message: 'Liquidación inválida' });
    }
    try {
        const result = await prisma.$transaction(tx => updateLiquidationNote(tx, {
            ...req.body, liquidacionId, inmobiliariaId, usuarioId,
            auditMetadata: getAuditRequestMetadata(req)
        }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        res.json(result);
    } catch (error: any) {
        const conflict = error.code === 'P2034';
        res.status(conflict ? 409 : error.statusCode || 500).json({
            message: conflict ? 'La liquidación cambió mientras estabas trabajando. Actualizá la pantalla y volvé a intentar' : error.message || 'No se pudo guardar la nota',
            code: conflict ? 'LIQUIDATION_CHANGED' : error.code
        });
    }
});

// El alquiler de un borrador puede ser una excepción mensual o una nueva
// vigencia contractual. Ninguna de las dos opciones reescribe comprobantes.
router.patch('/:id/alquiler', requirePermission('liquidaciones.editar'), validateBody(alquilerBorradorSchema), async (req, res) => {
    const { inmobiliariaId, id: usuarioId, tipo: tipoUsuario } = (req as AuthRequest).user!;
    const liquidationId = Number(req.params.id);
    const { montoNuevo, alcance, motivo, fechaProximaNueva, porcentajeAplicado, expectedVersion, expectedContractVersion } = req.body;

    if (alcance === 'DESDE_PERIODO' && !(await userHasPermission(usuarioId, tipoUsuario, 'contratos.editar'))) {
        return res.status(403).json({ message: 'Necesitás permiso para editar el contrato y actualizar el alquiler futuro', code: 'CONTRACT_EDIT_PERMISSION_REQUIRED' });
    }

    try {
        const result = await prisma.$transaction(async tx => {
            const liquidation = await tx.liquidacion.findFirst({
                where: { id: liquidationId, inmobiliariaId },
                include: {
                    contrato: {
                        include: {
                            actualizaciones: {
                                select: { id: true, fechaActualizacion: true, fechaVigencia: true, fechaProximaAnterior: true, montoAnterior: true },
                                orderBy: { fechaActualizacion: 'desc' }
                            }
                        }
                    }
                }
            });
            if (!liquidation) throw Object.assign(new Error('Liquidación no encontrada'), { statusCode: 404 });
            if (liquidation.estado !== EstadoLiquidacion.BORRADOR) {
                throw Object.assign(new Error('El alquiler de una liquidación confirmada sólo puede corregirse mediante un ajuste'), { statusCode: 409, code: 'LIQUIDATION_NOT_EDITABLE' });
            }
            if (liquidation.version !== expectedVersion) {
                throw Object.assign(new Error('La liquidación cambió mientras estabas trabajando. Actualizá la pantalla'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }

            const newRent = new Decimal(montoNuevo.toString()).toDecimalPlaces(2);
            if (alcance === 'DESDE_PERIODO' && liquidation.contrato.fechaEntregaLlaves) {
                throw Object.assign(new Error('Después de entregar las llaves, el alquiler final solo puede ajustarse para esta liquidación'), { statusCode: 409, code: 'FINAL_RENT_SCOPE_INVALID' });
            }
            let drafts: Prisma.LiquidacionGetPayload<object>[] = [liquidation];
            let contractVersion = liquidation.contrato.version;
            if (alcance === 'DESDE_PERIODO') {
                const contract = liquidation.contrato;
                if (contract.version !== expectedContractVersion) {
                    throw Object.assign(new Error('El contrato cambió mientras estabas trabajando. Actualizá la pantalla'), { statusCode: 409, code: 'CONTRACT_CHANGED' });
                }
                const samePeriodUpdates = contract.actualizaciones.filter(item =>
                    monthNumber(item.fechaVigencia || item.fechaActualizacion) === monthNumber(liquidation.periodo)
                );
                const samePeriodUpdate = samePeriodUpdates[0];
                const scheduledFrom = samePeriodUpdate?.fechaProximaAnterior || contract.fechaProximaActualizacion;
                if (!contract.frecuenciaActualizacionMeses && !fechaProximaNueva) {
                    throw Object.assign(new Error('Este contrato no tiene una frecuencia registrada. Configurala en el contrato o indicá la próxima fecha de actualización'), { statusCode: 400, code: 'NEXT_RENT_UPDATE_REQUIRED' });
                }
                if (!samePeriodUpdate && scheduledFrom && monthNumber(liquidation.periodo) < monthNumber(scheduledFrom)) {
                    throw Object.assign(new Error('Todavía no corresponde actualizar el alquiler del contrato en este período. Si es una excepción, elegí solo esta liquidación'), { statusCode: 409, code: 'RENT_UPDATE_NOT_DUE' });
                }
                const nextUpdate = contract.frecuenciaActualizacionMeses && scheduledFrom
                    ? nextContractUpdateDate(scheduledFrom, contract.frecuenciaActualizacionMeses, liquidation.periodo)
                    : parseDateOnly(fechaProximaNueva!);
                const endOfPeriod = new Date(Date.UTC(liquidation.periodo.getUTCFullYear(), liquidation.periodo.getUTCMonth() + 1, 0));
                if (nextUpdate <= endOfPeriod) {
                    throw Object.assign(new Error('La próxima actualización debe ser posterior al período liquidado'), { statusCode: 400, code: 'INVALID_NEXT_RENT_UPDATE' });
                }
                // La política sobre actualizaciones retroactivas de períodos
                // confirmados está pendiente de definición. Nunca se alteran aquí.
                const confirmed = await tx.liquidacion.findFirst({
                    where: { contratoId: contract.id, periodo: { gte: liquidation.periodo }, estado: EstadoLiquidacion.CONFIRMADA },
                    select: { id: true, periodo: true }
                });
                if (confirmed) {
                    throw Object.assign(new Error('Existe una liquidación confirmada desde ese período. La actualización retroactiva requiere resolver primero su tratamiento'), { statusCode: 409, code: 'CONFIRMED_RENT_PERIOD_REQUIRES_REVIEW' });
                }
                const laterUpdate = contract.actualizaciones.find(item =>
                    monthNumber(item.fechaVigencia || item.fechaActualizacion) > monthNumber(liquidation.periodo)
                );
                if (laterUpdate || samePeriodUpdates.length > 1 || samePeriodUpdates.some(item => !item.fechaVigencia)) {
                    throw Object.assign(new Error('Ya existe una actualización del alquiler desde este mes o uno posterior. Revisá la secuencia antes de cambiarla'), { statusCode: 409, code: 'RENT_UPDATE_OUT_OF_ORDER' });
                }
                const previousRent = samePeriodUpdate
                    ? new Decimal(samePeriodUpdate.montoAnterior.toString())
                    : getEffectiveRentForPeriod(contract.montoAlquiler, contract.actualizaciones, liquidation.periodo);
                const claimedContract = await tx.contrato.updateMany({
                    where: { id: contract.id, inmobiliariaId, version: expectedContractVersion },
                    data: {
                        montoAlquiler: newRent,
                        fechaProximaActualizacion: nextUpdate,
                        requiereActualizacion: true,
                        actualizadoPorId: usuarioId,
                        version: { increment: 1 }
                    }
                });
                if (claimedContract.count !== 1) {
                    throw Object.assign(new Error('El contrato cambió mientras estabas trabajando. Actualizá la pantalla'), { statusCode: 409, code: 'CONTRACT_CHANGED' });
                }
                contractVersion += 1;
                if (samePeriodUpdate) {
                    await tx.actualizacionContrato.update({
                        where: { id: samePeriodUpdate.id },
                        data: {
                            montoNuevo: newRent,
                            porcentajeAplicado: porcentajeAplicado === undefined ? null : new Decimal(porcentajeAplicado.toString()),
                            fechaProximaNueva: nextUpdate,
                            observaciones: motivo,
                            fechaActualizacion: new Date(),
                            usuarioId
                        }
                    });
                } else {
                    await tx.actualizacionContrato.create({
                        data: {
                            contratoId: contract.id,
                            fechaVigencia: liquidation.periodo,
                            montoAnterior: previousRent,
                            montoNuevo: newRent,
                            porcentajeAplicado: porcentajeAplicado === undefined ? null : new Decimal(porcentajeAplicado.toString()),
                            moneda: contract.moneda,
                            fechaProximaAnterior: contract.fechaProximaActualizacion,
                            fechaProximaNueva: nextUpdate,
                            observaciones: motivo,
                            usuarioId
                        }
                    });
                }
                drafts = await tx.liquidacion.findMany({
                    where: { contratoId: contract.id, inmobiliariaId, estado: EstadoLiquidacion.BORRADOR, periodo: { gte: liquidation.periodo } },
                    orderBy: { periodo: 'asc' }
                });
            }

            let updated = null;
            let refreshedDrafts = 0;
            for (const draft of drafts) {
                if (draft.id !== liquidationId && draft.alquilerExcepcional) continue;
                const recalculated = await replaceDraftMonthlyRent(tx, draft, newRent, {
                    alquilerExcepcional: alcance === 'SOLO_PERIODO' && draft.id === liquidationId,
                    motivo: draft.id === liquidationId ? motivo : `Actualización del contrato vigente desde ${liquidation.periodo.toISOString().slice(0, 7)}`
                });
                if (draft.id === liquidationId) updated = recalculated;
                refreshedDrafts += 1;
            }
            await tx.auditLog.create({
                data: {
                    usuarioId, inmobiliariaId, accion: alcance === 'DESDE_PERIODO' ? 'ACTUALIZAR_ALQUILER_CONTRATO_DESDE_LIQUIDACION' : 'CAMBIAR_ALQUILER_SOLO_PERIODO',
                    entidad: 'Liquidacion', entidadId: liquidationId,
                    detalle: JSON.stringify({ contratoId: liquidation.contratoId, periodo: liquidation.periodo.toISOString().slice(0, 10), anterior: liquidation.montoAlquilerBase.toString(), nuevo: newRent.toString(), motivo, borradoresActualizados: refreshedDrafts })
                }
            });
            return { liquidacion: updated, borradoresActualizados: refreshedDrafts, contratoVersion: contractVersion };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        invalidatePerformanceCache(inmobiliariaId);
        res.json(result);
    } catch (error: any) {
        res.status(error.statusCode || 500).json({ message: error.message || 'No se pudo actualizar el alquiler', code: error.code });
    }
});

// Actualizar honorarios de una liquidación
router.patch('/:id/honorarios', requirePermission('liquidaciones.editar'), validateBody(honorariosSchema), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;
    const { montoHonorarios, porcentajeHonorarios, motivo, expectedVersion } = req.body;

    try {
        const liquidacion = await prisma.liquidacion.findFirst({
            where: { id: Number(id), inmobiliariaId }
        });

        if (!liquidacion) {
            return res.status(404).json({ message: 'Liquidación no encontrada' });
        }

        if (liquidacion.estado !== EstadoLiquidacion.BORRADOR) {
            return res.status(409).json({
                message: 'La liquidación está confirmada y sus honorarios ya no pueden modificarse',
                code: 'LIQUIDATION_NOT_EDITABLE'
            });
        }

        const actualizada = await prisma.$transaction(async tx => {
            const claimed = await tx.liquidacion.updateMany({
                where: {
                    id: Number(id), inmobiliariaId, estado: EstadoLiquidacion.BORRADOR,
                    ...(expectedVersion ? { version: expectedVersion } : {})
                },
                data: {
                    montoHonorarios: porcentajeHonorarios !== undefined
                        ? new Decimal(liquidacion.montoAlquilerBase.toString()).mul(porcentajeHonorarios).div(100).toDecimalPlaces(2)
                        : new Decimal(montoHonorarios),
                    porcentajeHonorarios: porcentajeHonorarios === undefined ? null : Number(porcentajeHonorarios),
                    pagaHonorarios: 'PROPIETARIO',
                    version: { increment: 1 }
                },
            });
            if (claimed.count !== 1) {
                throw Object.assign(new Error('La liquidación cambió mientras estabas trabajando. Actualizá la pantalla'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }
            const actualizada = await recalculateLiquidationTotals(Number(id), tx);
            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'ACTUALIZAR_HONORARIOS_LIQUIDACION',
                entidad: 'Liquidacion',
                entidadId: Number(id),
                detalle: JSON.stringify({
                    montoHonorarios: { anterior: liquidacion.montoHonorarios.toString(), nuevo: actualizada.montoHonorarios.toString() },
                    porcentajeHonorarios: { anterior: liquidacion.porcentajeHonorarios?.toString() || null, nuevo: porcentajeHonorarios },
                    motivo
                })
            }, tx);
            return actualizada;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.json(actualizada);
    } catch (error: any) {
        console.error('Error updates honorarios:', error);
        res.status(error.statusCode || 500).json({ message: error.message || 'Error al actualizar honorarios', code: error.code });
    }
});

// Eliminar liquidación (Solo si es borrador)
router.delete('/:id', requirePermission('liquidaciones.eliminar'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const liquidacion = await prisma.liquidacion.findFirst({
            where: { id: Number(id), inmobiliariaId }
        });

        if (!liquidacion) {
            return res.status(404).json({ message: 'Liquidación no encontrada' });
        }

        if (liquidacion.estado !== 'BORRADOR') {
            return res.status(400).json({ message: 'Solo se pueden eliminar liquidaciones en borrador' });
        }

        await prisma.$transaction(async tx => {
            const deleted = await tx.liquidacion.deleteMany({
                where: { id: Number(id), inmobiliariaId, estado: EstadoLiquidacion.BORRADOR }
            });
            if (deleted.count !== 1) {
                throw Object.assign(new Error('La liquidación cambió mientras estabas trabajando y ya no puede eliminarse'), { statusCode: 409, code: 'LIQUIDATION_CHANGED' });
            }
            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'ELIMINAR_LIQUIDACION',
                entidad: 'Liquidacion',
                entidadId: Number(id)
            }, tx);
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.json({ message: 'Liquidación eliminada' });
    } catch (error: any) {
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id, inmobiliariaId, accion: 'ELIMINAR_LIQUIDACION',
            entidad: 'Liquidacion', entidadId: Number(id), detalle: error.message, resultado: 'FALLIDO', severidad: 'WARNING'
        });
        res.status(error.statusCode || 500).json({ message: error.message || 'Error al eliminar liquidación', code: error.code });
    }
});

router.use(adjustmentRouter);
router.use(ownerPaymentsRouter);
router.use(voucherPdfRouter);

export default router;
