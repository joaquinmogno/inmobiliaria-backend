const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const ExcelJS = require('exceljs');
const { buildCashPdf, buildCashExcel, cashReportTotals } = require('../dist/services/cash-movements-report.service');
const { cashMovementSelection } = require('../dist/services/cash-movements.service');

const period = cashMovementSelection(1, { mes: '12', anio: '2026', dia: '14' }).period;
const sample = (id, extra = {}) => ({
    id, tipo: 'INGRESO', monto: '1000.50', moneda: 'ARS', cuenta: 'CAJA', fecha: new Date('2026-12-14'),
    fechaCreacion: new Date('2026-12-14T17:32:00Z'), concepto: `Concepto-${String(id).padStart(3, '0')}`,
    metodoPago: 'EFECTIVO', pagoId: null, esPagoPropietario: false, anuladoEn: null, reversionDeId: null,
    reversion: null, reversionDe: null, adjuntos: [], creadoPor: { nombreCompleto: 'Administración' }, ...extra
});
const options = rows => ({ rows, period, agency: 'PropControl', filterLabel: 'Día: 14/12/2026 · Todos los estados' });

test('totales del reporte conservan anulaciones, correcciones por fecha y tarjetas separadas por moneda', () => {
    const totals = cashReportTotals([
        sample(1, { monto: '1500.50' }),
        sample(2, { monto: '50.25', moneda: 'USD', tipo: 'EGRESO' }),
        sample(3, { monto: '10.33', moneda: 'USD', tipo: 'EGRESO', cuenta: 'TARJETA' }),
        sample(4, { anuladoEn: new Date() }),
        sample(5, { tipo: 'EGRESO', reversionDeId: 4, reversionDe: { pagoId: null, esPagoPropietario: false, anuladoEn: new Date() } }),
        sample(6, { monto: '300', fecha: new Date('2026-11-30'), reversion: { id: 7 } }),
        sample(7, { monto: '300', tipo: 'EGRESO', reversionDeId: 6, reversionDe: { pagoId: null, esPagoPropietario: false, anuladoEn: null } }),
        sample(8, { fecha: new Date('2026-12-15') }),
        sample(9, { tipo: 'DESCUENTO' })
    ], period);
    assert.equal(totals.ARS.ingresos, 1500.5);
    assert.equal(totals.ARS.egresos, 300);
    assert.equal(totals.ARS.saldo, 1200.5);
    assert.equal(totals.USD.egresos, 50.25);
    assert.equal(totals.USD.saldo, -50.25);
    assert.equal(totals.USD.gastosTarjeta, 10.33);
});

test('Excel conserva fechas civiles, centavos, banco, tarjeta, observaciones y trazabilidad', async () => {
    const rows = [sample(1, { concepto: '=Texto de referencia', cuenta: 'BANCO', cuentaBancaria: { banco: 'Nación', nombre: 'Cuenta alquileres' }, metodoPago: 'TRANSFERENCIA', observaciones: 'Detalle adicional', adjuntos: [{ nombreArchivo: 'recibo.pdf' }] }),
        sample(2, { tipo: 'EGRESO', moneda: 'USD', monto: '12.34', cuenta: 'TARJETA', tarjetaDescripcion: 'Visa oficina · 4821' }),
        sample(3, { anuladoEn: new Date(), motivoAnulacion: 'Importe incorrecto', reversion: { id: 4 } }),
        sample(4, { tipo: 'EGRESO', reversionDeId: 3, reversionDe: { anuladoEn: new Date() } })];
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await buildCashExcel(options(rows)));
    const sheet = book.getWorksheet('Movimientos');
    assert.equal(sheet.rowCount, 9);
    assert.equal(sheet.getCell('D6').value, '=Texto de referencia');
    assert.equal(sheet.getCell('B6').value.toISOString(), '2026-12-14T00:00:00.000Z');
    assert.equal(sheet.getCell('H6').value, 1000.5);
    assert.equal(sheet.getCell('H7').value, -12.34);
    assert.equal(sheet.getCell('E6').value, 'Nación · Cuenta alquileres');
    assert.equal(sheet.getCell('E7').value, 'Visa oficina · 4821');
    assert.equal(sheet.getCell('L6').value, 'Detalle adicional');
    assert.equal(sheet.getCell('M6').value, 'recibo.pdf');
    assert.equal(sheet.getCell('K9').value, 'Reversión de #3');
    assert.equal(sheet.getCell('J9').value, 'Reversión sin efecto');
    const summary = book.getWorksheet('Resumen');
    assert.equal(summary.getCell('B4').value, 1000.5);
    assert.equal(summary.getCell('D4').value, 1000.5);
    assert.equal(summary.getCell('E5').value, 12.34);
    assert.equal(summary.getCell('C5').value, 0);
});

test('PDF de Gestión financiera conserva todas las filas y márgenes al imprimir varias páginas', { skip: spawnSync('pdftotext', ['-v']).status !== 0 }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'propcontrol-cash-pdf-'));
    try {
        for (const count of [0, 1, 70]) {
            const rows = Array.from({ length: count }, (_, i) => sample(i + 1, {
                concepto: `Concepto-${String(i + 1).padStart(3, '0')} · Descripción de movimiento en la propiedad`,
                observaciones: i === 2 ? 'REFERENCIA'.repeat(35) : null,
                moneda: i % 2 ? 'USD' : 'ARS', monto: i === 1 ? '99999999.99' : '1000.50'
            }));
            const pdf = await buildCashPdf(options(rows));
            const file = path.join(directory, `cash-${count}.pdf`);
            fs.writeFileSync(file, pdf);
            const pages = execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }).split('\f').filter(page => page.trim());
            if (count <= 1) assert.equal(pages.length, 1);
            else assert.ok(pages.length > 1);
            const all = pages.join('\n');
            for (const row of rows) assert.equal(all.split(row.concepto.split(' · ')[0]).length - 1, 1);
            assert.equal((all.match(/TOTALES DE MOVIMIENTOS FILTRADOS/g) || []).length, 1);
            assert.match(all, /ARS · Caja \/ bancos:/);
            assert.match(all, /USD · Caja \/ bancos:/);
            for (const [index, page] of pages.entries()) {
                assert.match(page, /PropControl · Gestión financiera/);
                assert.match(page, /Día: 14\/12\/2026/);
                assert.ok(page.includes(`Página ${index + 1} de ${pages.length}`));
                assert.equal((page.match(/Página \d+ de \d+/g) || []).length, 1);
            }
            const bbox = execFileSync('pdftotext', ['-bbox', file, '-'], { encoding: 'utf8' });
            for (const word of bbox.matchAll(/<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)<\/word>/g)) {
                assert.ok(Number(word[1]) >= 37.5 && Number(word[3]) <= 804.4, `Margen horizontal: ${word[5]}`);
                assert.ok(Number(word[2]) >= 559 || Number(word[4]) <= 536, `Espacio del pie: ${word[5]}`);
            }
        }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
