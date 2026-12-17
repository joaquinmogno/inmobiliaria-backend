import { CuentaCaja, Prisma, TipoMovimiento } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../errors/app-error';
import { addCalendarDays, argentinaYearMonth, parseDateOnly } from '../utils/argentina-date';
import type { ReportPeriod } from './financial-reporting.service';

const movementPeriodSchema = z.object({
    mes: z.string().regex(/^(0?[1-9]|1[0-2])$/).transform(Number),
    anio: z.string().regex(/^\d{4}$/).transform(Number).pipe(z.number().min(2000).max(2200)),
    dia: z.string().regex(/^(0?[1-9]|[12]\d|3[01])$/).transform(Number).optional()
});

// Listado y reportes usan la misma selección, incluido el par de una corrección.
export function cashMovementSelection(inmobiliariaId: number, query: Record<string, unknown>, defaultPeriod = false) {
    const { tipo, cuenta, cuentaBancariaId, search, estado, tarjetaId } = query;
    if (estado !== undefined && estado !== 'REVERSIONES') {
        throw new AppError('Estado de movimiento inválido.', { statusCode: 400, code: 'INVALID_CASH_MOVEMENT_STATUS_FILTER' });
    }
    if ((tipo !== undefined && !Object.values(TipoMovimiento).includes(tipo as TipoMovimiento))
        || (cuenta !== undefined && !Object.values(CuentaCaja).includes(cuenta as CuentaCaja))
        || (search !== undefined && (typeof search !== 'string' || search.length > 255))) {
        throw new AppError('Filtros de movimientos inválidos.', { statusCode: 400, code: 'INVALID_CASH_MOVEMENT_FILTERS' });
    }
    const isReversalsFilter = estado === 'REVERSIONES';
    const where: Prisma.MovimientoCajaWhereInput = { inmobiliariaId };
    const conditions: Prisma.MovimientoCajaWhereInput[] = [];
    if (tipo) where.tipo = tipo as TipoMovimiento;
    if (cuenta) where.cuenta = cuenta as CuentaCaja;
    for (const [key, value] of [['tarjetaId', tarjetaId], ['cuentaBancariaId', cuentaBancariaId]] as const) {
        if (value === undefined) continue;
        const id = Number(value);
        if (typeof value !== 'string' || !Number.isSafeInteger(id) || id <= 0) {
            throw new AppError(key === 'tarjetaId' ? 'Tarjeta inválida.' : 'Cuenta bancaria inválida.', { statusCode: 400, code: 'INVALID_BANK_ACCOUNT_FILTER' });
        }
        where[key] = id;
        if (key === 'cuentaBancariaId') where.cuenta = CuentaCaja.BANCO;
    }
    if (search) conditions.push({ OR: [
        { concepto: { contains: String(search), mode: 'insensitive' } },
        { observaciones: { contains: String(search), mode: 'insensitive' } },
        { tarjetaDescripcion: { contains: String(search), mode: 'insensitive' } }
    ] });
    if (isReversalsFilter) conditions.push({ OR: [
        { reversionDeId: { not: null } }, { reversion: { isNot: null } }, { anuladoEn: { not: null } }
    ] });

    let { mes, anio, dia } = query;
    if (defaultPeriod && mes === undefined && anio === undefined && dia === undefined) {
        [anio, mes] = argentinaYearMonth().split('-');
    }
    let period: ReportPeriod | undefined;
    if (mes !== undefined || anio !== undefined || dia !== undefined) {
        const parsed = movementPeriodSchema.safeParse({ mes, anio, dia });
        if (!parsed.success) throw new AppError('Seleccioná un mes, un año y un día válidos.', { statusCode: 400, code: 'INVALID_CASH_MOVEMENT_DATE_FILTER' });
        const { mes: m, anio: a, dia: d } = parsed.data;
        let start: Date;
        try { start = parseDateOnly(`${a}-${String(m).padStart(2, '0')}-${String(d ?? 1).padStart(2, '0')}`); }
        catch { throw new AppError('El día no existe en el mes seleccionado.', { statusCode: 400, code: 'INVALID_CASH_MOVEMENT_DATE_FILTER' }); }
        const nextMonth = m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
        const end = d ? addCalendarDays(start, 1) : parseDateOnly(nextMonth);
        period = { inicio: start, finExclusivo: end, etiqueta: start.toISOString().slice(0, d ? 10 : 7) };
        const periodCondition = { fecha: { gte: start, lt: end } };
        if (isReversalsFilter) conditions.push({ OR: [periodCondition, { reversion: { is: periodCondition } }, { reversionDe: { is: periodCondition } }] });
        else where.fecha = periodCondition.fecha;
    }
    if (conditions.length) where.AND = conditions;
    return { where, isReversalsFilter, period };
}

type CorrectionRow = { id: number; fecha: Date; reversionDeId: number | null; reversion: { id: number } | null };

export function cashCorrectionIds(rows: CorrectionRow[]) {
    return [...new Set(rows.flatMap(row => [row.id, ...(row.reversionDeId ? [row.reversionDeId] : []), ...(row.reversion ? [row.reversion.id] : [])]))];
}

export function groupCashCorrections<T extends CorrectionRow>(rows: T[]): T[][] {
    const groups = new Map<number, T[]>();
    for (const row of rows) {
        const id = row.reversionDeId || row.id;
        const group = groups.get(id) || [];
        group.push(row);
        groups.set(id, group);
    }
    return [...groups.values()].sort((left, right) =>
        Math.max(...right.map(row => row.fecha.getTime())) - Math.max(...left.map(row => row.fecha.getTime()))
        || Math.max(...right.map(row => row.id)) - Math.max(...left.map(row => row.id))
    ).map(group => group.sort((left, right) => Boolean(left.reversionDeId) !== Boolean(right.reversionDeId) ? left.reversionDeId ? -1 : 1 : right.id - left.id));
}
