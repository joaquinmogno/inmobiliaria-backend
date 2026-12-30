import { issuedCreditAmounts } from './tenant-credit.service';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { AppError } from '../errors/app-error';
import { getLiquidationCurrencySummaries } from './liquidation-currency.service';
import { argentinaDateOnly } from '../utils/argentina-date';

export const rentAccountRelations = {
    movimientos: true,
    pagos: { include: { imputacionesCuotas: true }, orderBy: [{ fechaPago: 'asc' }, { id: 'asc' }] },
    creditosInquilinoOrigen: issuedCreditAmounts,
    aplicacionesCredito: { include: { creditoInquilino: true } },
    ajustes: true,
    anticipoAlquiler: true
} satisfies Prisma.LiquidacionInclude;
type Row = Prisma.LiquidacionGetPayload<{ include: typeof rentAccountRelations }>;
export type RentPart = { tipo: 'PAGO' | 'CREDITO' | 'AJUSTE' | 'DESCUENTO'; id: number; fecha: string; descripcion: string; monto: number; maximoAlquiler: number; alquiler: number | null; anulado: boolean };
const amount = (value: Decimal.Value | null | undefined) => new Decimal(value?.toString() || 0);
const date = (value: Date) => value.toISOString().slice(0, 10);

/** Cada importe se atribuye al alquiler sólo si fue registrado o si no hay otro concepto posible. */
export function summarizeRentPeriod(row: Row) {
    const movements = row.movimientos.filter(m => m.moneda === row.moneda);
    const onlyRent = !movements.some(m => m.tipo === 'INGRESO' && m.concepto !== 'Alquiler Mensual')
        && !(row.pagaHonorarios === 'INQUILINO' && amount(row.montoHonorarios).greaterThan(0));
    const parts: RentPart[] = [];
    const add = (tipo: RentPart['tipo'], id: number, fecha: Date, descripcion: string, total: Decimal.Value, allocated: Decimal.Value | null, anulado = false, maximum: Decimal.Value = total) => {
        const limit = amount(maximum).abs();
        const rental = allocated != null ? amount(allocated) : onlyRent && tipo !== 'AJUSTE' ? limit : null;
        parts.push({ tipo, id, fecha: tipo === 'PAGO' ? date(fecha) : argentinaDateOnly(fecha), descripcion, monto: amount(total).abs().toNumber(), maximoAlquiler: limit.toNumber(), alquiler: rental?.toNumber() ?? null, anulado });
    };
    row.pagos.filter(p => p.moneda === row.moneda).forEach(p => {
        const available = Decimal.max(0, amount(p.monto).minus(p.imputacionesCuotas.reduce((s, c) => s.plus(c.monto), amount(0))));
        add('PAGO', p.id, p.fechaPago, 'Cobro del inquilino', p.monto, p.montoAlquiler, Boolean(p.anuladoEn), available);
    });
    row.aplicacionesCredito.filter(c => c.creditoInquilino.moneda === row.moneda).forEach(c => add('CREDITO', c.id, c.fechaAplicacion, 'Crédito aplicado', c.monto, c.montoAlquiler));
    row.ajustes.filter(a => amount(a.impactoInquilino).abs().greaterThan(0)).forEach(a => add('AJUSTE', a.id, a.fechaCreacion, `${a.tipo === 'CREDITO' ? 'Reducción' : 'Incremento'}: ${a.concepto}`, a.impactoInquilino, a.montoAlquiler));
    movements.filter(m => m.tipo === 'DESCUENTO' && !m.esParaInmobiliaria).forEach(m => add('DESCUENTO', m.id, m.fechaCreacion, m.concepto, m.monto, m.montoAlquiler));
    const active = parts.filter(p => !p.anulado);
    const sum = (tipo: RentPart['tipo']) => active.filter(p => p.tipo === tipo).reduce((s, p) => s.plus(p.alquiler || 0), amount(0));
    const adjustment = row.ajustes.reduce((s, a) => {
        const value = active.find(p => p.tipo === 'AJUSTE' && p.id === a.id)?.alquiler || 0;
        return s.plus(amount(a.impactoInquilino).isNegative() ? -value : value);
    }, amount(0));
    const charge = Decimal.max(0, amount(row.montoAlquilerBase).plus(adjustment).minus(sum('DESCUENTO')));
    const prepaid = Decimal.min(charge, amount(row.montoAlquilerAnticipado));
    const summary = getLiquidationCurrencySummaries(row).find(s => s.moneda === row.moneda);
    // The payment receipt remains intact, but cash withdrawn by earlier notes
    // cannot settle a later debit on the same rent account.
    const cash = Decimal.min(sum('PAGO'), amount(summary?.cobradoInquilino));
    const credit = sum('CREDITO');
    const balance = Decimal.max(0, charge.minus(prepaid).minus(cash).minus(credit));
    const totalBalance = summary?.saldoInquilino || 0;
    const grossRent = row.ajustes.reduce((s, a) => amount(a.impactoInquilino).greaterThan(0) ? s.plus(active.find(p => p.tipo === 'AJUSTE' && p.id === a.id)?.alquiler || 0) : s, amount(row.montoAlquilerBase));
    const pendingReview = active.some(p => p.alquiler == null || p.alquiler > p.maximoAlquiler)
        || cash.plus(credit).plus(prepaid).greaterThan(grossRent)
        || balance.greaterThan(amount(totalBalance).plus('0.01'));
    const events = active.filter(p => (p.alquiler || 0) > 0).map(p => ({ fecha: p.fecha, delta: p.tipo === 'AJUSTE' && amount(row.ajustes.find(a => a.id === p.id)?.impactoInquilino).greaterThan(0) ? amount(p.alquiler) : amount(p.alquiler).negated() }));
    if (prepaid.greaterThan(0) && row.anticipoAlquiler) events.push({ fecha: date(row.anticipoAlquiler.fechaPago), delta: prepaid.negated() });
    let running = amount(row.montoAlquilerBase);
    let cancelledOn: string | null = null;
    for (const event of events.sort((a, b) => a.fecha.localeCompare(b.fecha) || b.delta.comparedTo(a.delta))) {
        const previous = running;
        running = running.plus(event.delta);
        if (running.greaterThan(0)) cancelledOn = null;
        else if (previous.greaterThan(0)) cancelledOn = event.fecha;
    }
    return {
        id: row.id, version: row.version, periodo: date(row.periodo), moneda: row.moneda, estado: row.estado,
        vencimiento: row.fechaVencimiento ? date(row.fechaVencimiento) : null,
        alquiler: charge.toNumber(), anticipo: prepaid.toNumber(), cobrado: pendingReview ? null : cash.toNumber(),
        credito: credit.toNumber(), saldo: pendingReview ? null : balance.toNumber(), revisar: pendingReview,
        canceladoEn: !pendingReview && balance.isZero() ? cancelledOn : null,
        partidas: parts
    };
}

export async function getRentAccount(db: Prisma.TransactionClient, inmobiliariaId: number, liquidacionId: number) {
    const context = await db.liquidacion.findFirst({ where: { id: liquidacionId, inmobiliariaId } });
    if (!context) throw new AppError('Liquidación no encontrada', { statusCode: 404, code: 'LIQUIDATION_NOT_FOUND' });
    const rows = await db.liquidacion.findMany({
        where: { contratoId: context.contratoId, inmobiliariaId, periodo: { lte: context.periodo }, estado: 'CONFIRMADA' },
        include: rentAccountRelations, orderBy: [{ periodo: 'asc' }, { id: 'asc' }]
    });
    const periods = rows.map(summarizeRentPeriod);
    const review = periods.some(p => p.revisar);
    const total = (items: typeof periods) => review ? null : items.reduce((s, p) => s.plus(p.saldo || 0), amount(0)).toNumber();
    const fingerprint = createHash('sha256').update(JSON.stringify({ context: [context.id, context.version, context.estado], periods })).digest('hex');
    return {
        contratoId: context.contratoId, liquidacionId: context.id, periodo: date(context.periodo), moneda: context.moneda, estado: context.estado,
        huella: fingerprint, revisar: review, deudaAnterior: total(periods.filter(p => p.id !== context.id)),
        saldoMes: review ? null : periods.find(p => p.id === context.id)?.saldo || 0,
        totalPendiente: total(periods), borrador: context.estado === 'BORRADOR', periodos: periods
    };
}
