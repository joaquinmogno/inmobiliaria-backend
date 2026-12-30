import { EstadoLiquidacion, Moneda, Prisma, TipoMovimiento } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { getLiquidationCurrencyDecimalSummaries, liquidationCurrencyRelations, type MultiCurrencyLiquidation } from './liquidation-currency.service';
import { parseDateOnly } from '../utils/argentina-date';

export const REPORT_CURRENCIES = ['ARS', 'USD'] as const satisfies readonly Moneda[];

export type ReportCurrency = typeof REPORT_CURRENCIES[number];

export type ReportPeriod = {
  inicio: Date;
  finExclusivo: Date;
  etiqueta: string;
};

export const getMonthlyReportPeriod = (year: number, month: number): ReportPeriod => {
  const etiqueta = `${year}-${String(month).padStart(2, '0')}`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    inicio: parseDateOnly(`${etiqueta}-01`),
    finExclusivo: parseDateOnly(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01`),
    etiqueta
  };
};

type CashMovementRow = {
  tipo: TipoMovimiento;
  monto: Prisma.Decimal | Decimal | number | string;
  moneda: Moneda;
  cuenta: 'CAJA' | 'BANCO' | 'TARJETA';
  cuentaBancariaId?: number | null;
  fecha: Date;
  pagoId?: number | null;
  esCobroInquilino?: boolean;
  esPagoPropietario: boolean;
  anuladoEn?: Date | null;
  reversionDe?: {
    pagoId: number | null;
    esPagoPropietario: boolean;
    anuladoEn?: Date | null;
  } | null;
};

type CashTotals = {
  gastosTarjeta: Decimal;
  ingresos: Decimal;
  egresos: Decimal;
  saldo: Decimal;
  cobrosInquilinos: Decimal;
  pagosPropietarios: Decimal;
  otrosIngresos: Decimal;
  otrosEgresos: Decimal;
  cuentas: Record<'CAJA' | 'BANCO', { ingresos: Decimal; egresos: Decimal; saldo: Decimal }>;
  cuentasBancarias: Record<string, { ingresos: Decimal; egresos: Decimal; saldo: Decimal }>;
};

const zeroTotals = (): CashTotals => ({
  gastosTarjeta: new Decimal(0),
  ingresos: new Decimal(0),
  egresos: new Decimal(0),
  saldo: new Decimal(0),
  cobrosInquilinos: new Decimal(0),
  pagosPropietarios: new Decimal(0),
  otrosIngresos: new Decimal(0),
  otrosEgresos: new Decimal(0),
  cuentas: {
    CAJA: { ingresos: new Decimal(0), egresos: new Decimal(0), saldo: new Decimal(0) },
    BANCO: { ingresos: new Decimal(0), egresos: new Decimal(0), saldo: new Decimal(0) }
  },
  cuentasBancarias: {}
});

const serializeCashTotals = (totals: CashTotals) => ({
  gastosTarjeta: totals.gastosTarjeta.toNumber(),
  ingresos: totals.ingresos.toNumber(),
  egresos: totals.egresos.toNumber(),
  saldo: totals.saldo.toNumber(),
  cobrosInquilinos: totals.cobrosInquilinos.toNumber(),
  pagosPropietarios: totals.pagosPropietarios.toNumber(),
  otrosIngresos: totals.otrosIngresos.toNumber(),
  otrosEgresos: totals.otrosEgresos.toNumber(),
  cuentas: {
    CAJA: Object.fromEntries(Object.entries(totals.cuentas.CAJA).map(([key, value]) => [key, value.toNumber()])),
    BANCO: Object.fromEntries(Object.entries(totals.cuentas.BANCO).map(([key, value]) => [key, value.toNumber()]))
  },
  cuentasBancarias: Object.fromEntries(Object.entries(totals.cuentasBancarias).map(([id, total]) => [id, Object.fromEntries(Object.entries(total).map(([key, value]) => [key, value.toNumber()]))]))
});

/**
 * Reglas únicas de caja:
 * - un asiento anulado y su reversión forman un único par económico. Si el
 *   original fue anulado (período abierto), se excluyen ambos; de otro modo
 *   la reversión es una corrección real en su fecha;
 * - DESCUENTO no es un flujo de caja.
 */
const isEconomicallyVoided = (movement: CashMovementRow) => Boolean(
  movement.anuladoEn || movement.reversionDe?.anuladoEn
);

const accumulateCashMovement = (totals: CashTotals, movement: CashMovementRow) => {
  if (movement.tipo === TipoMovimiento.DESCUENTO) return;

  const monto = new Decimal(movement.monto.toString());
  if (movement.cuenta === 'TARJETA') {
    totals.gastosTarjeta = totals.gastosTarjeta.plus(movement.tipo === TipoMovimiento.INGRESO ? monto.negated() : monto);
    return;
  }
  const cuenta = totals.cuentas[movement.cuenta];
  const cuentaBancaria = movement.cuenta === 'BANCO' && movement.cuentaBancariaId
    ? (totals.cuentasBancarias[String(movement.cuentaBancariaId)] ||= { ingresos: new Decimal(0), egresos: new Decimal(0), saldo: new Decimal(0) })
    : null;
  const ingreso = movement.tipo === TipoMovimiento.INGRESO;

  if (ingreso) {
    totals.ingresos = totals.ingresos.plus(monto);
    totals.saldo = totals.saldo.plus(monto);
    cuenta.ingresos = cuenta.ingresos.plus(monto);
    cuenta.saldo = cuenta.saldo.plus(monto);
    if (cuentaBancaria) { cuentaBancaria.ingresos = cuentaBancaria.ingresos.plus(monto); cuentaBancaria.saldo = cuentaBancaria.saldo.plus(monto); }
  } else {
    totals.egresos = totals.egresos.plus(monto);
    totals.saldo = totals.saldo.minus(monto);
    cuenta.egresos = cuenta.egresos.plus(monto);
    cuenta.saldo = cuenta.saldo.minus(monto);
    if (cuentaBancaria) { cuentaBancaria.egresos = cuentaBancaria.egresos.plus(monto); cuentaBancaria.saldo = cuentaBancaria.saldo.minus(monto); }
  }

  const isTenantPayment = movement.esCobroInquilino ?? Boolean(movement.pagoId || movement.reversionDe?.pagoId);
  const isOwnerPayment = movement.esPagoPropietario || Boolean(movement.reversionDe?.esPagoPropietario);
  if (isTenantPayment) totals.cobrosInquilinos = totals.cobrosInquilinos.plus(ingreso ? monto : monto.negated());
  else if (isOwnerPayment) totals.pagosPropietarios = totals.pagosPropietarios.plus(ingreso ? monto.negated() : monto);
  else if (ingreso) totals.otrosIngresos = totals.otrosIngresos.plus(monto);
  else totals.otrosEgresos = totals.otrosEgresos.plus(monto);
};

const emptyCurrencyMap = () => Object.fromEntries(REPORT_CURRENCIES.map(moneda => [moneda, zeroTotals()])) as Record<ReportCurrency, CashTotals>;

export const calculateCashLedger = (movements: CashMovementRow[], period: ReportPeriod) => {
  const acumulado = emptyCurrencyMap();
  const delPeriodo = emptyCurrencyMap();

  movements.forEach(movement => {
    // Este corte evita que movimientos futuros alteren un saldo usado para
    // cerrar un mes anterior. La anulación se resuelve aquí (y no sólo en la
    // consulta) porque también debe afectar a su asiento de reversión.
    if (movement.fecha >= period.finExclusivo) return;
    if (isEconomicallyVoided(movement)) return;
    accumulateCashMovement(acumulado[movement.moneda], movement);
    if (movement.fecha >= period.inicio) accumulateCashMovement(delPeriodo[movement.moneda], movement);
  });

  return {
    criterio: 'CAJA' as const,
    periodo: period.etiqueta,
    desde: period.inicio.toISOString().slice(0, 10),
    hasta: new Date(period.finExclusivo.getTime() - 86_400_000).toISOString().slice(0, 10),
    saldoAlCierre: Object.fromEntries(REPORT_CURRENCIES.map(moneda => [moneda, serializeCashTotals(acumulado[moneda])])),
    movimientosDelPeriodo: Object.fromEntries(REPORT_CURRENCIES.map(moneda => [moneda, serializeCashTotals(delPeriodo[moneda])]))
  };
};

export async function getCashLedgerReport(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  inmobiliariaId: number,
  period: ReportPeriod
) {
  // Split the opening balance and the selected month in a single snapshot.
  // MIN(fecha) represents its bucket. The existing decimal reducer still owns
  // account totals, card spending, payment signs and custody classifications.
  const movements = await db.$queryRaw<CashMovementRow[]>`
    SELECT m.tipo, m.moneda, m.cuenta, m."cuentaBancariaId",
           (m."pagoId" IS NOT NULL OR original."pagoId" IS NOT NULL) AS "esCobroInquilino",
           (m."esPagoPropietario" OR COALESCE(original."esPagoPropietario", false)) AS "esPagoPropietario",
           MIN(m.fecha) AS fecha, SUM(m.monto) AS monto
      FROM "MovimientoCaja" m
      LEFT JOIN "MovimientoCaja" original
        ON original.id = m."reversionDeId" AND original."inmobiliariaId" = m."inmobiliariaId"
     WHERE m."inmobiliariaId" = ${inmobiliariaId}
       AND m.fecha < ${period.finExclusivo.toISOString().slice(0, 10)}::date
       AND m."anuladoEn" IS NULL AND original."anuladoEn" IS NULL
       AND m.tipo <> 'DESCUENTO'
     GROUP BY 1, 2, 3, 4, 5, 6, (m.fecha >= ${period.inicio.toISOString().slice(0, 10)}::date)
  `;
  return calculateCashLedger(movements, period);
}

type AccruedLiquidationRow = MultiCurrencyLiquidation & { estado: EstadoLiquidacion };

type AccruedTotals = {
  facturado: Decimal;
  honorariosDevengados: Decimal;
  importePropietariosDevengado: Decimal;
  cobradoAplicado: Decimal;
  saldoPendienteInquilinos: Decimal;
  cobradoInquilinos: Decimal;
  creditoAplicadoInquilinos: Decimal;
  pagadoPropietarios: Decimal;
  saldoPendientePropietarios: Decimal;
  saldoACobrarPropietarios: Decimal;
  alquilerAnticipadoAplicado: Decimal;
};

export const calculateAccruedReport = (liquidations: AccruedLiquidationRow[], period: ReportPeriod) => {
  const totals = Object.fromEntries(REPORT_CURRENCIES.map(moneda => [moneda, {
    facturado: new Decimal(0),
    honorariosDevengados: new Decimal(0),
    importePropietariosDevengado: new Decimal(0),
    cobradoAplicado: new Decimal(0),
    saldoPendienteInquilinos: new Decimal(0),
    cobradoInquilinos: new Decimal(0),
    creditoAplicadoInquilinos: new Decimal(0),
    pagadoPropietarios: new Decimal(0),
    saldoPendientePropietarios: new Decimal(0),
    saldoACobrarPropietarios: new Decimal(0),
    alquilerAnticipadoAplicado: new Decimal(0)
  }])) as Record<ReportCurrency, AccruedTotals>;

  liquidations.forEach(liquidacion => {
    // El devengado representa documentos emitidos: ni borradores internos ni
    // liquidaciones anuladas pueden modificar facturación, deuda u honorarios.
    if (liquidacion.estado !== EstadoLiquidacion.CONFIRMADA) return;
    for (const summary of getLiquidationCurrencyDecimalSummaries(liquidacion)) {
      const total = totals[summary.moneda];
      total.facturado = total.facturado.plus(summary.netoACobrar);
      total.importePropietariosDevengado = total.importePropietariosDevengado.plus(summary.montoPropietario);
      total.honorariosDevengados = total.honorariosDevengados.plus(summary.netoACobrar.minus(summary.montoPropietario));
      total.cobradoAplicado = total.cobradoAplicado.plus(Decimal.min(summary.netoACobrar, summary.cobradoInquilino.plus(summary.creditoAplicadoInquilino).plus(summary.alquilerAnticipado)));
      total.saldoPendienteInquilinos = total.saldoPendienteInquilinos.plus(summary.saldoInquilino);
      total.cobradoInquilinos = total.cobradoInquilinos.plus(summary.cobradoInquilino);
      total.creditoAplicadoInquilinos = total.creditoAplicadoInquilinos.plus(summary.creditoAplicadoInquilino);
      total.pagadoPropietarios = total.pagadoPropietarios.plus(summary.pagadoPropietario);
      total.saldoACobrarPropietarios = total.saldoACobrarPropietarios.plus(summary.saldoACobrarPropietario);
      total.alquilerAnticipadoAplicado = total.alquilerAnticipadoAplicado.plus(summary.alquilerAnticipado);
      total.saldoPendientePropietarios = total.saldoPendientePropietarios.plus(summary.saldoPropietario);
    }
  });

  return {
    criterio: 'DEVENGADO' as const,
    periodo: period.etiqueta,
    desde: period.inicio.toISOString().slice(0, 10),
    hasta: new Date(period.finExclusivo.getTime() - 86_400_000).toISOString().slice(0, 10),
    porMoneda: Object.fromEntries(REPORT_CURRENCIES.map(moneda => [moneda, Object.fromEntries(
      Object.entries(totals[moneda]).map(([key, value]) => [key, value.toNumber()])
    )]))
  };
};

export async function getAccruedFinancialReport(
  db: Prisma.TransactionClient | any,
  inmobiliariaId: number,
  period: ReportPeriod
) {
  const liquidations = await db.liquidacion.findMany({
    where: {
      inmobiliariaId,
      estado: EstadoLiquidacion.CONFIRMADA,
      periodo: { gte: period.inicio, lt: period.finExclusivo }
    },
    select: {
      estado: true,
      moneda: true,
      netoACobrar: true,
      montoPropietario: true,
      montoHonorarios: true,
      pagaHonorarios: true,
      ...liquidationCurrencyRelations
    }
  });
  return calculateAccruedReport(liquidations, period);
}
