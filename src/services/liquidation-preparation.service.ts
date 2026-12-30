import { parsePagination } from '../utils/pagination';
import { getLiquidationCurrencySummaries, getTenantCollectionStateByCurrency, getOwnerPaymentStateByCurrency, liquidationBalanceSelect, liquidationCurrencyRelations } from './liquidation-currency.service';
import { Decimal } from '@prisma/client/runtime/library';
import { EstadoContrato } from '@prisma/client';
import { prisma } from '../prisma';
import { argentinaTodayAsDate } from '../utils/argentina-date';
import {
    assertValidLiquidationTotals,
    calculateLiquidationTotals,
    getEffectiveRentForPeriod,
    getLiquidationDueDate
} from './liquidacion-financial.service';

export type MonthlyPreparationStatus = 'LISTA' | 'REVISAR' | 'GENERADA' | 'NO_ELEGIBLE';

export type PreparationIssue = {
    codigo: string;
    mensaje: string;
    accion: 'REVISAR_CONTRATO' | 'REVISAR_CUOTAS' | 'VER_LIQUIDACION' | null;
    etiquetaAccion: string | null;
};

const periodEnd = (period: Date) => new Date(Date.UTC(period.getUTCFullYear(), period.getUTCMonth() + 1, 0));
const hasTenantCollectionPending = (state: string | null | undefined) => state === 'PENDIENTE' || state === 'PARCIAL';
const hasOwnerPaymentPending = (state: string | null | undefined) => state === 'PENDIENTE' || state === 'PARCIAL';
const isTenantCollectionResolved = (state: string | null | undefined) => state === 'COBRADO' || state === 'NO_APLICA';
const isOwnerPaymentResolved = (state: string | null | undefined) => state === 'PAGADO' || state === 'NO_APLICA';

const stateLabel: Record<EstadoContrato, string> = {
    PROGRAMADO: 'programado',
    ACTIVO: 'activo',
    EN_CIERRE: 'en cierre',
    PAPELERA: 'en papelera',
    FINALIZADO: 'finalizado',
    RESCINDIDO: 'rescindido'
};

const issue = (
    codigo: string,
    mensaje: string,
    accion: PreparationIssue['accion'] = null,
    etiquetaAccion: string | null = null
): PreparationIssue => ({ codigo, mensaje, accion, etiquetaAccion });

export const getMonthlyLiquidationPreparation = async (inmobiliariaId: number, period: Date) => {
    const end = periodEnd(period);
    const contracts = await prisma.contrato.findMany({
        where: {
            inmobiliariaId,
            eliminadoEn: null,
            administrado: true,
            fechaInicio: { lte: end },
            AND: [
                { OR: [{ fechaFin: { gte: period } }, { fechaEntregaLlaves: { gte: period } }] },
                { OR: [{ fechaEntregaLlaves: null }, { fechaEntregaLlaves: { gte: period } }] }
            ]
        },
        include: {
            propiedad: { select: { id: true, direccion: true, piso: true, departamento: true } },
            actasRescision: { select: { id: true }, take: 1 },
            inquilinos: { where: { esPrincipal: true }, select: { persona: { select: { id: true, nombreCompleto: true } } } },
            propietarios: { where: { esPrincipal: true }, select: { persona: { select: { id: true, nombreCompleto: true } } } },
            actualizaciones: {
                select: { fechaActualizacion: true, fechaVigencia: true, montoAnterior: true },
                orderBy: { fechaActualizacion: 'desc' }
            },
            liquidaciones: {
                where: { periodo: period },
                take: 1,
                include: {
                    ...liquidationCurrencyRelations,
                    propietarioPago: { select: { id: true, nombreCompleto: true } }
                }
            },
            decisionesLiquidacion: { where: { periodo: period }, take: 1 },
            planesCuotas: {
                where: { estado: 'VIGENTE' },
                include: {
                    cuotas: {
                        where: { estado: 'PENDIENTE', liquidacionId: null, fechaVencimiento: { lte: end } },
                        select: { id: true, fechaVencimiento: true, monto: true, moneda: true, numeroCuota: true }
                    }
                }
            }
        },
        orderBy: [{ propiedad: { direccion: 'asc' } }, { id: 'asc' }]
    });

    const overdueContracts = await prisma.liquidacion.findMany({
        where: {
            inmobiliariaId, contratoId: { in: contracts.map(contract => contract.id) },
            estado: 'CONFIRMADA', fechaVencimiento: { lt: argentinaTodayAsDate() },
            contrato: { administrado: true, eliminadoEn: null }
        },
        select: { contratoId: true, ...liquidationBalanceSelect }
    });
    const overdueContractIds = new Set(overdueContracts.filter(item => hasTenantCollectionPending(getTenantCollectionStateByCurrency(item))).map(item => item.contratoId));

    const rows = contracts.map(contract => {
        const existing = contract.liquidaciones[0];
        const decision = contract.decisionesLiquidacion[0];
        const problemas: PreparationIssue[] = [];
        let status: MonthlyPreparationStatus = 'LISTA';
        const effectiveRent = getEffectiveRentForPeriod(contract.montoAlquiler, contract.actualizaciones, period);
        const fee = contract.porcentajeHonorarios !== null
            ? effectiveRent.mul(contract.porcentajeHonorarios).div(100)
            : new Decimal(contract.montoHonorarios.toString());
        const availableInstallments = contract.planesCuotas.flatMap(plan =>
            plan.cuotas.map(installment => ({ installment, plan }))
        );
        const currentInstallments = availableInstallments.filter(({ installment }) =>
            installment.fechaVencimiento >= period && installment.fechaVencimiento <= end
        );
        const overdueInstallments = availableInstallments.filter(({ installment }) => installment.fechaVencimiento < period);

        if (existing) {
            status = 'GENERADA';
            problemas.push(issue('ALREADY_GENERATED', 'La liquidación de este período ya fue generada', 'VER_LIQUIDACION', 'Abrir liquidación'));
        } else if (decision) {
            status = 'NO_ELEGIBLE';
            problemas.push(issue('DISMISSED_FOR_PERIOD', `Omitida conscientemente: ${decision.motivo}`));
        } else if (!contract.administrado) {
            status = 'NO_ELEGIBLE';
            problemas.push(issue('CONTRACT_NOT_MANAGED', 'El contrato no está marcado como administrado', 'REVISAR_CONTRATO', 'Revisar contrato'));
        } else if (contract.estado !== 'ACTIVO' && !(contract.fechaEntregaLlaves && ['EN_CIERRE', 'FINALIZADO'].includes(contract.estado) && !contract.actasRescision.length)) {
            status = 'NO_ELEGIBLE';
            problemas.push(issue('CONTRACT_NOT_ACTIVE', `El contrato está ${stateLabel[contract.estado]} y no corresponde liquidarlo`, 'REVISAR_CONTRATO', 'Revisar contrato'));
        } else {
            if (contract.propietarios.length === 0) {
                problemas.push(issue('PRIMARY_OWNER_MISSING', 'Falta definir el propietario principal', 'REVISAR_CONTRATO', 'Definir propietario'));
            } else if (contract.propietarios.length > 1) {
                problemas.push(issue('MULTIPLE_PRIMARY_OWNERS', 'Hay más de un propietario marcado como principal', 'REVISAR_CONTRATO', 'Corregir propietarios'));
            }
            if (contract.inquilinos.length === 0) {
                problemas.push(issue('PRIMARY_TENANT_MISSING', 'Falta definir el inquilino principal', 'REVISAR_CONTRATO', 'Definir inquilino'));
            } else if (contract.inquilinos.length > 1) {
                problemas.push(issue('MULTIPLE_PRIMARY_TENANTS', 'Hay más de un inquilino marcado como principal', 'REVISAR_CONTRATO', 'Corregir inquilinos'));
            }
            if (effectiveRent.lessThanOrEqualTo(0)) {
                problemas.push(issue('INVALID_RENT', 'El alquiler vigente debe ser mayor que cero', 'REVISAR_CONTRATO', 'Corregir importe'));
            }
            if (fee.lessThan(0)) {
                problemas.push(issue('INVALID_FEE', 'Los honorarios no pueden ser negativos', 'REVISAR_CONTRATO', 'Corregir honorarios'));
            }
            if (contract.porcentajeHonorarios && contract.porcentajeHonorarios.greaterThan(100)) {
                problemas.push(issue('INVALID_FEE_PERCENTAGE', 'El porcentaje de honorarios no puede superar el 100 %', 'REVISAR_CONTRATO', 'Corregir honorarios'));
            }
            currentInstallments.forEach(({ installment, plan }) => {
                if (installment.moneda !== contract.moneda || plan.moneda !== contract.moneda) {
                    problemas.push(issue('INSTALLMENT_CURRENCY_MISMATCH', `La cuota ${installment.numeroCuota} de “${plan.concepto}” tiene una moneda incompatible`, 'REVISAR_CONTRATO', 'Revisar plan de cuotas'));
                }
            });
            try {
                assertValidLiquidationTotals(calculateLiquidationTotals({
                    montoHonorarios: fee,
                    pagaHonorarios: 'PROPIETARIO'
                }, [
                    { tipo: 'INGRESO', monto: effectiveRent, esParaInmobiliaria: false },
                    ...currentInstallments.map(({ installment, plan }) => ({
                        tipo: plan.tipoMovimiento,
                        monto: installment.monto,
                        esParaInmobiliaria: plan.esParaInmobiliaria
                    }))
                ]));
            } catch (error) {
                problemas.push(issue('INVALID_TOTALS', error instanceof Error ? error.message : 'Los importes requieren revisión', 'REVISAR_CONTRATO', 'Revisar importes'));
            }
            if (overdueInstallments.length > 0) {
                problemas.push(issue(
                    'OVERDUE_INSTALLMENTS',
                    `Hay ${overdueInstallments.length} cuota(s) vencida(s). Elegí expresamente si deben incluirse`,
                    'REVISAR_CUOTAS',
                    'Decidir cuotas'
                ));
            }
            if (problemas.length) status = 'REVISAR';
        }

        const resumenMonedas = existing ? getLiquidationCurrencySummaries(existing) : [];
        const principal = resumenMonedas.find(item => item.moneda === contract.moneda);
        const tenantState = existing ? getTenantCollectionStateByCurrency(existing) : null;
        const ownerState = existing ? getOwnerPaymentStateByCurrency(existing) : null;
        const onlyOverdueInstallments = status === 'REVISAR'
            && problemas.every(problem => problem.codigo === 'OVERDUE_INSTALLMENTS');

        const mapInstallment = ({ installment, plan }: typeof availableInstallments[number]) => ({
            id: installment.id,
            numeroCuota: installment.numeroCuota,
            concepto: plan.concepto,
            fechaVencimiento: installment.fechaVencimiento,
            monto: installment.monto.toString(),
            moneda: installment.moneda,
            tipoMovimiento: plan.tipoMovimiento,
            esParaInmobiliaria: plan.esParaInmobiliaria
        });

        return {
            contratoId: contract.id,
            contratoVersion: contract.version,
            status,
            motivos: problemas.map(problem => problem.mensaje),
            problemas,
            descartada: Boolean(decision),
            puedeGenerarseAlResolverCuotas: onlyOverdueInstallments,
            liquidacionId: existing?.id || null,
            estadoLiquidacion: existing?.estado || null,
            fechaLiquidacion: existing?.fechaLiquidacion || null,
            cerradoPorId: existing?.cerradoPorId || null,
            estadoCobroInquilino: tenantState,
            estadoPagoPropietario: ownerState,
            proximaAccion: existing?.estado === 'BORRADOR' ? 'Revisar borrador'
                : existing?.estado === 'CONFIRMADA' && hasTenantCollectionPending(tenantState) ? 'Registrar cobro del inquilino'
                    : existing?.estado === 'CONFIRMADA' && resumenMonedas.some(s => s.saldoACobrarPropietario > 0) ? 'Cobrar al propietario'
                    : existing?.estado === 'CONFIRMADA' && hasOwnerPaymentPending(ownerState) ? `Pagar a ${existing.propietarioNombre || contract.propietarios[0]?.persona.nombreCompleto || 'propietario'}`
                        : existing?.estado === 'CONFIRMADA' ? 'Ver comprobantes'
                            : status === 'LISTA' && contract.fechaEntregaLlaves ? 'Generar liquidación final y cargar alquiler manual'
                                : status === 'LISTA' ? 'Generar borrador'
                                : status === 'REVISAR' ? 'Resolver excepción'
                                    : 'Sin acción pendiente',
            fechaVencimiento: existing?.fechaVencimiento || getLiquidationDueDate(period, contract.diaVencimiento),
            montoAlquiler: effectiveRent.toString(),
            montoHonorarios: fee.toString(),
            totalLiquidacion: existing?.netoACobrar.toString() || null,
            resumenMonedas,
            pagado: String(principal?.cobradoInquilino ?? 0),
            pendiente: String(principal?.saldoInquilino ?? 0),
            vencida: Boolean(existing?.estado === 'CONFIRMADA' && hasTenantCollectionPending(tenantState) && existing.fechaVencimiento && existing.fechaVencimiento < argentinaTodayAsDate()),
            moraHoy: overdueContractIds.has(contract.id),
            cuotasPeriodo: currentInstallments.map(mapInstallment),
            cuotasVencidas: overdueInstallments.map(mapInstallment),
            moneda: contract.moneda,
            propiedad: {
                id: contract.propiedad.id,
                direccion: contract.propiedad.direccion,
                piso: contract.propiedad.piso,
                departamento: contract.propiedad.departamento
            },
            inquilino: contract.inquilinos[0]?.persona || null,
            propietario: existing?.propietarioPago || contract.propietarios[0]?.persona || null
        };
    });

    return {
        periodo: period,
        resumen: {
            total: rows.length,
            moraHoy: rows.filter(row => row.moraHoy).length,
            pendientesGenerar: rows.filter(row => row.status === 'LISTA' || row.status === 'REVISAR').length,
            borradores: rows.filter(row => row.estadoLiquidacion === 'BORRADOR').length,
            pendientesCobro: rows.filter(row => row.estadoLiquidacion === 'CONFIRMADA' && hasTenantCollectionPending(row.estadoCobroInquilino)).length,
            pendientesPagoPropietario: rows.filter(row => row.estadoLiquidacion === 'CONFIRMADA' && hasOwnerPaymentPending(row.estadoPagoPropietario)).length,
            finalizadas: rows.filter(row => row.estadoLiquidacion === 'CONFIRMADA' && isTenantCollectionResolved(row.estadoCobroInquilino) && isOwnerPaymentResolved(row.estadoPagoPropietario)).length,
            revisar: rows.filter(row => row.status === 'REVISAR').length,
            noElegibles: rows.filter(row => row.status === 'NO_ELEGIBLE').length,
            listas: rows.filter(row => row.status === 'LISTA').length,
            generadas: rows.filter(row => row.status === 'GENERADA').length
        },
        data: rows
    };
};

type Preparation = Awaited<ReturnType<typeof getMonthlyLiquidationPreparation>>;
type PreparationRow = Preparation['data'][number];

function matchesState(row: PreparationRow, state: unknown) {
    const confirmed = row.estadoLiquidacion === 'CONFIRMADA';
    const tenantDue = hasTenantCollectionPending(row.estadoCobroInquilino);
    const ownerDue = hasOwnerPaymentPending(row.estadoPagoPropietario);
    switch (state) {
        case 'EN_MORA': return row.moraHoy;
        case 'PENDIENTE_LIQUIDAR': return row.status === 'LISTA' || row.status === 'REVISAR';
        case 'BORRADOR': case 'ANULADA': return row.estadoLiquidacion === state;
        case 'PENDIENTE_COBRO': return confirmed && tenantDue;
        case 'PENDIENTE_PAGO_PROPIETARIO': return confirmed && ownerDue;
        case 'FINALIZADA': return confirmed && !tenantDue && !ownerDue && !row.vencida;
        case 'REQUIERE_REVISION': return !row.estadoLiquidacion && !row.descartada && (row.status === 'REVISAR' || row.status === 'NO_ELEGIBLE');
        case 'OMITIDA': return !row.estadoLiquidacion && row.descartada;
        default: return true;
    }
}

// The indicators cover the full month. Only rows are filtered and paginated.
// Generation and older clients still receive the complete preparation.
export function pagePreparation(preparation: Preparation, query: Record<string, unknown>) {
    const { page, limit } = parsePagination(query.page, query.limit, 30);
    const search = typeof query.q === 'string' ? query.q.trim().toLocaleLowerCase('es-AR') : '';
    const rows = preparation.data.filter(row => {
        if (!matchesState(row, query.estado)) return false;
        const p = row.propiedad;
        return [p.direccion, p.piso || '', p.departamento || ''].join(' ').toLocaleLowerCase('es-AR').includes(search);
    }).sort((a, b) => a.propiedad.direccion.localeCompare(b.propiedad.direccion, 'es-AR') || a.contratoId - b.contratoId);
    const totalPages = Math.max(1, Math.ceil(rows.length / limit));
    const current = Math.min(page, totalPages);
    return {
        periodo: preparation.periodo,
        resumen: preparation.resumen,
        data: rows.slice((current - 1) * limit, current * limit),
        meta: { page: current, limit, total: rows.length, totalPages }
    };
}
