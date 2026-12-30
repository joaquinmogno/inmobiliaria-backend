import { getInstallmentOutstanding } from '../services/installment-plan.service';
import { EstadoLiquidacion } from '@prisma/client';
import { Router } from 'express';
import { AuthRequest } from '../middlewares/auth.middleware';
import { withPagination } from '../middlewares/pagination.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { prisma } from '../prisma';
import { auditService } from '../services/audit.service';
import { argentinaTodayAsDate, parseDateOnly } from '../utils/argentina-date';
import { observeMonthlyPreparation } from '../services/monthly-performance.service';
import { cached } from '../services/performance-cache.service';
import { getMonthlyLiquidationPreparation, pagePreparation } from '../services/liquidation-preparation.service';
import { getVoucherSummary, readLiquidationVoucherSnapshot, restoreVoucherSnapshotCurrencies } from '../services/liquidation-voucher.service';
import { buildOwnerPaymentHistory } from '../services/owner-payment-history.service';
import { issuedCreditAmounts, getAgencyAdvanceExposure, getOwnerPaymentSettlement, getTenantSettlement } from '../services/tenant-credit.service';
import { getOutstandingOwnerAdvances } from '../services/owner-advance.service';
import { getLiquidationCurrencySummaries, getTenantCollectionStateByCurrency, getOwnerPaymentStateByCurrency, findLiquidationFinancialMatches } from '../services/liquidation-currency.service';
import { getContractInternalNote, INTERNAL_CONTRACT_NOTE_ACTIONS } from '../services/contract-internal-note.service';

const router = Router();

router.get('/', requirePermission('liquidaciones.ver'), withPagination(50), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { contratoId, search, estado, estadoCobro, estadoPagoPropietario, periodo, propietarioId, inquilinoId, propiedadId, moneda, soloDeuda, vencidas, pendientePropietario, adelantos, conCuotas } = req.query;
    const { page, limit, skip } = res.locals.pagination;
    const operationalStates = ['PENDIENTE_COBRO', 'EN_MORA', 'PENDIENTE_PAGO_PROPIETARIO', 'FINALIZADA'];
    if (estado && !Object.values(EstadoLiquidacion).includes(String(estado) as EstadoLiquidacion) && !operationalStates.includes(String(estado))) {
        return res.status(400).json({ message: 'Estado de liquidación inválido' });
    }
    if (moneda && !['ARS', 'USD'].includes(String(moneda))) {
        return res.status(400).json({ message: 'Moneda inválida' });
    }
    if (estadoCobro && !['PENDIENTE', 'PARCIAL', 'COBRADO', 'NO_APLICA'].includes(String(estadoCobro))) return res.status(400).json({ message: 'Estado de cobro inválido' });
    if (estadoPagoPropietario && !['PENDIENTE', 'PARCIAL', 'PAGADO', 'NO_APLICA'].includes(String(estadoPagoPropietario))) return res.status(400).json({ message: 'Estado de pago al propietario inválido' });
    try {
        const where: any = {
            inmobiliariaId,
            ...(contratoId ? { contratoId: Number(contratoId) } : {}),
            ...(estado && Object.values(EstadoLiquidacion).includes(String(estado) as EstadoLiquidacion) ? { estado: String(estado) as EstadoLiquidacion } : {}),
            ...(periodo ? { periodo: parseDateOnly(String(periodo).slice(0, 10)) } : {}),
            ...(moneda ? { OR: [{ moneda: String(moneda) }, { movimientos: { some: { moneda: String(moneda) } } }] } : {}),
            ...(propiedadId ? { contrato: { propiedadId: Number(propiedadId) } } : {}),
            ...(vencidas === 'true' ? { estado: 'CONFIRMADA', fechaVencimiento: { lt: argentinaTodayAsDate() } } : {}),
            ...(pendientePropietario === 'true' ? { estado: 'CONFIRMADA' } : {}),
            ...(conCuotas === 'true' ? { cuotas: { some: {} } } : {})
        };
        const today = argentinaTodayAsDate();
        const contractFilters: any[] = [];
        if (search) contractFilters.push({ OR: [
            { propiedad: { direccion: { contains: String(search), mode: 'insensitive' } } },
            { inquilinos: { some: { persona: { nombreCompleto: { contains: String(search), mode: 'insensitive' } } } } },
            { propietarios: { some: { persona: { nombreCompleto: { contains: String(search), mode: 'insensitive' } } } } }
        ] });
        if (propietarioId) contractFilters.push({ propietarios: { some: { personaId: Number(propietarioId) } } });
        if (inquilinoId) contractFilters.push({ inquilinos: { some: { personaId: Number(inquilinoId) } } });
        if (contractFilters.length) {
            where.contrato = where.contrato ? { AND: [where.contrato, ...contractFilters] } : { AND: contractFilters };
        }

        if (adelantos === 'true') {
            const advanceIds = (await getOutstandingOwnerAdvances(prisma, inmobiliariaId)).map(item => item.liquidacionId);
            where.id = { in: advanceIds };
        }

        if (soloDeuda === 'true' || vencidas === 'true' || pendientePropietario === 'true' || operationalStates.includes(String(estado)) || estadoCobro || estadoPagoPropietario) {
            if (soloDeuda === 'true' || operationalStates.includes(String(estado))) where.AND = [{ estado: 'CONFIRMADA' }];
            const ids = await findLiquidationFinancialMatches(prisma, where, row => {
                const tenant = getTenantCollectionStateByCurrency(row);
                const owner = getOwnerPaymentStateByCurrency(row);
                const owesTenant = tenant === 'PENDIENTE' || tenant === 'PARCIAL';
                const owesOwner = owner === 'PENDIENTE' || owner === 'PARCIAL';
                const overdue = Boolean(row.fechaVencimiento && row.fechaVencimiento < today);
                return (!(soloDeuda === 'true' || vencidas === 'true') || owesTenant)
                    && (pendientePropietario !== 'true' || owesOwner)
                    && (!estadoCobro || tenant === estadoCobro)
                    && (!estadoPagoPropietario || owner === estadoPagoPropietario)
                    && (estado !== 'PENDIENTE_COBRO' || (owesTenant && !overdue))
                    && (estado !== 'EN_MORA' || (owesTenant && overdue))
                    && (estado !== 'PENDIENTE_PAGO_PROPIETARIO' || (!owesTenant && owesOwner))
                    && (estado !== 'FINALIZADA' || (!owesTenant && !owesOwner));
            });
            where.id = { in: ids };
        }

        const [total, liquidaciones] = await prisma.$transaction([
            prisma.liquidacion.count({ where }),
            prisma.liquidacion.findMany({
                where,
                include: {
                    contrato: {
                        include: {
                            propiedad: true,
                            inquilinos: { where: { esPrincipal: true }, include: { persona: true } },
                            propietarios: { where: { esPrincipal: true }, include: { persona: true } }
                        }
                    },
                    pagos: { where: { anuladoEn: null } },
                    creditosInquilinoOrigen: issuedCreditAmounts,
                    aplicacionesCredito: true,
                    movimientos: { select: { tipo: true, monto: true, moneda: true, esParaInmobiliaria: true } },
                    pagosPropietario: { where: { anuladoEn: null }, select: { monto: true, moneda: true } }
                },
                orderBy: [{ periodo: 'desc' }, { id: 'desc' }],
                skip,
                take: limit
            })
        ]);
        // El listado también necesita el resumen financiero, no sólo el detalle.
        // Se reconstruye desde los movimientos vigentes para que el saldo mostrado
        // sea el mismo que se usa al registrar una entrega o un adelanto.
        const data = liquidaciones.map(liquidacion => {
            const tenantSettlement = getTenantSettlement(liquidacion);
            const ownerSettlement = getOwnerPaymentSettlement(liquidacion);
            return {
                ...liquidacion,
                estadoCobroInquilino: getTenantCollectionStateByCurrency(liquidacion),
                estadoPagoPropietario: getOwnerPaymentStateByCurrency(liquidacion),
                resumenMonedas: getLiquidationCurrencySummaries(liquidacion),
                montoPagadoPropietario: ownerSettlement.pagado.toNumber(),
                resumenOperativo: {
                    cobradoInquilino: tenantSettlement.pagos.toNumber(),
                    creditoAplicadoInquilino: tenantSettlement.creditosAplicados.toNumber(),
                    saldoInquilino: tenantSettlement.saldo.toNumber(),
                    pagadoPropietario: ownerSettlement.pagado.toNumber(),
                    saldoPropietario: ownerSettlement.saldo.toNumber(),
                    capitalPropioExpuesto: getAgencyAdvanceExposure(liquidacion).toNumber()
                }
            };
        });
        res.json({ data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
    } catch (error) {
        console.error('Error fetching liquidaciones:', error);
        res.status(500).json({ message: 'Error al obtener liquidaciones' });
    }
});

// Read the actual postings, including later reversals. Never return the stored
// operation response, which can contain bank details and internal notes.
for (const owner of [false, true]) {
    const path = owner ? '/:id/entregas-recientes' : '/:id/cobros-recientes';
    const permission = owner ? 'liquidaciones.pagar_propietario' : 'pagos.crear';
    router.get(path, requirePermission('liquidaciones.ver'), requirePermission(permission), async (req: AuthRequest, res) => {
        const liquidacionId = Number(req.params.id);
        if (!Number.isSafeInteger(liquidacionId) || liquidacionId < 1) {
            return res.status(400).json({ message: 'Liquidación inválida' });
        }
        const { id: creadoPorId, inmobiliariaId } = req.user!;
        const query = {
            where: { inmobiliariaId, liquidacionId, creadoPorId },
            select: { id: true, fechaPago: true, fechaCreacion: true, monto: true, moneda: true, anuladoEn: true },
            orderBy: { id: 'desc' }, take: 5
        } as const;
        const rows = owner ? await prisma.pagoPropietario.findMany(query) : await prisma.pago.findMany(query);
        res.json(rows.map(({ fechaPago, ...row }) => ({ ...row, fecha: fechaPago })));
    });
}

router.get('/preparacion', requirePermission('liquidaciones.ver'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const periodo = String(req.query.periodo || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(periodo)) {
        return res.status(400).json({ message: 'El período debe tener formato YYYY-MM-01', code: 'INVALID_LIQUIDATION_PERIOD' });
    }
    if (res.destroyed) return;
    const sample = observeMonthlyPreparation(res, (req as AuthRequest).user!.id);
    try {
        const paginated = req.query.page !== undefined;
        const prepare = () => getMonthlyLiquidationPreparation(inmobiliariaId, parseDateOnly(periodo));
        const preparation = paginated
            ? await cached('inmobiliaria:' + inmobiliariaId + ':preparacion:' + periodo, 15_000, prepare, state => { sample.cache = state; })
            : await prepare();
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id,
            inmobiliariaId,
            accion: 'PREPARAR_LIQUIDACIONES_PERIODO',
            entidad: 'Liquidacion',
            detalle: JSON.stringify({ periodo, resumen: preparation.resumen })
        });
        const result = paginated ? pagePreparation(preparation, req.query) : preparation;
        sample.rows = preparation.data.length;
        sample.sent = result.data.length;
        res.json(result);
    } catch (error) {
        console.error('Error preparing monthly liquidations:', error);
        res.status(500).json({ message: 'No se pudo preparar el período' });
    }
});

router.get('/filtros', requirePermission('liquidaciones.ver'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const periodRows = await prisma.liquidacion.groupBy({
        by: ['periodo'], where: { inmobiliariaId }, orderBy: { periodo: 'desc' }
    });
    // Las personas e inmuebles no se descargan completos: se buscan de forma
    // remota y paginada desde los endpoints siguientes.
    res.json({
        periodos: periodRows.map(row => row.periodo),
        monedas: ['ARS', 'USD']
    });
});

router.get('/filtros/personas', requirePermission('liquidaciones.ver'), withPagination(25), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const role = String(req.query.rol || '');
    const search = String(req.query.search || '').trim();
    const requestedId = Number(req.query.id);
    if (role !== 'PROPIETARIO' && role !== 'INQUILINO') {
        return res.status(400).json({ message: 'Rol de persona inválido' });
    }

    const relation = role === 'PROPIETARIO' ? 'contratosPropietario' : 'contratosInquilino';
    const where: any = {
        inmobiliariaId,
        [relation]: { some: { contrato: { inmobiliariaId, liquidaciones: { some: {} } } } },
        ...(Number.isInteger(requestedId) && requestedId > 0 ? { id: requestedId } : {}),
        ...(search ? { OR: [
            { nombreCompleto: { contains: search, mode: 'insensitive' } },
            { dni: { contains: search, mode: 'insensitive' } },
            { cuit: { contains: search, mode: 'insensitive' } }
        ] } : {})
    };
    const { page, limit, skip } = res.locals.pagination;
    const [total, data] = await prisma.$transaction([
        prisma.persona.count({ where }),
        prisma.persona.findMany({
            where,
            select: { id: true, nombreCompleto: true },
            orderBy: [{ nombreCompleto: 'asc' }, { id: 'asc' }],
            skip,
            take: limit
        })
    ]);
    res.json({ data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
});

router.get('/filtros/propiedades', requirePermission('liquidaciones.ver'), withPagination(25), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const search = String(req.query.search || '').trim();
    const requestedId = Number(req.query.id);
    const where: any = {
        inmobiliariaId,
        contratos: { some: { liquidaciones: { some: {} } } },
        ...(Number.isInteger(requestedId) && requestedId > 0 ? { id: requestedId } : {}),
        ...(search ? { OR: [
            { direccion: { contains: search, mode: 'insensitive' } },
            { partidaInmobiliaria: { contains: search.toUpperCase(), mode: 'insensitive' } },
            { matricula: { contains: search.toUpperCase(), mode: 'insensitive' } }
        ] } : {})
    };
    const { page, limit, skip } = res.locals.pagination;
    const [total, data] = await prisma.$transaction([
        prisma.propiedad.count({ where }),
        prisma.propiedad.findMany({
            where,
            select: { id: true, direccion: true, piso: true, departamento: true },
            orderBy: [{ direccion: 'asc' }, { id: 'asc' }],
            skip,
            take: limit
        })
    ]);
    res.json({ data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
});

router.get('/contrato/:contratoId/periodos', requirePermission('liquidaciones.ver'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const contratoId = Number(req.params.contratoId);
    if (!Number.isInteger(contratoId) || contratoId <= 0) return res.status(400).json({ message: 'Contrato inválido' });
    const contrato = await prisma.contrato.findFirst({
        where: { id: contratoId, inmobiliariaId },
        include: {
            propiedad: true,
            cuentaCobroAcordada: { select: { id: true, banco: true, nombre: true } },
            inquilinos: { where: { esPrincipal: true }, include: { persona: true } },
            propietarios: { where: { esPrincipal: true }, include: { persona: true } },
            actasRescision: { select: { id: true }, take: 1 },
            decisionesLiquidacion: true,
            liquidaciones: {
                include: {
                    pagos: { where: { anuladoEn: null }, select: { monto: true, moneda: true, fechaPago: true, metodoPago: true, observaciones: true, comprobante: true, movimientoCaja: { select: { tarjetaDescripcion: true } } } },
                    creditosInquilinoOrigen: issuedCreditAmounts,
                    aplicacionesCredito: { select: { monto: true } },
                    pagosPropietario: { where: { anuladoEn: null }, select: { monto: true, moneda: true, fechaPago: true, metodoPago: true, observaciones: true, comprobante: true, movimientoCaja: { select: { tarjetaDescripcion: true } } } },
                    movimientos: { select: { concepto: true, observaciones: true, tipo: true, monto: true, moneda: true, esParaInmobiliaria: true } },
                    cuotas: { include: { plan: { select: { concepto: true, _count: { select: { cuotas: true } } } }, imputacionesPago: { where: { pago: { anuladoEn: null } }, select: { monto: true } } } },
                    ajustes: { select: { id: true, tipo: true, concepto: true, motivo: true, fechaCreacion: true } }
                },
                orderBy: { periodo: 'asc' }
            }
        }
    });
    if (!contrato) return res.status(404).json({ message: 'Contrato no encontrado' });

    const today = argentinaTodayAsDate();
    const first = new Date(Date.UTC(contrato.fechaInicio.getUTCFullYear(), contrato.fechaInicio.getUTCMonth(), 1));
    const lastDate = contrato.fechaEntregaLlaves || contrato.fechaFin;
    const last = new Date(Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth(), 1));
    const periodos = [];
    for (let cursor = first; cursor <= last; cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))) {
        const key = cursor.toISOString().slice(0, 7);
        const liquidacion = contrato.liquidaciones.find(item => item.periodo.toISOString().slice(0, 7) === key);
        const decision = contrato.decisionesLiquidacion.find(item => item.periodo.toISOString().slice(0, 7) === key);
        const tenant = liquidacion ? getTenantSettlement(liquidacion) : null;
        const owner = liquidacion ? getOwnerPaymentSettlement(liquidacion) : null;
        const currencies = liquidacion ? getLiquidationCurrencySummaries(liquidacion) : [];
        const tenantPending = currencies.some(item => item.saldoInquilino > 0);
        const ownerPending = currencies.some(item => (item.saldoPropietario > 0 || item.saldoACobrarPropietario > 0));
        const estado = liquidacion?.estado === 'ANULADA' ? 'ANULADA'
            : liquidacion?.estado === 'BORRADOR' ? 'BORRADOR'
                : liquidacion && tenantPending && liquidacion.fechaVencimiento && liquidacion.fechaVencimiento < today ? 'EN_MORA'
                    : liquidacion && tenantPending ? 'PENDIENTE_COBRO'
                        : liquidacion && ownerPending ? 'PENDIENTE_PAGO_PROPIETARIO'
                            : liquidacion ? 'FINALIZADA'
                                : decision ? 'OMITIDA'
                                    : !contrato.administrado || (contrato.estado !== 'ACTIVO' && !(contrato.fechaEntregaLlaves && ['EN_CIERRE', 'FINALIZADO'].includes(contrato.estado) && !contrato.actasRescision.length && cursor <= new Date(Date.UTC(contrato.fechaEntregaLlaves.getUTCFullYear(), contrato.fechaEntregaLlaves.getUTCMonth(), 1)))) || contrato.inquilinos.length !== 1 || contrato.propietarios.length !== 1 || Number(contrato.montoAlquiler) <= 0 ? 'REQUIERE_REVISION'
                                        : 'PENDIENTE_LIQUIDAR';
        periodos.push({
            periodo: cursor.toISOString().slice(0, 10), estado,
            liquidacionId: liquidacion?.id || null,
            estadoLiquidacion: liquidacion?.estado || null,
            estadoCobroInquilino: liquidacion ? getTenantCollectionStateByCurrency(liquidacion) : null,
            estadoPagoPropietario: liquidacion ? getOwnerPaymentStateByCurrency(liquidacion) : null,
            fechaLiquidacion: liquidacion?.fechaLiquidacion || null,
            cerradoPorId: liquidacion?.cerradoPorId || null,
            resumenMonedas: liquidacion ? getLiquidationCurrencySummaries(liquidacion) : [],
            total: liquidacion ? Number(liquidacion.netoACobrar) : null,
            cobrado: tenant ? tenant.pagos.toNumber() : 0,
            saldoInquilino: tenant ? tenant.saldo.toNumber() : 0,
            pagadoPropietario: owner ? owner.pagado.toNumber() : 0,
            saldoPropietario: owner ? owner.saldo.toNumber() : 0,
            fechaVencimiento: liquidacion?.fechaVencimiento || null,
            pagos: liquidacion?.pagos || [],
            pagosPropietario: liquidacion?.pagosPropietario.map(payment => ({ ...payment, tarjetaDescripcion: payment.movimientoCaja?.tarjetaDescripcion })) || [],
            cuotas: liquidacion?.cuotas.map(cuota => ({
                id: cuota.id, concepto: cuota.plan.concepto, numeroCuota: cuota.numeroCuota,
                cantidadCuotas: cuota.plan._count.cuotas, monto: Number(cuota.monto), estado: cuota.estado,
                saldo: getInstallmentOutstanding(cuota).toNumber()
            })) || [],
            ajustes: liquidacion?.ajustes || [],
            observacion: decision?.motivo || null,
            observaciones: [
                ...(decision?.motivo ? [`Omisión: ${decision.motivo}`] : []),
                ...(liquidacion?.movimientos.flatMap(item => item.observaciones ? [`${item.concepto}: ${item.observaciones}`] : []) || []),
                ...(liquidacion?.pagos.flatMap(item => item.observaciones ? [`Cobro: ${item.observaciones}`] : []) || []),
                ...(liquidacion?.pagosPropietario.flatMap(item => item.observaciones ? [`Pago al propietario: ${item.observaciones}`] : []) || []),
                ...(liquidacion?.ajustes.map(item => `Ajuste ${item.concepto}: ${item.motivo}`) || [])
            ]
        });
    }
    const requested = typeof req.query.periodo === 'string' ? req.query.periodo.slice(0, 7) : null;
    const oldestOverdue = periodos.find(item => item.estado === 'EN_MORA');
    const current = today.toISOString().slice(0, 7);
    const defaultPeriod = oldestOverdue?.periodo || periodos.find(item => item.periodo.slice(0, 7) === requested)?.periodo
        || periodos.find(item => item.periodo.slice(0, 7) === current)?.periodo || periodos[periodos.length - 1]?.periodo;
    res.json({
        contrato: {
            id: contrato.id, montoAlquiler: contrato.montoAlquiler, version: contrato.version, estado: contrato.estado, moneda: contrato.moneda, fechaEntregaLlaves: contrato.fechaEntregaLlaves,
            fechaInicio: contrato.fechaInicio, fechaFin: contrato.fechaFin, fechaProximaActualizacion: contrato.fechaProximaActualizacion,
            frecuenciaActualizacionMeses: contrato.frecuenciaActualizacionMeses,
            requiereActualizacion: contrato.requiereActualizacion, diaVencimiento: contrato.diaVencimiento,
            modalidadCobroInquilino: contrato.modalidadCobroInquilino, modalidadPagoPropietario: contrato.modalidadPagoPropietario,
            cuentaCobroAcordada: contrato.cuentaCobroAcordada,
            propiedad: contrato.propiedad,
            inquilino: contrato.inquilinos[0]?.persona || null,
            propietario: contrato.propietarios[0]?.persona || null
        },
        defaultPeriod,
        periodos
    });
});

router.get('/:id', requirePermission('liquidaciones.ver'), withPagination(10, {
    pageParam: 'auditPage', limitParam: 'auditLimit', localsKey: 'auditPagination'
}), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const liquidationId = Number(req.params.id);
    try {
        const liquidacion = await prisma.liquidacion.findFirst({
            where: { id: liquidationId, inmobiliariaId },
            include: {
                anticipoAlquiler: true,
                cobrosPropietario: { include: { movimientoCaja: { select: { metodoPago: true, comprobante: true, observaciones: true } } }, orderBy: { id: 'asc' } },
                movimientos: true,
                contrato: {
                    include: {
                        propiedad: true,
                        cuentaCobroAcordada: { select: { id: true, banco: true, nombre: true } },
                        inquilinos: { include: { persona: true }, orderBy: { esPrincipal: 'desc' } },
                        propietarios: { include: { persona: true }, orderBy: { esPrincipal: 'desc' } },
                        serviciosGastos: { orderBy: { orden: 'asc' } },
                        notaInternaActualizadaPor: { select: { id: true, nombreCompleto: true } },
                        actualizaciones: { orderBy: { fechaActualizacion: 'desc' } }
                    }
                },
                pagos: { where: { anuladoEn: null }, include: { creadoPor: { select: { id: true, nombreCompleto: true, email: true } }, imputacionesCuotas: { include: { cuota: { select: { id: true, numeroCuota: true, plan: { select: { concepto: true } } } } } }, movimientoCaja: { select: { cuenta: true, cuentaBancaria: { select: { id: true, banco: true, nombre: true } } } } } },
                cuotas: { include: { plan: { select: { concepto: true, _count: { select: { cuotas: true } } } }, imputacionesPago: { where: { pago: { anuladoEn: null } }, select: { monto: true } } } },
                ajustes: {
                    include: {
                        creadoPor: { select: { id: true, nombreCompleto: true } },
                        creditoInquilino: {
                            include: {
                                aplicaciones: {
                                    include: { liquidacion: { select: { id: true, periodo: true } } },
                                    orderBy: { fechaAplicacion: 'desc' }
                                },
                                movimientoDevolucion: { select: { id: true, fecha: true, metodoPago: true, tarjetaDescripcion: true } }
                            }
                        }
                    },
                    orderBy: { fechaCreacion: 'desc' }
                },
                creditosInquilinoOrigen: issuedCreditAmounts,
                aplicacionesCredito: {
                    include: {
                        creditoInquilino: {
                            include: { ajusteLiquidacion: { select: { id: true, concepto: true } } }
                        }
                    },
                    orderBy: { fechaAplicacion: 'desc' }
                },
                pagosPropietario: {
                    include: {
                        propietario: { select: { id: true, nombreCompleto: true } },
                        creadoPor: { select: { id: true, nombreCompleto: true } },
                        anuladoPor: { select: { id: true, nombreCompleto: true } },
                        movimientoCaja: { select: { id: true, tarjetaId: true, tarjetaDescripcion: true, reversion: { select: { id: true, fecha: true, fechaCreacion: true } } } }
                    },
                    orderBy: [{ fechaCreacion: 'asc' }, { id: 'asc' }]
                },
                propietarioPago: { select: { id: true, nombreCompleto: true } },
                pagoPropietarioMovimiento: {
                    select: { id: true, monto: true, fecha: true, metodoPago: true, cuenta: true, anuladoEn: true }
                },
                comprobantes: {
                    select: {
                        id: true,
                        version: true,
                        fechaEmision: true,
                        fotografia: true,
                        creadoPor: { select: { id: true, nombreCompleto: true } }
                    },
                    orderBy: { version: 'desc' }
                },
                creadoPor: { select: { id: true, nombreCompleto: true, email: true } },
                confirmadoPor: { select: { id: true, nombreCompleto: true, email: true } },
                cerradoPor: { select: { id: true, nombreCompleto: true, email: true } }
            }
        });
        if (!liquidacion) return res.status(404).json({ message: 'Liquidación no encontrada' });
        const auditLogs = await auditService.history({
            inmobiliariaId, entidad: 'Liquidacion', entidadId: liquidationId, ...res.locals.auditPagination,
            relatedRecords: [{ entidad: 'Contrato', entidadId: liquidacion.contratoId, acciones: INTERNAL_CONTRACT_NOTE_ACTIONS }]
        });
        const { comprobantes, pagosPropietario, ...detalleLiquidacion } = liquidacion;
        const tenantSettlement = getTenantSettlement(liquidacion);
        const ownerSettlement = getOwnerPaymentSettlement({ ...liquidacion, pagosPropietario: pagosPropietario.filter(payment => !payment.anuladoEn) });
        const resumenMonedas = getLiquidationCurrencySummaries({
            ...liquidacion,
            pagosPropietario: pagosPropietario.filter(payment => !payment.anuladoEn)
        });
        const resumenComprobantes = await Promise.all(comprobantes.map(async comprobante => {
            const snapshot = readLiquidationVoucherSnapshot(comprobante.fotografia);
            // La tarjeta usa la misma recuperación de monedas que el PDF, sin
            // modificar la fotografía ni tomar importes de la liquidación actual.
            const restored = snapshot ? await restoreVoucherSnapshotCurrencies(snapshot, prisma) : null;
            return getVoucherSummary(comprobante, restored);
        }));
        res.json({
            ...detalleLiquidacion,
            estadoCobroInquilino: getTenantCollectionStateByCurrency(liquidacion),
            estadoPagoPropietario: getOwnerPaymentStateByCurrency(liquidacion),
            notaInternaContrato: getContractInternalNote(liquidacion.contrato),
            montoPagadoPropietario: ownerSettlement.pagado.toNumber(),
            comprobantes: resumenComprobantes,
            historialPagosPropietario: buildOwnerPaymentHistory(liquidacion.montoPropietario, pagosPropietario, Object.fromEntries(resumenMonedas.map(summary => [summary.moneda, summary.montoPropietario]))),
            resumenMonedas,
            resumenOperativo: {
                cobradoInquilino: tenantSettlement.pagos.toNumber(),
                creditoAplicadoInquilino: tenantSettlement.creditosAplicados.toNumber(),
                saldoInquilino: tenantSettlement.saldo.toNumber(),
                pagadoPropietario: ownerSettlement.pagado.toNumber(),
                saldoPropietario: ownerSettlement.saldo.toNumber(),
                capitalPropioExpuesto: getAgencyAdvanceExposure({ moneda: liquidacion.moneda, pagos: liquidacion.pagos, creditosInquilinoOrigen: liquidacion.creditosInquilinoOrigen, pagosPropietario: pagosPropietario.filter(payment => !payment.anuladoEn) }).toNumber()
            },
            auditLogs: auditLogs.data,
            auditMeta: auditLogs.meta
        });
    } catch {
        res.status(500).json({ message: 'Error al obtener detalle de liquidación' });
    }
});

export default router;
