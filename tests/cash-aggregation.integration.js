const test = require('node:test');
const assert = require('node:assert/strict');
const { prisma } = require('../dist/prisma');
const { calculateCashLedger, getCashLedgerReport, getMonthlyReportPeriod } = require('../dist/services/financial-reporting.service');

test('los saldos agrupados coinciden con el libro completo incluso al revertir y reabrir', async () => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname.includes('integration'));
  const agency = await prisma.inmobiliaria.findFirstOrThrow({ select: { id: true } });
  const compare = async tx => {
    const rows = await tx.movimientoCaja.findMany({ where: { inmobiliariaId: agency.id }, include: { reversionDe: true } });
    assert.ok(rows.length);
    for (const [year, month] of [[2022, 3], [2026, 10], [2026, 11], [2026, 12], [2027, 1]]) {
      const period = getMonthlyReportPeriod(year, month);
      const expected = calculateCashLedger(rows, period);
      assert.deepEqual(await getCashLedgerReport(tx, agency.id, period), expected, period.etiqueta);
    }
  };
  const rollback = new Error('Revertir datos transitorios de prueba');
  try {
    await prisma.$transaction(async tx => {
      const fields = { inmobiliariaId: agency.id, monto: '1520.57', concepto: 'Prueba de corte', moneda: 'USD' };
      const original = await tx.movimientoCaja.create({
        data: { ...fields, tipo: 'EGRESO', esPagoPropietario: true, fecha: new Date('2026-10-31') }
      });
      await tx.movimientoCaja.create({
        data: { ...fields, tipo: 'INGRESO', reversionDeId: original.id, fecha: new Date('2026-11-01') }
      });
      await compare(tx);
      await tx.movimientoCaja.update({ where: { id: original.id }, data: { anuladoEn: new Date() } });
      await compare(tx);
      throw rollback;
    });
    assert.fail('La prueba debe revertir la transacción');
  } catch (error) {
    if (error !== rollback) throw error;
  } finally { await prisma.$disconnect(); }
});
