import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { issuedCreditAmounts, getTenantSettlement } from './tenant-credit.service';
import { getLiquidationCurrencySummaries } from './liquidation-currency.service';
import { getRentAccount } from './rent-account.service';

type Totals = {
    totalIngresos: number;
    totalDescuentos: number;
    netoACobrar: number;
    montoPropietario: number;
    montoHonorarios: number;
    montoAlquilerBase: number;
};

export type LiquidationVoucherSnapshot = {
    schemaVersion: 1;
    cuentaAlquiler?: Awaited<ReturnType<typeof getRentAccount>>;
    version: number;
    emitidoEn: string;
    evento?: 'CONFIRMACION' | 'AJUSTE' | 'COBRO_INQUILINO' | 'ANULACION_COBRO' | 'PAGO_PROPIETARIO' | 'ANULACION_PAGO_PROPIETARIO' | 'NOTA_LIQUIDACION' | 'ALQUILER_ANTICIPADO' | 'ANULACION_ANTICIPO' | 'COBRO_PROPIETARIO' | 'ANULACION_COBRO_PROPIETARIO' | 'IMPUTACION_ALQUILER';
    totalesOriginales: Totals;
    anticipoAlquiler?: { id: number; fechaPago: string; periodoDesde: string; periodoHasta: string; propietarioNombre: string; observaciones: string } | null;
    cobrosPropietario?: Array<{ id: number; monto: number; moneda: string; fechaPago: string; metodoPago: string; comprobante: string | null; observaciones: string | null }>;
    liquidacion: {
        montoAlquilerAnticipado?: number;
        cobradoPropietarioARS?: number;
        cobradoPropietarioUSD?: number;
        id: number;
        estado: string;
        periodo: string;
        fechaCreacion: string;
        fechaConfirmacion: string | null;
        fechaVencimiento: string | null;
        moneda: string;
        totales: Totals;
        pagaHonorarios: string;
        porcentajeHonorarios: number | null;
        propiedadDireccion: string | null;
        inquilinoNombre: string | null;
        propietarioNombre: string | null;
        notaLiquidacion?: string | null;
        destinatarioNotaLiquidacion?: 'INQUILINO' | 'PROPIETARIO' | 'AMBOS';
    };
    contrato: {
        id: number;
        fechaInicio: string;
        fechaFin: string;
        fechaProximaActualizacion: string | null;
        requiereActualizacion: boolean;
        tipoAjuste: string | null;
        porcentajeActualizacion: number | null;
        pagaHonorarios: string;
        modalidadCobroInquilino?: string | null;
        modalidadPagoPropietario?: string | null;
        cuentaCobroAcordada?: { banco: string; nombre: string } | null;
        propiedad: Record<string, unknown>;
        inquilinos: Array<{ id: number; esPrincipal: boolean; persona: Record<string, unknown> }>;
        propietarios: Array<{ id: number; esPrincipal: boolean; persona: Record<string, unknown> }>;
    };
    movimientos: Array<{ id: number; tipo: string; concepto: string; monto: number; moneda?: string; esParaInmobiliaria: boolean; observaciones: string | null }>;
    pagos: Array<{ id: number; monto: number; moneda?: string; fechaPago: string; metodoPago: string; comprobante: string | null; observaciones: string | null; cuenta?: string | null; imputacionesCuotas?: Array<{ cuotaId: number; monto: number; concepto: string; numeroCuota: number }> }>;
    pagosPropietario?: Array<{ id: number; monto: number; moneda?: string; fechaPago: string; metodoPago: string; comprobante: string | null; observaciones: string | null; cuenta: string }>;
    aplicacionesCredito: Array<{ id: number; monto: number; fechaAplicacion: string; creditoInquilinoId: number; concepto: string }>;
    deudaAnterior: {
        totalDeuda: number;
        moneda: string;
        detalle: Array<{ id: number; periodo: string; neto: number; pagado: number; creditosAplicados: number; deuda: number; moneda: string; estado: string }>;
    };
    ajustes: Array<{
        id: number;
        tipo: string;
        concepto: string;
        motivo: string;
        montoInquilino?: number;
        montoPropietario?: number;
        monto: number;
        impactoInquilino: number;
        impactoPropietario: number;
        fechaCreacion: string;
        creadoPor: { id: number; nombreCompleto: string };
        creditoInquilino: { id: number; montoOriginal?: number; saldoPendiente: number; estado: string; destino: string } | null;
    }>;
};

const asNumber = (value: Decimal | number | string | null | undefined) => Number(value || 0);
const asDate = (value: Date | string | null | undefined) => value ? new Date(value).toISOString() : null;

const selectPersona = (persona: any) => ({
    id: persona.id,
    nombreCompleto: persona.nombreCompleto,
    dni: persona.dni || null,
    cuit: persona.cuit || null,
    email: persona.email || null,
    telefono: persona.telefono || null,
    direccion: persona.direccion || null,
    aliasBancario: persona.aliasBancario || null
});

const totalsOf = (liquidacion: any): Totals => ({
    totalIngresos: asNumber(liquidacion.totalIngresos),
    totalDescuentos: asNumber(liquidacion.totalDescuentos),
    netoACobrar: asNumber(liquidacion.netoACobrar),
    montoPropietario: asNumber(liquidacion.montoPropietario),
    montoHonorarios: asNumber(liquidacion.montoHonorarios),
    montoAlquilerBase: asNumber(liquidacion.montoAlquilerBase)
});

export const readLiquidationVoucherSnapshot = (value: Prisma.JsonValue | null | undefined): LiquidationVoucherSnapshot | null => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const snapshot = value as unknown as LiquidationVoucherSnapshot;
    return snapshot.schemaVersion === 1 && snapshot.liquidacion && snapshot.contrato ? snapshot : null;
};

export const getVoucherSummary = (
    voucher: { id: number; version: number; fechaEmision: Date; creadoPor: { id: number; nombreCompleto: string }; fotografia: Prisma.JsonValue },
    snapshot = readLiquidationVoucherSnapshot(voucher.fotografia)
) => {
    const source = snapshot ? {
        ...voucherSnapshotToPdfData(snapshot),
        moneda: snapshot.liquidacion.moneda === 'USD' ? 'USD' as const : 'ARS' as const
    } : null;
    const corrected = source ? getLiquidationCurrencySummaries(source) : [];
    const original = source && snapshot ? getLiquidationCurrencySummaries({ ...source, ...snapshot.totalesOriginales }) : [];
    return {
        id: voucher.id,
        version: voucher.version,
        evento: snapshot?.evento || 'CONFIRMACION',
        fechaEmision: voucher.fechaEmision,
        creadoPor: voucher.creadoPor,
        moneda: snapshot?.liquidacion.moneda || 'ARS',
        importeOriginal: snapshot?.totalesOriginales.netoACobrar || 0,
        importeCorregido: snapshot?.liquidacion.totales.netoACobrar || 0,
        importePropietarioOriginal: snapshot?.totalesOriginales.montoPropietario || 0,
        importePropietarioCorregido: snapshot?.liquidacion.totales.montoPropietario || 0,
        resumenAnticipo: source && Number(source.montoAlquilerAnticipado) > 0 ? corrected : undefined,
        importesPorMoneda: corrected.map(summary => {
            const previous = original.find(item => item.moneda === summary.moneda)!;
            return {
                moneda: summary.moneda,
                importeOriginal: previous.netoACobrar,
                importeCorregido: summary.netoACobrar,
                importePropietarioOriginal: previous.montoPropietario,
                importePropietarioCorregido: summary.montoPropietario
            };
        }),
        ajustes: snapshot?.ajustes.map(ajuste => ({
            id: ajuste.id,
            tipo: ajuste.tipo,
            concepto: ajuste.concepto,
            motivo: ajuste.motivo,
            montoInquilino: ajuste.montoInquilino ?? Math.abs(ajuste.impactoInquilino),
            montoPropietario: ajuste.montoPropietario ?? Math.abs(ajuste.impactoPropietario),
            impactoInquilino: ajuste.impactoInquilino,
            impactoPropietario: ajuste.impactoPropietario,
            creadoPor: ajuste.creadoPor,
            fechaCreacion: ajuste.fechaCreacion
        })) || []
    };
};

// Se ejecuta dentro de la misma transacción que confirma o corrige la
// liquidación. De esta manera una versión nunca puede apuntar a datos a medio
// actualizar ni quedar sin el ajuste que la originó.
export const createLiquidationVoucherSnapshot = async ({
    tx,
    liquidacionId,
    inmobiliariaId,
    usuarioId,
    evento = 'CONFIRMACION'
}: {
    tx: Prisma.TransactionClient;
    liquidacionId: number;
    inmobiliariaId: number;
    usuarioId: number;
    evento?: LiquidationVoucherSnapshot['evento'];
}) => {
    const liquidacion = await tx.liquidacion.findFirst({
        where: { id: liquidacionId, inmobiliariaId },
        include: {
            anticipoAlquiler: true,
            cobrosPropietario: { where: { anuladoEn: null }, include: { movimientoCaja: true }, orderBy: { id: 'asc' } },
            movimientos: true,
            propietarioPago: true,
            contrato: {
                include: {
                    propiedad: true,
                    cuentaCobroAcordada: { select: { banco: true, nombre: true } },
                    inquilinos: { include: { persona: true }, orderBy: { id: 'asc' } },
                    propietarios: { include: { persona: true }, orderBy: { id: 'asc' } }
                }
            },
            pagos: { where: { anuladoEn: null }, include: { movimientoCaja: { include: { cuentaBancaria: true } }, imputacionesCuotas: { include: { cuota: { include: { plan: true } } } } }, orderBy: { id: 'asc' } },
            pagosPropietario: { where: { anuladoEn: null }, include: { movimientoCaja: { include: { cuentaBancaria: true } } }, orderBy: { id: 'asc' } },
            aplicacionesCredito: {
                include: { creditoInquilino: { include: { ajusteLiquidacion: { select: { concepto: true } } } } },
                orderBy: { id: 'asc' }
            },
            ajustes: {
                include: { creadoPor: { select: { id: true, nombreCompleto: true } }, creditoInquilino: true },
                orderBy: [{ fechaCreacion: 'asc' }, { id: 'asc' }]
            }
        }
    });
    if (!liquidacion) throw new Error('No se encontró la liquidación para emitir el comprobante');

    const [anterior, liquidacionesAnteriores] = await Promise.all([
        tx.comprobanteLiquidacion.findFirst({
            where: { liquidacionId },
            orderBy: { version: 'desc' }
        }),
        tx.liquidacion.findMany({
            where: {
                contratoId: liquidacion.contratoId,
                inmobiliariaId,
                id: { not: liquidacionId },
                estado: 'CONFIRMADA',
                periodo: { lt: liquidacion.periodo }
            },
            include: { pagos: { where: { anuladoEn: null } }, aplicacionesCredito: true, creditosInquilinoOrigen: issuedCreditAmounts },
            orderBy: { periodo: 'asc' }
        })
    ]);

    const snapshotAnterior = readLiquidationVoucherSnapshot(anterior?.fotografia);
    const totalesActuales = totalsOf(liquidacion);
    const deudaAnterior = liquidacionesAnteriores.map(item => {
        const settlement = getTenantSettlement(item);
        return {
            id: item.id,
            periodo: asDate(item.periodo)!,
            neto: asNumber(item.netoACobrar),
            pagado: asNumber(settlement.pagos),
            creditosAplicados: asNumber(settlement.creditosAplicados),
            deuda: asNumber(settlement.saldo),
            moneda: item.moneda,
            estado: item.estado
        };
    }).filter(item => item.deuda > 0);

    const version = (anterior?.version || 0) + 1;
    const snapshot: LiquidationVoucherSnapshot = {
        schemaVersion: 1,
        cuentaAlquiler: await getRentAccount(tx, inmobiliariaId, liquidacionId),
        version,
        emitidoEn: new Date().toISOString(),
        evento,
        totalesOriginales: snapshotAnterior?.totalesOriginales || totalesActuales,
        anticipoAlquiler: liquidacion.anticipoAlquiler ? { id: liquidacion.anticipoAlquiler.id, fechaPago: asDate(liquidacion.anticipoAlquiler.fechaPago)!, periodoDesde: asDate(liquidacion.anticipoAlquiler.periodoDesde)!, periodoHasta: asDate(liquidacion.anticipoAlquiler.periodoHasta)!, propietarioNombre: liquidacion.anticipoAlquiler.propietarioNombre, observaciones: liquidacion.anticipoAlquiler.observaciones } : null,
        cobrosPropietario: (liquidacion.cobrosPropietario || []).map(row => ({ id: row.id, monto: asNumber(row.monto), moneda: row.moneda, fechaPago: asDate(row.fechaPago)!, metodoPago: row.movimientoCaja.metodoPago, comprobante: row.movimientoCaja.comprobante, observaciones: row.movimientoCaja.observaciones })),
        liquidacion: {
            montoAlquilerAnticipado: asNumber(liquidacion.montoAlquilerAnticipado),
            cobradoPropietarioARS: asNumber(liquidacion.cobradoPropietarioARS),
            cobradoPropietarioUSD: asNumber(liquidacion.cobradoPropietarioUSD),
            id: liquidacion.id,
            estado: liquidacion.estado,
            periodo: asDate(liquidacion.periodo)!,
            fechaCreacion: asDate(liquidacion.fechaCreacion)!,
            fechaConfirmacion: asDate(liquidacion.fechaConfirmacion),
            fechaVencimiento: asDate(liquidacion.fechaVencimiento),
            moneda: liquidacion.moneda,
            totales: totalesActuales,
            pagaHonorarios: liquidacion.pagaHonorarios,
            porcentajeHonorarios: liquidacion.porcentajeHonorarios === null ? null : asNumber(liquidacion.porcentajeHonorarios),
            propiedadDireccion: liquidacion.propiedadDireccion,
            inquilinoNombre: liquidacion.inquilinoNombre,
            propietarioNombre: liquidacion.propietarioNombre,
            notaLiquidacion: liquidacion.notaLiquidacion,
            destinatarioNotaLiquidacion: liquidacion.destinatarioNotaLiquidacion
        },
        contrato: {
            id: liquidacion.contrato.id,
            fechaInicio: asDate(liquidacion.contrato.fechaInicio)!,
            fechaFin: asDate(liquidacion.contrato.fechaFin)!,
            fechaProximaActualizacion: asDate(liquidacion.contrato.fechaProximaActualizacion),
            requiereActualizacion: liquidacion.contrato.requiereActualizacion,
            tipoAjuste: liquidacion.contrato.tipoAjuste,
            porcentajeActualizacion: liquidacion.contrato.porcentajeActualizacion === null ? null : asNumber(liquidacion.contrato.porcentajeActualizacion),
            pagaHonorarios: liquidacion.contrato.pagaHonorarios,
            modalidadCobroInquilino: liquidacion.contrato.modalidadCobroInquilino,
            modalidadPagoPropietario: liquidacion.contrato.modalidadPagoPropietario,
            cuentaCobroAcordada: liquidacion.contrato.cuentaCobroAcordada,
            propiedad: {
                id: liquidacion.contrato.propiedad.id,
                direccion: liquidacion.contrato.propiedad.direccion,
                piso: liquidacion.contrato.propiedad.piso || null,
                departamento: liquidacion.contrato.propiedad.departamento || null,
                tipo: liquidacion.contrato.propiedad.tipo,
                partidaInmobiliaria: liquidacion.contrato.propiedad.partidaInmobiliaria || null,
                matricula: liquidacion.contrato.propiedad.matricula || null
            },
            inquilinos: liquidacion.contrato.inquilinos.map(item => ({ id: item.personaId, esPrincipal: item.esPrincipal, persona: selectPersona(item.persona) })),
            propietarios: liquidacion.contrato.propietarios.map(item => ({ id: item.personaId, esPrincipal: item.esPrincipal, persona: selectPersona(item.persona) }))
        },
        movimientos: liquidacion.movimientos.map(item => ({
            id: item.id, tipo: item.tipo, concepto: item.concepto, monto: asNumber(item.monto), moneda: item.moneda,
            esParaInmobiliaria: item.esParaInmobiliaria, observaciones: item.observaciones || null
        })),
        pagos: liquidacion.pagos.map(item => ({
            id: item.id, monto: asNumber(item.monto), moneda: item.moneda, fechaPago: asDate(item.fechaPago)!, metodoPago: item.metodoPago,
            comprobante: item.comprobante || null, observaciones: item.observaciones || null,
            cuenta: item.movimientoCaja?.tarjetaDescripcion || (item.movimientoCaja?.cuentaBancaria ? `${item.movimientoCaja.cuentaBancaria.banco} · ${item.movimientoCaja.cuentaBancaria.nombre}` : item.movimientoCaja?.cuenta || null),
            imputacionesCuotas: item.imputacionesCuotas.map(allocation => ({ cuotaId: allocation.cuotaId, monto: asNumber(allocation.monto), concepto: allocation.cuota.plan.concepto, numeroCuota: allocation.cuota.numeroCuota }))
        })),
        pagosPropietario: liquidacion.pagosPropietario.map(item => ({
            id: item.id, monto: asNumber(item.monto), moneda: item.moneda, fechaPago: asDate(item.fechaPago)!, metodoPago: item.metodoPago,
            comprobante: item.comprobante || null, observaciones: item.observaciones || null,
            cuenta: item.movimientoCaja?.tarjetaDescripcion || (item.movimientoCaja?.cuentaBancaria ? `${item.movimientoCaja.cuentaBancaria.banco} · ${item.movimientoCaja.cuentaBancaria.nombre}` : item.cuenta)
        })),
        aplicacionesCredito: liquidacion.aplicacionesCredito.map(item => ({
            id: item.id, monto: asNumber(item.monto), fechaAplicacion: asDate(item.fechaAplicacion)!, creditoInquilinoId: item.creditoInquilinoId,
            concepto: item.creditoInquilino.ajusteLiquidacion.concepto
        })),
        deudaAnterior: {
            totalDeuda: deudaAnterior.reduce((total, item) => total + item.deuda, 0),
            moneda: deudaAnterior[0]?.moneda || liquidacion.moneda,
            detalle: deudaAnterior
        },
        ajustes: liquidacion.ajustes.map(item => ({
            id: item.id,
            tipo: item.tipo,
            concepto: item.concepto,
            motivo: item.motivo,
            monto: asNumber(item.monto),
            montoInquilino: asNumber(item.montoInquilino),
            montoPropietario: asNumber(item.montoPropietario),
            impactoInquilino: asNumber(item.impactoInquilino),
            impactoPropietario: asNumber(item.impactoPropietario),
            fechaCreacion: asDate(item.fechaCreacion)!,
            creadoPor: item.creadoPor,
            creditoInquilino: item.creditoInquilino ? {
                id: item.creditoInquilino.id,
                montoOriginal: asNumber(item.creditoInquilino.montoOriginal),
                saldoPendiente: asNumber(item.creditoInquilino.saldoPendiente),
                estado: item.creditoInquilino.estado,
                destino: item.creditoInquilino.destino
            } : null
        }))
    };

    return tx.comprobanteLiquidacion.create({
        data: { liquidacionId, version, fotografia: snapshot as unknown as Prisma.InputJsonValue, creadoPorId: usuarioId }
    });
};

// Las primeras fotografías omitían la moneda de los renglones. Se recupera
// únicamente ese dato del registro original, incluso si el pago fue anulado
// después de emitir la versión. No se alteran la fotografía ni sus importes,
// fechas o conceptos; una moneda ya guardada siempre tiene prioridad.
export const restoreVoucherSnapshotCurrencies = async (
    snapshot: LiquidationVoucherSnapshot,
    db: Prisma.TransactionClient
): Promise<LiquidationVoucherSnapshot> => {
    const whereMissing = (rows: Array<{ id: number; moneda?: string }>) => ({
        liquidacionId: snapshot.liquidacion.id,
        id: { in: rows.filter(row => !row.moneda).map(row => row.id) }
    });
    const movementsWhere = whereMissing(snapshot.movimientos);
    const paymentsWhere = whereMissing(snapshot.pagos);
    const ownerPaymentsWhere = whereMissing(snapshot.pagosPropietario || []);
    const select = { id: true, moneda: true } as const;
    const [movements, payments, ownerPayments] = await Promise.all([
        movementsWhere.id.in.length ? db.movimiento.findMany({ where: movementsWhere, select }) : [],
        paymentsWhere.id.in.length ? db.pago.findMany({ where: paymentsWhere, select }) : [],
        ownerPaymentsWhere.id.in.length ? db.pagoPropietario.findMany({ where: ownerPaymentsWhere, select }) : []
    ]);
    const restore = <T extends { id: number; moneda?: string }>(rows: T[], originals: Array<{ id: number; moneda: string }>) => {
        const currencies = new Map(originals.map(row => [row.id, row.moneda]));
        return rows.map(row => ({ ...row, moneda: row.moneda || currencies.get(row.id) || snapshot.liquidacion.moneda }));
    };
    return {
        ...snapshot,
        movimientos: restore(snapshot.movimientos, movements),
        pagos: restore(snapshot.pagos, payments),
        pagosPropietario: restore(snapshot.pagosPropietario || [], ownerPayments)
    };
};

// Adaptador para reutilizar los dos generadores PDF con los datos históricos.
export const voucherSnapshotToPdfData = (snapshot: LiquidationVoucherSnapshot) => ({
    montoAlquilerAnticipado: snapshot.liquidacion.montoAlquilerAnticipado || 0,
    cobradoPropietarioARS: snapshot.liquidacion.cobradoPropietarioARS || 0,
    cobradoPropietarioUSD: snapshot.liquidacion.cobradoPropietarioUSD || 0,
    anticipoAlquiler: snapshot.anticipoAlquiler || null,
    cobrosPropietario: snapshot.cobrosPropietario || [],
    id: snapshot.liquidacion.id,
    estado: snapshot.liquidacion.estado,
    periodo: snapshot.liquidacion.periodo,
    fechaCreacion: snapshot.liquidacion.fechaCreacion,
    fechaConfirmacion: snapshot.liquidacion.fechaConfirmacion,
    fechaVencimiento: snapshot.liquidacion.fechaVencimiento,
    moneda: snapshot.liquidacion.moneda,
    totalIngresos: snapshot.liquidacion.totales.totalIngresos,
    totalDescuentos: snapshot.liquidacion.totales.totalDescuentos,
    netoACobrar: snapshot.liquidacion.totales.netoACobrar,
    montoPropietario: snapshot.liquidacion.totales.montoPropietario,
    montoHonorarios: snapshot.liquidacion.totales.montoHonorarios,
    montoAlquilerBase: snapshot.liquidacion.totales.montoAlquilerBase,
    pagaHonorarios: snapshot.liquidacion.pagaHonorarios,
    porcentajeHonorarios: snapshot.liquidacion.porcentajeHonorarios,
    propiedadDireccion: snapshot.liquidacion.propiedadDireccion,
    inquilinoNombre: snapshot.liquidacion.inquilinoNombre,
    propietarioNombre: snapshot.liquidacion.propietarioNombre,
    notaLiquidacion: snapshot.liquidacion.notaLiquidacion || null,
    destinatarioNotaLiquidacion: snapshot.liquidacion.destinatarioNotaLiquidacion || 'AMBOS',
    movimientos: snapshot.movimientos,
    pagos: snapshot.pagos,
    creditosInquilinoOrigen: (snapshot.ajustes || []).flatMap(item => item.creditoInquilino?.montoOriginal != null
        ? [{ montoOriginal: item.creditoInquilino.montoOriginal, moneda: snapshot.liquidacion.moneda }] : []),
    pagosPropietario: snapshot.pagosPropietario || [],
    aplicacionesCredito: snapshot.aplicacionesCredito.map(item => ({
        ...item,
        creditoInquilino: { ajusteLiquidacion: { concepto: item.concepto } }
    })),
    ajustes: snapshot.ajustes,
    contrato: {
        ...snapshot.contrato,
        propiedad: snapshot.contrato.propiedad,
        inquilinos: snapshot.contrato.inquilinos,
        propietarios: snapshot.contrato.propietarios
    }
});
