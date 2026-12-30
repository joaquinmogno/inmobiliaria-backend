import { Decimal } from '@prisma/client/runtime/library';
import { EstadoCobroInquilino, EstadoPagoPropietario } from '@prisma/client';

type Amount = { monto: Decimal | number | string; moneda?: string | null; anuladoEn?: Date | null };

export const sumAmounts = (rows: Amount[] = [], moneda?: string) =>
    rows
        .filter(row => !row.anuladoEn && (!moneda || !row.moneda || row.moneda === moneda))
        .reduce((total, row) => total.plus(row.monto), new Decimal(0));

export type IssuedCredit = { montoOriginal: Decimal | number | string; moneda: string };
export const issuedCreditAmounts = { select: { montoOriginal: true, moneda: true } } as const;

// A refund, a balance carried forward and a credit already applied elsewhere
// all withdraw the original amount from this liquidation's available cash.
export const issuedCreditTotal = (credits: IssuedCredit[] = [], moneda?: string) =>
    credits.filter(credit => !moneda || credit.moneda === moneda)
        .reduce((total, credit) => total.plus(credit.montoOriginal), new Decimal(0));

export const availableTenantCash = (payments: Amount[] = [], credits: IssuedCredit[] = [], moneda?: string) =>
    Decimal.max(0, sumAmounts(payments, moneda).minus(issuedCreditTotal(credits, moneda)));

export const getTenantSettlement = (liquidacion: {
    netoACobrar: Decimal | number | string;
    montoAlquilerAnticipado?: Decimal | number | string;
    moneda?: string;
    pagos?: Amount[];
    creditosInquilinoOrigen?: IssuedCredit[];
    aplicacionesCredito?: Amount[];
}) => {
    const pagos = availableTenantCash(liquidacion.pagos, liquidacion.creditosInquilinoOrigen, liquidacion.moneda);
    const creditosAplicados = sumAmounts(liquidacion.aplicacionesCredito);
    const totalAplicado = pagos.plus(creditosAplicados).plus(liquidacion.montoAlquilerAnticipado || 0);
    const saldo = Decimal.max(new Decimal(0), new Decimal(liquidacion.netoACobrar).minus(totalAplicado));

    return { pagos, creditosAplicados, totalAplicado, saldo };
};

export const getTenantCollectionState = (liquidacion: {
    netoACobrar: Decimal | number | string;
    montoAlquilerAnticipado?: Decimal | number | string;
    pagos?: Amount[];
    creditosInquilinoOrigen?: IssuedCredit[];
    aplicacionesCredito?: Amount[];
}): EstadoCobroInquilino => {
    const totalDocumentado = new Decimal(liquidacion.netoACobrar);
    // No se informa como "cobrado": una corrección pudo dejar la obligación
    // en cero sin que haya existido un cobro de caja.
    if (totalDocumentado.lessThanOrEqualTo(0)) return EstadoCobroInquilino.NO_APLICA;
    const { totalAplicado } = getTenantSettlement(liquidacion);
    if (totalAplicado.lessThanOrEqualTo(0)) return EstadoCobroInquilino.PENDIENTE;
    return totalAplicado.lessThan(totalDocumentado)
        ? EstadoCobroInquilino.PARCIAL
        : EstadoCobroInquilino.COBRADO;
};

export const getOwnerPaymentSettlement = (liquidacion: {
    montoPropietario: Decimal | number | string;
    montoAlquilerAnticipado?: Decimal | number | string;
    montoHonorarios?: Decimal | number | string;
    moneda?: string;
    cobradoPropietarioARS?: Decimal | number | string;
    cobradoPropietarioUSD?: Decimal | number | string;
    pagosPropietario?: Amount[];
}) => {
    const pagado = sumAmounts(liquidacion.pagosPropietario, liquidacion.moneda);
    const anticipo = new Decimal(liquidacion.montoAlquilerAnticipado || 0);
    const honorarios = anticipo.greaterThan(0) ? new Decimal(liquidacion.montoHonorarios || 0) : new Decimal(0);
    const disponible = new Decimal(liquidacion.montoPropietario).plus(honorarios).minus(anticipo);
    const saldo = Decimal.max(0, disponible.minus(pagado));
    const cobrado = new Decimal((liquidacion.moneda === 'USD' ? liquidacion.cobradoPropietarioUSD : liquidacion.cobradoPropietarioARS) || 0);
    const saldoACobrar = anticipo.greaterThan(0) ? Decimal.max(0, honorarios.plus(Decimal.max(0, disponible.negated())).minus(cobrado)) : new Decimal(0);
    return { pagado, saldo, saldoACobrar, cobrado };
};

export const getOwnerPaymentState = (liquidacion: {
    montoPropietario: Decimal | number | string;
    montoAlquilerAnticipado?: Decimal | number | string;
    montoHonorarios?: Decimal | number | string;
    moneda?: string;
    cobradoPropietarioARS?: Decimal | number | string;
    cobradoPropietarioUSD?: Decimal | number | string;
    pagosPropietario?: Amount[];
}): EstadoPagoPropietario => {
    const totalDocumentado = new Decimal(liquidacion.montoPropietario);
    if (totalDocumentado.lessThanOrEqualTo(0) && !Number(liquidacion.montoAlquilerAnticipado)) return EstadoPagoPropietario.NO_APLICA;
    const { pagado, saldo, saldoACobrar, cobrado } = getOwnerPaymentSettlement(liquidacion);
    if (saldo.isZero() && saldoACobrar.isZero()) return EstadoPagoPropietario.PAGADO;
    if (pagado.plus(cobrado).lessThanOrEqualTo(0)) return EstadoPagoPropietario.PENDIENTE;
    return saldo.greaterThan(0) || saldoACobrar.greaterThan(0) ? EstadoPagoPropietario.PARCIAL : EstadoPagoPropietario.PAGADO;
};

/**
 * El resumen persistido de una liquidación se reconstruye siempre desde las
 * entregas vigentes de la base. No se debe derivar de una lista precargada al
 * anular un pago: esa lista todavía puede contener el registro que acaba de
 * cambiar de estado dentro de la misma transacción.
 */
export async function getActiveOwnerPaymentSettlement(
    db: { pagoPropietario: { findMany: (args: any) => Promise<Array<Amount & { id: number }>> } },
    input: { inmobiliariaId: number; liquidacionId: number; montoPropietario: Decimal | number | string }
) {
    const pagosPropietario = await db.pagoPropietario.findMany({
        where: {
            inmobiliariaId: input.inmobiliariaId,
            liquidacionId: input.liquidacionId,
            anuladoEn: null
        },
        select: { id: true, monto: true },
        orderBy: { id: 'asc' }
    });
    const settlement = getOwnerPaymentSettlement({
        montoPropietario: input.montoPropietario,
        pagosPropietario
    });
    return {
        pagosPropietario,
        ...settlement,
        estado: getOwnerPaymentState({ montoPropietario: input.montoPropietario, pagosPropietario })
    };
}

/**
 * Capital de la inmobiliaria todavía inmovilizado en una liquidación. Los
 * créditos aplicados reducen la deuda documental, pero no son efectivo: por
 * eso sólo los cobros de caja del inquilino compensan un adelanto.
 */
export const getAgencyAdvanceExposure = (liquidacion: {
    moneda?: string;
    pagos?: Amount[];
    creditosInquilinoOrigen?: IssuedCredit[];
    pagosPropietario?: Amount[];
}) => {
    const cobradoInquilino = availableTenantCash(liquidacion.pagos, liquidacion.creditosInquilinoOrigen, liquidacion.moneda);
    const entregadoPropietario = sumAmounts(liquidacion.pagosPropietario, liquidacion.moneda);
    return Decimal.max(new Decimal(0), entregadoPropietario.minus(cobradoInquilino));
};
