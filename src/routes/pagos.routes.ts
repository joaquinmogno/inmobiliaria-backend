import { financialOperation, financialError } from '../services/financial-operation.service';
import rentAccountRouter from './rent-account.routes';
import { getRentAccount } from '../services/rent-account.service';
import { Router } from 'express';
import { invalidatePerformanceCache } from '../services/performance-cache.service';
import { prisma } from '../prisma';
import { authenticateToken, AuthRequest, requireRecentAuthentication } from '../middlewares/auth.middleware';
import { MetodoPago, EstadoLiquidacion, Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { auditService } from '../services/audit.service';
import { validateBody, positiveMoney, nonNegativeMoney, optionalDateOnlyString, optionalText, paymentMethodSchema, requiredText } from '../middlewares/validation.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { getContractDebtSummary } from '../services/debt.service';
import { formatCurrency } from '../utils/currency';
import { assertSameCurrency } from '../services/currency-rules.service';
import { assertCashPeriodOpen, prepareCashCorrection } from '../services/cash-closing.service';
import { z } from 'zod';
import { argentinaTodayAsDate, assertOperationalDateIsNotFuture, parseDateOnly } from '../utils/argentina-date';
import { withPagination } from '../middlewares/pagination.middleware';
import { issuedCreditAmounts, issuedCreditTotal, sumAmounts } from '../services/tenant-credit.service';
import { syncInstallmentsForLiquidationSettlement } from '../services/installment-plan-lifecycle.service';
import { userHasPermission } from '../services/permissions.service';
import { createLiquidationVoucherSnapshot } from '../services/liquidation-voucher.service';
import { getLiquidationCurrencySummaries, getTenantCollectionStateByCurrency, liquidationCurrencyRelations } from '../services/liquidation-currency.service';

const router = Router();
router.use(rentAccountRouter);

const pagoSchema = z.object({
    contratoId: z.coerce.number().int().positive('Contrato inválido'),
    liquidacionId: z.coerce.number().int().positive('Liquidación inválida').optional(),
    monto: positiveMoney('El monto'),
    montoAlquiler: nonNegativeMoney('La parte de alquiler').optional(),
    fechaPago: optionalDateOnlyString('La fecha de pago'),
    metodoPago: paymentMethodSchema.optional().default('EFECTIVO'),
    cuentaBancariaId: z.coerce.number().int().positive().optional(),
    moneda: z.enum(['ARS', 'USD']).optional(),
    observaciones: optionalText(1000),
    comprobante: optionalText(120),
    cuotasImputadas: z.array(z.object({ cuotaId: z.coerce.number().int().positive(), monto: positiveMoney('El importe de la cuota') })).optional(),
    aplicacion: z.literal('ALQUILER_ACUMULADO').optional(),
    hastaLiquidacionId: z.number().int().positive().optional(),
    huellaCuenta: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    expectedLiquidationVersion: z.coerce.number().int().positive().optional()
}).superRefine((value, ctx) => {
    if (value.montoAlquiler !== undefined && (!value.liquidacionId || value.montoAlquiler + (value.cuotasImputadas || []).reduce((s, c) => s + c.monto, 0) > value.monto + 0.001)) ctx.addIssue({ code: 'custom', path: ['montoAlquiler'], message: 'La parte de alquiler y las cuotas no pueden superar el cobro de esta liquidación.' });
    if (value.aplicacion && (!value.hastaLiquidacionId || !value.huellaCuenta || value.liquidacionId || value.cuotasImputadas?.length)) ctx.addIssue({ code: 'custom', path: ['aplicacion'], message: 'Actualizá la cuenta de alquiler antes de registrar el abono.' });
    if (!value.aplicacion && (value.hastaLiquidacionId || value.huellaCuenta)) ctx.addIssue({ code: 'custom', path: ['aplicacion'], message: 'Indicá el destino del abono.' });
    if (value.cuotasImputadas?.length && !value.liquidacionId) ctx.addIssue({ code: 'custom', path: ['liquidacionId'], message: 'La imputación de cuotas requiere una liquidación específica' });
    if (value.cuotasImputadas && new Set(value.cuotasImputadas.map(item => item.cuotaId)).size !== value.cuotasImputadas.length) ctx.addIssue({ code: 'custom', path: ['cuotasImputadas'], message: 'No repitas la misma cuota' });
    if (value.cuotasImputadas && value.cuotasImputadas.reduce((sum, item) => sum.plus(item.monto), new Decimal(0)).greaterThan(value.monto)) ctx.addIssue({ code: 'custom', path: ['cuotasImputadas'], message: 'La suma imputada a cuotas supera el cobro' });
});

const anulacionSchema = z.object({
    liquidacionConsultaId: z.number().int().positive().optional(),
    motivo: requiredText('El motivo de anulación', 1000).min(5, 'El motivo debe tener al menos 5 caracteres')
});

const emptyOptionalQueryValues = new Set(['', 'undefined', 'null']);

/**
 * Los clientes no siempre controlan los parámetros opcionales antes de
 * serializarlos. Los placeholders vacíos no son filtros ni fechas válidas.
 */
const optionalQueryText = (value: unknown, field: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
        throw Object.assign(new Error(`El filtro ${field} no es válido`), {
            statusCode: 400,
            code: 'INVALID_PAYMENT_FILTER'
        });
    }
    const normalized = value.trim();
    return emptyOptionalQueryValues.has(normalized.toLowerCase()) ? undefined : normalized;
};

const optionalPaymentDateFilter = (value: unknown, field: 'desde' | 'hasta') => {
    const dateText = optionalQueryText(value, field);
    if (!dateText) return undefined;
    try {
        return parseDateOnly(dateText);
    } catch {
        throw Object.assign(new Error(`El filtro ${field} debe tener formato YYYY-MM-DD`), {
            statusCode: 400,
            code: 'INVALID_PAYMENT_DATE_FILTER',
            details: { field }
        });
    }
};

/**
 * Obtener todos los pagos de la inmobiliaria (Global) con paginación y búsqueda
 */
router.get('/', authenticateToken, requirePermission('pagos.ver'), withPagination(50), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { search, moneda, metodoPago, estado, desde, hasta, propietarioId, inquilinoId, cuenta, cuentaBancariaId } = req.query;

    const { page: pageNum, limit: limitNum, skip } = res.locals.pagination;

    try {
        const desdeDate = optionalPaymentDateFilter(desde, 'desde');
        const hastaDate = optionalPaymentDateFilter(hasta, 'hasta');
        if (desdeDate && hastaDate && desdeDate > hastaDate) {
            throw Object.assign(new Error('El filtro desde no puede ser posterior al filtro hasta'), {
                statusCode: 400,
                code: 'INVALID_PAYMENT_DATE_RANGE'
            });
        }
        const whereClause: any = {
            liquidacion: {
                inmobiliariaId
            }
        };

        if (search) {
            whereClause.OR = [
                { observaciones: { contains: String(search), mode: 'insensitive' } },
                { liquidacion: { contrato: { propiedad: { direccion: { contains: String(search), mode: 'insensitive' } } } } },
                { liquidacion: { contrato: { inquilinos: { some: { persona: { nombreCompleto: { contains: String(search), mode: 'insensitive' } } } } } } }
            ];
        }
        if (moneda === 'ARS' || moneda === 'USD') whereClause.moneda = moneda;
        if (['EFECTIVO', 'TRANSFERENCIA', 'CHEQUE'].includes(String(metodoPago))) whereClause.metodoPago = metodoPago;
        if (estado === 'ANULADO') whereClause.anuladoEn = { not: null };
        if (estado === 'VIGENTE') whereClause.anuladoEn = null;
        if (cuenta === 'CAJA' || cuenta === 'BANCO') whereClause.movimientoCaja = { is: { cuenta } };
        if (cuentaBancariaId !== undefined) {
            const accountId = Number(cuentaBancariaId);
            if (!Number.isInteger(accountId) || accountId <= 0) {
                throw Object.assign(new Error('La cuenta bancaria del filtro no es válida'), { statusCode: 400, code: 'INVALID_BANK_ACCOUNT_FILTER' });
            }
            whereClause.movimientoCaja = { is: { cuenta: 'BANCO', cuentaBancariaId: accountId } };
        }
        if (desdeDate || hastaDate) whereClause.fechaPago = {
            ...(desdeDate ? { gte: desdeDate } : {}),
            ...(hastaDate ? { lte: hastaDate } : {})
        };
        const contractFilter: any = {};
        if (Number(propietarioId)) contractFilter.propietarios = { some: { personaId: Number(propietarioId) } };
        if (Number(inquilinoId)) contractFilter.inquilinos = { some: { personaId: Number(inquilinoId) } };
        if (Object.keys(contractFilter).length) whereClause.liquidacion = { ...whereClause.liquidacion, contrato: contractFilter };

        const total = await prisma.pago.count({ where: whereClause });

        const pagos = await prisma.pago.findMany({
            where: whereClause,
            include: {
                creadoPor: {
                    select: { id: true, nombreCompleto: true, email: true }
                },
                anuladoPor: {
                    select: { id: true, nombreCompleto: true, email: true }
                },
                movimientoCaja: { select: { cuenta: true, cuentaBancariaId: true, cuentaBancaria: { select: { id: true, banco: true, nombre: true, moneda: true } } } },
                liquidacion: {
                    include: {
                        contrato: {
                            include: {
                                propiedad: true,
                                inquilinos: { where: { esPrincipal: true }, include: { persona: true } },
                                propietarios: { where: { esPrincipal: true }, include: { persona: true } }
                            }
                        }
                    }
                }
            },
            orderBy: [{ fechaPago: 'desc' }, { id: 'desc' }],
            skip,
            take: limitNum
        });

        const auditLogs = await prisma.auditLog.findMany({
            where: {
                inmobiliariaId,
                entidad: 'Pago',
                entidadId: { in: pagos.map(p => p.id) }
            },
            include: {
                usuario: {
                    select: { id: true, nombreCompleto: true, email: true }
                }
            },
            orderBy: { fechaCreacion: 'desc' }
        });

        const pagosConAuditoria = pagos.map(pago => ({
            ...pago,
            auditLogs: auditLogs.filter(log => log.entidadId === pago.id)
        }));

        res.json({
            data: pagosConAuditoria,
            meta: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });
    } catch (error: any) {
        if (error?.statusCode === 400) {
            return res.status(400).json({
                message: error.message || 'Los filtros de pagos no son válidos',
                code: error.code || 'INVALID_PAYMENT_FILTER',
                details: error.details
            });
        }
        console.error('Error fetching pagos globales:', error);
        res.status(500).json({ message: 'Error al obtener los cobros de inquilinos' });
    }
});

/**
 * Registrar un pago entregado por el inquilino.
 * Desde el detalle se aplica a una liquidación explícita. Sin liquidacionId se
 * conserva el flujo global que distribuye sobre las deudas más antiguas.
 */
router.post('/', authenticateToken, requirePermission('pagos.crear'), validateBody(pagoSchema, 'PAYMENT_INVALID'), async (req, res) => {
    const { contratoId, liquidacionId, monto, montoAlquiler, fechaPago, metodoPago, moneda, cuentaBancariaId, comprobante, observaciones, cuotasImputadas, expectedLiquidationVersion, aplicacion, hastaLiquidacionId, huellaCuenta } = req.body;
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;

    try {
        const result = await financialOperation(req as AuthRequest, async (tx) => {
        const paymentDate = fechaPago ? parseDateOnly(fechaPago) : argentinaTodayAsDate();
        assertOperationalDateIsNotFuture(paymentDate, 'La fecha de cobro');
        const contrato = await tx.contrato.findFirst({
            where: { id: Number(contratoId), inmobiliariaId },
            include: { actasRescision: { select: { id: true }, take: 1 } }
        });

        if (!contrato) {
            throw Object.assign(new Error('Contrato no encontrado'), { statusCode: 404 });
        }
        if (contrato.actasRescision?.length) throw Object.assign(new Error('El contrato tiene un cierre sin reclamos emitido'), { statusCode: 409, code: 'CONTRACT_CLOSURE_IMMUTABLE' });

        // Ejecutamos todo en una transacción para asegurar integridad

          const result = await (async () => {
            // Lock parent rows before dependent payments/cash, always in ID order.
            await tx.$queryRaw`SELECT id FROM "Liquidacion" WHERE "contratoId" = ${Number(contratoId)} AND "inmobiliariaId" = ${inmobiliariaId} ORDER BY id FOR UPDATE`;
            const paymentCurrency = moneda || contrato.moneda;
            const rentAccount = aplicacion ? await getRentAccount(tx, inmobiliariaId, hastaLiquidacionId) : null;
            if (montoAlquiler !== undefined) {
                if (paymentCurrency !== contrato.moneda && montoAlquiler > 0) throw Object.assign(new Error('El alquiler sólo se cobra en la moneda del contrato.'), { statusCode: 409, code: 'RENT_CURRENCY_MISMATCH' });
                const current = (await getRentAccount(tx, inmobiliariaId, Number(liquidacionId))).periodos.find(p => p.id === Number(liquidacionId));
                if (!current || (current.saldo != null && montoAlquiler > current.saldo)) throw Object.assign(new Error('La parte de alquiler supera el saldo de este mes.'), { statusCode: 409, code: 'RENT_ALLOCATION_EXCEEDS_BALANCE' });
            }
            if (rentAccount && (rentAccount.estado === 'ANULADA' || rentAccount.contratoId !== Number(contratoId) || rentAccount.moneda !== paymentCurrency || rentAccount.huella !== huellaCuenta || rentAccount.revisar)) {
                throw Object.assign(new Error('La cuenta de alquiler cambió o necesita revisar sus imputaciones. Actualizá la pantalla antes de cobrar.'), { statusCode: 409, code: 'RENT_ACCOUNT_CHANGED' });
            }
            if (!liquidacionId && paymentCurrency !== contrato.moneda) {
                assertSameCurrency(
                    paymentCurrency,
                    contrato.moneda,
                    `No se permite mezclar monedas: para cobrar una moneda adicional, registrá el cobro desde la liquidación correspondiente en ${contrato.moneda}.`
                );
            }
            const cuentaBancaria = metodoPago === 'EFECTIVO' ? null : await tx.cuentaBancaria.findFirst({ where: { id: cuentaBancariaId, inmobiliariaId, activa: true, moneda: paymentCurrency }, select: { id: true } });
            if (metodoPago !== 'EFECTIVO' && !cuentaBancaria) throw Object.assign(new Error('Seleccioná una cuenta bancaria activa para la transferencia o cheque.'), { statusCode: 400, code: 'BANK_ACCOUNT_REQUIRED' });
            // 1. Buscar liquidaciones del contrato que no sean borrador y no estén pagadas del todo
            // Traemos también sus pagos para calcular la deuda actual de cada una
            const liquidaciones = await tx.liquidacion.findMany({
                where: {
                    contratoId: Number(contratoId),
                    inmobiliariaId,
                    // El pago al propietario no cambia la posibilidad de
                    // cobrar al inquilino: sólo los documentos confirmados
                    // con saldo real se consideran aquí.
                    estado: EstadoLiquidacion.CONFIRMADA,
                    ...(rentAccount ? { periodo: { lte: parseDateOnly(rentAccount.periodo) } } : {}),
                    ...(liquidacionId ? { id: Number(liquidacionId) } : {})
                },
                include: {
                    movimientos: true,
                    pagos: { where: { anuladoEn: null } },
                    aplicacionesCredito: true,
                    creditosInquilinoOrigen: issuedCreditAmounts,
                    contrato: {
                        include: { propiedad: true }
                    }
                },
                orderBy: {
                    periodo: 'asc'
                }
            });

            // 2. Calcular deuda real por liquidación y filtrar las que deben algo
            const liquidacionesConDeuda = liquidaciones.map(liq => {
                assertSameCurrency(liq.moneda, contrato.moneda, 'La liquidación tiene una moneda distinta a la del contrato');
                if (!liquidacionId && paymentCurrency !== liq.moneda) {
                    assertSameCurrency(paymentCurrency, liq.moneda, `El pago debe registrarse en ${liq.moneda}; no se permite mezclar monedas en una misma operación`);
                }
                const currencySummary = getLiquidationCurrencySummaries(liq).find(summary => summary.moneda === paymentCurrency);
                if (!currencySummary) {
                    throw Object.assign(new Error(`El pago debe registrarse en ${liq.moneda}; la liquidación no tiene conceptos en ${paymentCurrency}`), {
                        statusCode: 400,
                        code: 'PAYMENT_CURRENCY_NOT_IN_LIQUIDATION'
                    });
                }
                const deuda = new Decimal(rentAccount ? rentAccount.periodos.find(p => p.id === liq.id)?.saldo || 0 : currencySummary?.saldoInquilino || 0);
                return { ...liq, deuda };
            }).filter(l => l.deuda.greaterThan(0));

            if (liquidacionesConDeuda.length === 0) {
                // Si no hay deuda, quizás es un pago adelantado o error? 
                // Por requerimiento técnico: No existen pagos sin liquidación previa.
                throw Object.assign(
                    new Error(liquidacionId
                        ? 'La liquidación indicada no tiene deuda pendiente o no pertenece al contrato'
                        : 'No existen liquidaciones pendientes de pago para este contrato'),
                    { statusCode: 409, code: liquidacionId ? 'LIQUIDATION_NOT_PAYABLE' : 'NO_PENDING_LIQUIDATIONS' }
                );
            }

            const deudaTotal = liquidacionesConDeuda.reduce(
                (total, liquidacion) => total.plus(liquidacion.deuda),
                new Decimal(0)
            );
            const montoEntregado = new Decimal(monto.toString());
            if (montoEntregado.greaterThan(deudaTotal)) {
                throw Object.assign(
                    new Error(`El pago supera ${liquidacionId ? 'la deuda de esta liquidación' : 'la deuda total'}. El máximo permitido es ${formatCurrency(deudaTotal.toString(), paymentCurrency)}`),
                    { statusCode: 409, code: 'PAYMENT_EXCEEDS_DEBT' }
                );
            }

            let montoRestante = montoEntregado;
            const pagosCreados = [];

            // 3. Distribuir el monto
            for (const liq of liquidacionesConDeuda) {
                if (montoRestante.lessThanOrEqualTo(0)) break;

                const montoAAplicar = Decimal.min(montoRestante, liq.deuda);

                const nuevoPago = await tx.pago.create({
                    data: {
                        monto: montoAAplicar,
                        ...(rentAccount ? { montoAlquiler: montoAAplicar } : {}),
                        ...(!rentAccount && montoAlquiler !== undefined ? { montoAlquiler } : {}),
                    moneda: paymentCurrency,
                        fechaPago: paymentDate,
                        metodoPago: metodoPago || MetodoPago.EFECTIVO,
                        comprobante,
                        observaciones,
                        contratoId: Number(contratoId),
                        liquidacionId: liq.id,
                        inmobiliariaId,
                        creadoPorId: usuarioId
                    }
                });

                pagosCreados.push(nuevoPago);
                montoRestante = montoRestante.minus(montoAAplicar);

                if (liquidacionId && cuotasImputadas?.length) {
                    if (paymentCurrency !== liq.moneda) throw Object.assign(new Error('Las cuotas sólo se pueden imputar en la moneda del contrato.'), { statusCode: 409, code: 'INSTALLMENT_CURRENCY_MISMATCH' });
                    const cuotas = await tx.cuotaPlan.findMany({
                        where: { id: { in: cuotasImputadas.map((item: { cuotaId: number }) => item.cuotaId) }, liquidacionId: liq.id },
                        include: { imputacionesPago: { where: { pago: { anuladoEn: null } }, select: { monto: true } } }
                    });
                    if (cuotas.length !== cuotasImputadas.length) throw Object.assign(new Error('Una cuota no pertenece a esta liquidación'), { statusCode: 409, code: 'INVALID_INSTALLMENT_ALLOCATION' });
                    for (const item of cuotasImputadas as Array<{ cuotaId: number; monto: number }>) {
                        const cuota = cuotas.find(candidate => candidate.id === item.cuotaId)!;
                        const anterior = cuota.imputacionesPago.reduce((sum, allocation) => sum.plus(allocation.monto), new Decimal(0));
                        if (anterior.plus(item.monto).greaterThan(cuota.monto)) throw Object.assign(new Error(`La imputación supera el saldo de la cuota ${cuota.numeroCuota}`), { statusCode: 409, code: 'INSTALLMENT_ALLOCATION_EXCEEDS_BALANCE' });
                        await tx.imputacionPagoCuota.create({ data: { pagoId: nuevoPago.id, cuotaId: cuota.id, monto: item.monto } });
                    }
                }

                const cuentaCobro = (metodoPago === 'EFECTIVO' || !metodoPago) ? 'CAJA' : 'BANCO';
                const dir = (liq as any).contrato?.propiedad?.direccion || 'Sin dirección';
                const periodoStr = new Date(liq.periodo).toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });

                await assertCashPeriodOpen(tx, { inmobiliariaId, fecha: paymentDate, cuenta: cuentaCobro, moneda: paymentCurrency, cuentaBancariaId: cuentaBancaria?.id });
                await tx.movimientoCaja.create({
                    data: {
                        inmobiliariaId,
                        tipo: 'INGRESO',
                        concepto: `Cobro Alquiler - ${dir} - Liq. ${periodoStr}`,
                        monto: montoAAplicar,
                        moneda: paymentCurrency,
                        fecha: paymentDate,
                        creadoPorId: usuarioId,
                        contratoId: Number(contratoId),
                        liquidacionId: liq.id,
                        pagoId: nuevoPago.id,
                        metodoPago: metodoPago || MetodoPago.EFECTIVO,
                        cuenta: cuentaCobro
                        , cuentaBancariaId: cuentaBancaria?.id
                    }
                });

                const updatedLiquidation = await tx.liquidacion.updateMany({
                    where: {
                        id: liq.id,
                        estado: EstadoLiquidacion.CONFIRMADA,
                        ...(liquidacionId && expectedLiquidationVersion ? { version: expectedLiquidationVersion } : {})
                    },
                    data: {
                        estadoCobroInquilino: getTenantCollectionStateByCurrency({
                            ...liq,
                            pagos: [...liq.pagos, nuevoPago]
                        }),
                        version: { increment: 1 }
                    }
                });
                if (updatedLiquidation.count !== 1) {
                    throw Object.assign(new Error('La liquidación cambió mientras registrabas el cobro. Actualizá la pantalla e intentá nuevamente'), {
                        statusCode: 409, code: 'LIQUIDATION_CHANGED'
                    });
                }
                await syncInstallmentsForLiquidationSettlement({ tx, liquidacionId: liq.id, usuarioId });
                if (!rentAccount) await createLiquidationVoucherSnapshot({ tx, liquidacionId: liq.id, inmobiliariaId, usuarioId, evento: 'COBRO_INQUILINO' });
            }

            // Si sobró dinero, el sistema no lo permite según la regla "No pagos sin liquidación"
            // pero podríamos considerar dejarlo como saldo a favor en una tabla de caja (futuro).
            // Por ahora, devolvemos lo procesado.

            if (rentAccount) {
                const targets = new Set(pagosCreados.map(p => p.liquidacionId));
                if (!rentAccount.borrador) targets.add(rentAccount.liquidacionId);
                for (const target of targets) await createLiquidationVoucherSnapshot({ tx, liquidacionId: target, inmobiliariaId, usuarioId, evento: 'COBRO_INQUILINO' });
            }
            return {
                pagos: pagosCreados,
                montoSobrante: montoRestante,
                moneda: paymentCurrency,
                modoAplicacion: liquidacionId ? 'LIQUIDACION_ESPECIFICA' : 'DEUDA_MAS_ANTIGUA',
                ...(rentAccount ? { aplicacion: 'ALQUILER_ACUMULADO', distribucion: pagosCreados.map(p => ({ pagoId: p.id, liquidacionId: p.liquidacionId, periodo: rentAccount.periodos.find(row => row.id === p.liquidacionId)!.periodo, monto: Number(p.monto) })) } : {})
            };
        })();

        await auditService.log({
            usuarioId,
            inmobiliariaId,
            accion: 'REGISTRAR_PAGO',
            entidad: 'Contrato',
            entidadId: Number(contratoId),
            detalle: `Pago registrado por ${formatCurrency(monto, result.moneda)} aplicado a ${result.pagos.length} liquidaciones.`
        }, tx);

        const pagosConDetalle = await tx.pago.findMany({
            where: { id: { in: result.pagos.map(p => p.id) } },
            include: {
                liquidacion: {
                    include: {
                        contrato: {
                            include: {
                                propiedad: true,
                                inquilinos: { where: { esPrincipal: true }, include: { persona: true } }
                            }
                        }
                    }
                }
            }
        });

        await Promise.all(pagosConDetalle.map((pago) => {
            const periodo = new Date(pago.liquidacion.periodo).toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
            const propiedad = pago.liquidacion.contrato?.propiedad?.direccion || 'Sin dirección';
            const inquilino = pago.liquidacion.contrato?.inquilinos?.[0]?.persona?.nombreCompleto || 'Sin inquilino';
            const detalle = `Cobro a ${inquilino} por ${formatCurrency(pago.monto.toString(), pago.moneda)} - ${propiedad} - ${periodo}`;

            return auditService.log({
            usuarioId,
            inmobiliariaId,
            accion: 'REGISTRAR_PAGO',
            entidad: 'Pago',
            entidadId: pago.id,
            detalle
        }, tx);
        }));

        await Promise.all(pagosConDetalle.map((pago) => {
            const periodo = new Date(pago.liquidacion.periodo).toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
            const propiedad = pago.liquidacion.contrato?.propiedad?.direccion || 'Sin dirección';

            return auditService.log({
            usuarioId,
            inmobiliariaId,
            accion: 'REGISTRAR_PAGO_LIQUIDACION',
            entidad: 'Liquidacion',
            entidadId: pago.liquidacionId,
            detalle: `Cobro de inquilino por ${formatCurrency(pago.monto.toString(), pago.moneda)} - ${propiedad} - ${periodo}`
        }, tx);
        }));

          return result;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(result);
    } catch (error: any) {
        console.error(error);
        error = financialError(error);
        await auditService.log({
            usuarioId, inmobiliariaId, accion: 'REGISTRAR_PAGO_LIQUIDACION', entidad: 'Liquidacion',
            entidadId: liquidacionId ? Number(liquidacionId) : undefined,
            detalle: error.message, resultado: 'FALLIDO', severidad: 'WARNING'
        });
        res.status(error.statusCode || 400).json({ message: error.message || 'Error al registrar el pago', code: error.code });
    }
});

/**
 * Anular un pago sin borrar historia. La misma transacción marca el pago,
 * revierte su asiento de caja y vuelve a calcular el estado de la liquidación.
 */
router.post('/:id/anular', authenticateToken, requirePermission('pagos.eliminar'), requireRecentAuthentication, validateBody(anulacionSchema), async (req, res) => {
    const pagoId = Number(req.params.id);
    const { motivo } = req.body;
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;

    if (!Number.isInteger(pagoId) || pagoId <= 0) {
        return res.status(400).json({ message: 'Pago inválido' });
    }

    try {
        const result = await prisma.$transaction(async (tx) => {
            const pago = await tx.pago.findFirst({
                where: { id: pagoId, inmobiliariaId },
                include: {
                    contrato: { select: { actasRescision: { select: { id: true }, take: 1 } } },
                    liquidacion: {
                        include: {
                            creditosInquilinoOrigen: issuedCreditAmounts,
                            pagos: { where: { anuladoEn: null }, select: { id: true, monto: true, moneda: true } },
                            pagosPropietario: { where: { anuladoEn: null }, select: { monto: true, moneda: true } }
                        }
                    },
                    movimientoCaja: { include: { reversion: true } }
                }
            });

            if (!pago) {
                throw Object.assign(new Error('Pago no encontrado'), { statusCode: 404, code: 'PAYMENT_NOT_FOUND' });
            }
            if (pago.contrato?.actasRescision?.length) throw Object.assign(new Error('El contrato tiene un cierre sin reclamos emitido'), { statusCode: 409, code: 'CONTRACT_CLOSURE_IMMUTABLE' });
            if (pago.anuladoEn) {
                throw Object.assign(new Error('El pago ya fue anulado'), { statusCode: 409, code: 'PAYMENT_ALREADY_VOIDED' });
            }
            const cobradoLuegoDeAnular = sumAmounts(pago.liquidacion.pagos.filter(item => item.id !== pago.id), pago.moneda)
                .minus(issuedCreditTotal(pago.liquidacion.creditosInquilinoOrigen, pago.moneda));
            if (cobradoLuegoDeAnular.isNegative()) {
                throw Object.assign(new Error('Este cobro respalda un saldo a favor o una devolución. Revisá los ajustes antes de anularlo.'), {
                    statusCode: 409, code: 'PAYMENT_BACKS_TENANT_CREDIT'
                });
            }
            const entregadoPropietario = sumAmounts(pago.liquidacion.pagosPropietario, pago.moneda);
            if (entregadoPropietario.greaterThan(cobradoLuegoDeAnular)
                && !(await userHasPermission(usuarioId, (req as AuthRequest).user!.tipo, 'liquidaciones.adelantar_propietario'))) {
                throw Object.assign(new Error('Anular este cobro aumenta un adelanto vigente. Requiere permiso para adelantar fondos al propietario.'), {
                    statusCode: 403, code: 'OWNER_ADVANCE_PERMISSION_REQUIRED'
                });
            }

            let movimientoOriginal = pago.movimientoCaja;
            if (!movimientoOriginal) {
                movimientoOriginal = await tx.movimientoCaja.findFirst({
                    where: {
                        inmobiliariaId,
                        pagoId: null,
                        tipo: 'INGRESO',
                        contratoId: pago.contratoId,
                        liquidacionId: pago.liquidacionId,
                        monto: pago.monto,
                        moneda: pago.moneda,
                        fecha: pago.fechaPago,
                        metodoPago: pago.metodoPago,
                        reversionDeId: null
                    },
                    include: { reversion: true },
                    orderBy: { id: 'asc' }
                });

            }

            if (!movimientoOriginal || movimientoOriginal.reversion) {
                throw Object.assign(
                    new Error('No se encontró un asiento de caja reversible para este pago'),
                    { statusCode: 409, code: 'PAYMENT_CASH_ENTRY_NOT_REVERSIBLE' }
                );
            }

            const anulacionEn = new Date();
            const fechaCorreccion = argentinaTodayAsDate(anulacionEn);
            const { originalPeriodClosed } = await prepareCashCorrection(tx, {
                inmobiliariaId,
                fechaCorreccion,
                movimientoOriginal: movimientoOriginal
            });
            const updated = await tx.pago.updateMany({
                where: { id: pago.id, inmobiliariaId, anuladoEn: null },
                data: { anuladoEn: anulacionEn, anuladoPorId: usuarioId, motivoAnulacion: motivo }
            });
            if (updated.count !== 1) {
                throw Object.assign(new Error('El pago ya fue anulado'), { statusCode: 409, code: 'PAYMENT_ALREADY_VOIDED' });
            }

            // El documento de pago se anula para recalcular la deuda actual,
            // pero su asiento histórico queda intacto si ese mes ya se cerró.
            if (!originalPeriodClosed) {
                await tx.movimientoCaja.update({
                    where: { id: movimientoOriginal.id },
                    data: { anuladoEn: anulacionEn, anuladoPorId: usuarioId, motivoAnulacion: motivo }
                });
            }

            const movimientoReversion = await tx.movimientoCaja.create({
                data: {
                    inmobiliariaId,
                    tipo: 'EGRESO',
                    concepto: `Reversión pago #${pago.id}: ${movimientoOriginal.concepto}`,
                    monto: pago.monto,
                    moneda: pago.moneda,
                    fecha: fechaCorreccion,
                    metodoPago: movimientoOriginal.metodoPago,
                    cuenta: movimientoOriginal.cuenta,
                    cuentaBancariaId: movimientoOriginal.cuentaBancariaId,
                    observaciones: motivo,
                    creadoPorId: usuarioId,
                    contratoId: pago.contratoId,
                    liquidacionId: pago.liquidacionId,
                    reversionDeId: movimientoOriginal.id
                }
            });

            const liquidacionActualizada = await tx.liquidacion.findUniqueOrThrow({
                where: { id: pago.liquidacionId },
                include: liquidationCurrencyRelations
            });
            const estadoCobroActualizado = getTenantCollectionStateByCurrency(liquidacionActualizada);
            await tx.liquidacion.update({
                where: { id: pago.liquidacionId },
                data: { estadoCobroInquilino: estadoCobroActualizado, version: { increment: 1 } }
            });
            await syncInstallmentsForLiquidationSettlement({ tx, liquidacionId: pago.liquidacionId, usuarioId });
            await createLiquidationVoucherSnapshot({ tx, liquidacionId: pago.liquidacionId, inmobiliariaId, usuarioId, evento: 'ANULACION_COBRO' });
            if (req.body.liquidacionConsultaId && req.body.liquidacionConsultaId !== pago.liquidacionId) {
                const viewed = await tx.liquidacion.findFirst({ where: { id: req.body.liquidacionConsultaId, inmobiliariaId, contratoId: pago.contratoId, estado: 'CONFIRMADA', periodo: { gte: liquidacionActualizada.periodo } } });
                if (!viewed) throw Object.assign(new Error('La liquidación de consulta no corresponde al mismo contrato.'), { statusCode: 400 });
                await createLiquidationVoucherSnapshot({ tx, liquidacionId: viewed.id, inmobiliariaId, usuarioId, evento: 'ANULACION_COBRO' });
            }

            await tx.auditLog.create({
                data: {
                    usuarioId,
                    inmobiliariaId,
                    accion: 'ANULAR_PAGO',
                    entidad: 'Pago',
                    entidadId: pago.id,
                    severidad: 'WARNING',
                    detalle: `Pago de ${formatCurrency(pago.monto.toString(), pago.moneda)} anulado. Motivo: ${motivo}. Asiento inverso #${movimientoReversion.id}.`
                }
            });

            return {
                pagoId: pago.id,
                anuladoEn: anulacionEn,
                motivoAnulacion: motivo,
                movimientoReversion,
                liquidacion: { id: pago.liquidacionId, estadoCobroInquilino: estadoCobroActualizado }
            };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        invalidatePerformanceCache(inmobiliariaId);
        res.json(result);
    } catch (error: any) {
        console.error('Error al anular pago:', error);
        res.status(error.statusCode || 400).json({ message: error.message || 'Error al anular el pago', code: error.code });
    }
});

/**
 * Obtener cobros de inquilinos de un contrato
 */
router.get('/contrato/:id', authenticateToken, requirePermission('pagos.ver'), withPagination(50), async (req, res) => {
    const { id } = req.params;
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const pagination = res.locals.pagination;

    try {
        const pagos = await prisma.pago.findMany({
            where: {
                contratoId: Number(id),
                inmobiliariaId
            },
            include: {
                creadoPor: {
                    select: { id: true, nombreCompleto: true, email: true }
                },
                anuladoPor: {
                    select: { id: true, nombreCompleto: true, email: true }
                },
                liquidacion: {
                    select: { periodo: true, netoACobrar: true, moneda: true }
                }
            },
            orderBy: [{ fechaPago: 'desc' }, { id: 'desc' }],
            skip: pagination.skip,
            take: pagination.limit
        });

        const total = await prisma.pago.count({ where: { contratoId: Number(id), inmobiliariaId } });
        res.json({
            data: pagos,
            meta: {
                total,
                page: pagination.page,
                limit: pagination.limit,
                totalPages: Math.ceil(total / pagination.limit)
            }
        });
    } catch (error) {
        res.status(500).json({ message: 'Error al obtener pagos' });
    }
});

/**
 * Obtener resumen de deuda de un contrato
 */
router.get('/deuda/contrato/:id', authenticateToken, requirePermission('pagos.ver'), async (req, res) => {
    const { id } = req.params;
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const excludeLiquidacionId = req.query.excludeLiquidacionId
        ? Number(req.query.excludeLiquidacionId)
        : undefined;

    try {
        res.json(await getContractDebtSummary(Number(id), inmobiliariaId, excludeLiquidacionId));
    } catch (error) {
        res.status(500).json({ message: 'Error al obtener deuda' });
    }
});

export default router;
