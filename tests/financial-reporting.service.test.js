const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateAccruedReport,
  calculateCashLedger,
  getAccruedFinancialReport,
  getCashLedgerReport,
  getMonthlyReportPeriod,
} = require('../dist/services/financial-reporting.service');

test('the report includes secondary currencies, adjustments, credits and owner balances without counting void payments', () => {
  const report = calculateAccruedReport([{
    estado: 'CONFIRMADA', moneda: 'ARS', montoHonorarios: 10000, pagaHonorarios: 'PROPIETARIO',
    netoACobrar: 115000, montoPropietario: 105000,
    movimientos: [
      { tipo: 'INGRESO', monto: 120000, moneda: 'ARS', esParaInmobiliaria: false },
      { tipo: 'DESCUENTO', monto: 5000, moneda: 'ARS', esParaInmobiliaria: false },
      { tipo: 'INGRESO', monto: 100, moneda: 'USD', esParaInmobiliaria: false },
    ],
    pagos: [{ monto: 115000, moneda: 'ARS' }, { monto: 100, moneda: 'USD' }, { monto: 9000, moneda: 'USD', anuladoEn: new Date() }],
    pagosPropietario: [{ monto: 50000, moneda: 'ARS' }],
  }], getMonthlyReportPeriod(2026, 11));
  assert.equal(report.porMoneda.ARS.facturado, 115000);
  assert.equal(report.porMoneda.USD.facturado, 100);
  assert.equal(report.porMoneda.ARS.cobradoInquilinos, 115000);
  assert.equal(report.porMoneda.USD.cobradoInquilinos, 100);
  assert.equal(report.porMoneda.ARS.saldoPendienteInquilinos, 0);
  assert.equal(report.porMoneda.USD.saldoPendienteInquilinos, 0);
  assert.equal(report.porMoneda.ARS.saldoPendientePropietarios, 55000);
  assert.equal(report.porMoneda.USD.saldoPendientePropietarios, 100);
});

test('accrued aggregation keeps cents, recognizes adjusted persisted totals and separates credits from cash', () => {
  const report = calculateAccruedReport(Array.from({ length: 1000 }, () => ({
    estado: 'CONFIRMADA', moneda: 'USD', netoACobrar: '0.03', montoPropietario: '0.02',
    movimientos: [{ tipo: 'INGRESO', monto: 10, moneda: 'USD', esParaInmobiliaria: false }],
    pagos: [{ monto: '0.01' }], aplicacionesCredito: [{ monto: '0.01' }],
  })), getMonthlyReportPeriod(2026, 11));
  assert.equal(report.porMoneda.USD.facturado, 30);
  assert.equal(report.porMoneda.USD.cobradoAplicado, 20);
  assert.equal(report.porMoneda.USD.cobradoInquilinos, 10);
  assert.equal(report.porMoneda.USD.creditoAplicadoInquilinos, 10);
  assert.equal(report.porMoneda.USD.saldoPendienteInquilinos, 10);
  assert.equal(report.porMoneda.ARS.facturado, 0);
});

test('cash ledger excludes future movements from a historical closing and records reversals in their own month', () => {
  const august = getMonthlyReportPeriod(2026, 8);
  const september = getMonthlyReportPeriod(2026, 9);
  const movements = [
    {
      tipo: 'INGRESO', monto: 100, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-08-15T00:00:00.000Z'),
      pagoId: 1, esPagoPropietario: false,
    },
    // Corrección de un asiento de agosto cerrado: es una salida real de septiembre.
    {
      tipo: 'EGRESO', monto: 100, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-09-02T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: false,
      reversionDe: { pagoId: 1, esPagoPropietario: false },
    },
    {
      tipo: 'INGRESO', monto: 50, moneda: 'ARS', cuenta: 'BANCO', fecha: new Date('2026-09-10T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: false,
    },
    {
      tipo: 'INGRESO', monto: 999, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-10-01T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: false,
    },
  ];

  const augustLedger = calculateCashLedger(movements, august);
  assert.equal(augustLedger.saldoAlCierre.ARS.saldo, 100);
  assert.equal(augustLedger.saldoAlCierre.ARS.cobrosInquilinos, 100);
  assert.equal(augustLedger.movimientosDelPeriodo.ARS.egresos, 0);

  const septemberLedger = calculateCashLedger(movements, september);
  assert.equal(septemberLedger.movimientosDelPeriodo.ARS.egresos, 100);
  assert.equal(septemberLedger.movimientosDelPeriodo.ARS.cobrosInquilinos, -100);
  assert.equal(septemberLedger.movimientosDelPeriodo.ARS.ingresos, 50);
  assert.equal(septemberLedger.saldoAlCierre.ARS.saldo, 50);
});

test('an internal bank transfer changes each account but not consolidated bank or total balance', () => {
  const september = getMonthlyReportPeriod(2026, 9);
  const report = calculateCashLedger([
    {
      tipo: 'EGRESO', monto: 1250, moneda: 'ARS', cuenta: 'BANCO', cuentaBancariaId: 101,
      fecha: new Date('2026-09-10T00:00:00.000Z'), pagoId: null, esPagoPropietario: false,
    },
    {
      tipo: 'INGRESO', monto: 1250, moneda: 'ARS', cuenta: 'BANCO', cuentaBancariaId: 202,
      fecha: new Date('2026-09-10T00:00:00.000Z'), pagoId: null, esPagoPropietario: false,
    },
  ], september);

  const balances = report.saldoAlCierre.ARS;
  assert.equal(balances.cuentasBancarias['101'].saldo, -1250);
  assert.equal(balances.cuentasBancarias['202'].saldo, 1250);
  assert.equal(balances.cuentas.BANCO.saldo, 0);
  assert.equal(balances.saldo, 0);
});

test('cash ledger excludes an annulled owner payment together with its same-month reversal', () => {
  const september = getMonthlyReportPeriod(2026, 9);
  const annulledAt = new Date('2026-09-24T12:00:00.000Z');
  const report = calculateCashLedger([
    {
      tipo: 'EGRESO', monto: 100, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-09-05T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true,
    },
    {
      // Segunda entrega anulada: no puede quedar restada si su reversión ya
      // repuso los fondos. Es la regresión del caso de pagos parciales.
      tipo: 'EGRESO', monto: 25, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-09-08T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true, anuladoEn: annulledAt,
    },
    {
      tipo: 'INGRESO', monto: 25, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-09-24T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true,
      reversionDe: { pagoId: null, esPagoPropietario: true, anuladoEn: annulledAt },
    },
  ], september);

  assert.equal(report.movimientosDelPeriodo.ARS.pagosPropietarios, 100);
  assert.equal(report.movimientosDelPeriodo.ARS.egresos, 100);
  assert.equal(report.movimientosDelPeriodo.ARS.ingresos, 0);
  assert.equal(report.saldoAlCierre.ARS.saldo, -100);
});

test('cash ledger excludes the whole pair when a total owner payout is annulled in the same month', () => {
  const september = getMonthlyReportPeriod(2026, 9);
  const annulledAt = new Date('2026-09-24T12:00:00.000Z');
  const report = calculateCashLedger([
    {
      tipo: 'EGRESO', monto: 125, moneda: 'ARS', cuenta: 'BANCO', fecha: new Date('2026-09-08T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true, anuladoEn: annulledAt,
    },
    {
      tipo: 'INGRESO', monto: 125, moneda: 'ARS', cuenta: 'BANCO', fecha: new Date('2026-09-24T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true,
      reversionDe: { pagoId: null, esPagoPropietario: true, anuladoEn: annulledAt },
    },
  ], september);

  assert.equal(report.movimientosDelPeriodo.ARS.pagosPropietarios, 0);
  assert.equal(report.movimientosDelPeriodo.ARS.ingresos, 0);
  assert.equal(report.movimientosDelPeriodo.ARS.egresos, 0);
  assert.equal(report.saldoAlCierre.ARS.saldo, 0);
});

test('cash ledger preserves a closed-period payout and records its correction in the current period', () => {
  const august = getMonthlyReportPeriod(2026, 8);
  const september = getMonthlyReportPeriod(2026, 9);
  const movements = [
    {
      // El original no se anula porque agosto ya fue conciliado y cerrado.
      tipo: 'EGRESO', monto: 125, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-08-15T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true,
    },
    {
      tipo: 'INGRESO', monto: 25, moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-09-24T00:00:00.000Z'),
      pagoId: null, esPagoPropietario: true,
      reversionDe: { pagoId: null, esPagoPropietario: true, anuladoEn: null },
    },
  ];

  const augustLedger = calculateCashLedger(movements, august);
  assert.equal(augustLedger.saldoAlCierre.ARS.pagosPropietarios, 125);
  assert.equal(augustLedger.saldoAlCierre.ARS.saldo, -125);

  const septemberLedger = calculateCashLedger(movements, september);
  assert.equal(septemberLedger.movimientosDelPeriodo.ARS.pagosPropietarios, -25);
  assert.equal(septemberLedger.movimientosDelPeriodo.ARS.ingresos, 25);
  assert.equal(septemberLedger.saldoAlCierre.ARS.pagosPropietarios, 100);
  assert.equal(septemberLedger.saldoAlCierre.ARS.saldo, -100);
});

test('cash aggregation binds agency and date limits and keeps both economic buckets', async () => {
  const period = getMonthlyReportPeriod(2026, 9);
  const report = await getCashLedgerReport({
    $queryRaw: async (sql, ...values) => {
      assert.deepEqual(values, [77, '2026-10-01', '2026-09-01']);
      assert.match(sql.join('?'), /original\."anuladoEn" IS NULL/);
      return [
        { tipo: 'INGRESO', monto: '19.50', moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-08-31'), esCobroInquilino: true },
        { tipo: 'EGRESO', monto: '9.25', moneda: 'ARS', cuenta: 'CAJA', fecha: period.inicio, esPagoPropietario: true }
      ];
    }
  }, 77, period);
  assert.equal(report.saldoAlCierre.ARS.saldo, 10.25);
  assert.equal(report.saldoAlCierre.ARS.cobrosInquilinos, 19.5);
  assert.equal(report.movimientosDelPeriodo.ARS.saldo, -9.25);
  assert.equal(report.movimientosDelPeriodo.ARS.pagosPropietarios, 9.25);
});

test('accrued report uses liquidation period and payment application only to expose its outstanding balance', () => {
  const report = calculateAccruedReport([
    {
      estado: 'CONFIRMADA',
      moneda: 'ARS',
      netoACobrar: 100,
      montoPropietario: 85,
      pagos: [{ monto: 60 }],
      aplicacionesCredito: [{ monto: 10 }],
    },
  ], getMonthlyReportPeriod(2026, 8));

  assert.equal(report.porMoneda.ARS.facturado, 100);
  assert.equal(report.porMoneda.ARS.honorariosDevengados, 15);
  assert.equal(report.porMoneda.ARS.cobradoAplicado, 70);
  assert.equal(report.porMoneda.ARS.saldoPendienteInquilinos, 30);
});

test('accrued report includes only confirmed liquidations', () => {
  const report = calculateAccruedReport([
    {
      estado: 'BORRADOR', moneda: 'ARS', netoACobrar: 100, montoPropietario: 85,
      pagos: [], aplicacionesCredito: []
    },
    {
      estado: 'ANULADA', moneda: 'ARS', netoACobrar: 200, montoPropietario: 170,
      pagos: [], aplicacionesCredito: []
    },
    {
      estado: 'CONFIRMADA', moneda: 'ARS', netoACobrar: 300, montoPropietario: 255,
      pagos: [{ monto: 100 }], aplicacionesCredito: []
    },
  ], getMonthlyReportPeriod(2026, 8));

  assert.equal(report.porMoneda.ARS.facturado, 300);
  assert.equal(report.porMoneda.ARS.honorariosDevengados, 45);
  assert.equal(report.porMoneda.ARS.importePropietariosDevengado, 255);
  assert.equal(report.porMoneda.ARS.cobradoAplicado, 100);
  assert.equal(report.porMoneda.ARS.saldoPendienteInquilinos, 200);
});

test('accrued report query explicitly requests only confirmed liquidations', async () => {
  let query;
  await getAccruedFinancialReport({
    liquidacion: {
      findMany: async (args) => {
        query = args;
        return [];
      },
    },
  }, 77, getMonthlyReportPeriod(2026, 8));

  assert.equal(query.where.inmobiliariaId, 77);
  assert.equal(query.where.estado, 'CONFIRMADA');
  assert.deepEqual(query.where.periodo, {
    gte: new Date('2026-08-01T00:00:00.000Z'),
    lt: new Date('2026-09-01T00:00:00.000Z'),
  });
});
