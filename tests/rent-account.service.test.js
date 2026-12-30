const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeRentPeriod } = require('../dist/services/rent-account.service');
const rent = { id: 1, moneda: 'ARS', tipo: 'INGRESO', concepto: 'Alquiler Mensual', monto: 1500, esParaInmobiliaria: false };
const day = new Date('2026-10-10');
function row(changes = {}) {
    return { id: 1, version: 1, periodo: new Date('2026-10-01'), fechaVencimiento: day, estado: 'CONFIRMADA', moneda: 'ARS', montoAlquilerBase: 1500, montoAlquilerAnticipado: 0, montoHonorarios: 75, pagaHonorarios: 'PROPIETARIO', netoACobrar: 1500, montoPropietario: 1425, movimientos: [rent], pagos: [], aplicacionesCredito: [], ajustes: [], anticipoAlquiler: null, ...changes };
}
const payment = (monto, changes = {}) => ({ id: 1, monto, moneda: 'ARS', montoAlquiler: null, fechaPago: day, imputacionesCuotas: [], anuladoEn: null, ...changes });
test('alquiler 1500, cobro 1000, saldo 500; una anulación restaura el saldo original', () => {
    const p = payment(1000);
    assert.equal(summarizeRentPeriod(row({ pagos: [p] })).saldo, 500);
    assert.equal(summarizeRentPeriod(row({ pagos: [p] })).cobrado, 1000);
    assert.equal(summarizeRentPeriod(row({ pagos: [{ ...p, anuladoEn: day }] })).saldo, 1500);
});
test('no atribuye al alquiler cobros mezclados con expensas; respeta la revisión explícita', () => {
    const mixed = row({ movimientos: [rent, { ...rent, id: 2, concepto: 'Expensas', monto: 200 }], netoACobrar: 1700, pagos: [payment(1000)] });
    assert.equal(summarizeRentPeriod(mixed).saldo, null);
    const result = summarizeRentPeriod({ ...mixed, pagos: [payment(1000, { montoAlquiler: 800 })] });
    assert.equal(result.saldo, 700); assert.equal(result.cobrado, 800); assert.equal(result.revisar, false);
    assert.equal(summarizeRentPeriod({ ...mixed, pagos: [payment(1000, { montoAlquiler: 100 })] }).revisar, true);
});
test('cuotas y otras monedas no se cuentan como cobro de alquiler', () => {
    const result = summarizeRentPeriod(row({ netoACobrar: 1800, movimientos: [rent, { ...rent, id: 2, concepto: 'Cuota de reparación', monto: 300 }], pagos: [payment(500, { montoAlquiler: 200, imputacionesCuotas: [{ monto: 300 }] }), payment(1000, { id: 2, moneda: 'USD' })] }));
    assert.equal(result.cobrado, 200); assert.equal(result.saldo, 1300);
    assert.equal(result.partidas[0].monto, 500); assert.equal(result.partidas[0].maximoAlquiler, 200);
});
test('una corrección posterior no cambia la fecha de una cancelación anterior', () => {
    const result = summarizeRentPeriod(row({ netoACobrar: 1300, pagos: [payment(1500, { montoAlquiler: 1500 })], ajustes: [{ id: 3, tipo: 'CREDITO', concepto: 'Reducción posterior', impactoInquilino: -200, montoAlquiler: 200, fechaCreacion: new Date('2026-11-01') }] }));
    assert.equal(result.cobrado, 1500); assert.equal(result.saldo, 0); assert.equal(result.canceladoEn, '2026-10-10');
});
test('los créditos aplicados de noche conservan el día argentino de cancelación', () => {
    const result = summarizeRentPeriod(row({ aplicacionesCredito: [{ id: 1, monto: 1500, montoAlquiler: 1500, fechaAplicacion: new Date('2026-10-11T01:00:00Z'), creditoInquilino: { moneda: 'ARS' } }] }));
    assert.equal(result.canceladoEn, '2026-10-10');
});
test('anticipos y créditos cancelan el alquiler sin incrementar dinero cobrado', () => {
    const result = summarizeRentPeriod(row({ montoAlquilerAnticipado: 1000, anticipoAlquiler: { fechaPago: day }, aplicacionesCredito: [{ id: 1, monto: 500, montoAlquiler: 500, fechaAplicacion: day, creditoInquilino: { moneda: 'ARS' } }] }));
    assert.equal(result.saldo, 0); assert.equal(result.cobrado, 0); assert.equal(result.anticipo, 1000); assert.equal(result.credito, 500);
    assert.equal(result.canceladoEn, '2026-10-10');
});
test('descuentos y ajustes explícitos reducen el alquiler exigible sin alterar el cargo base', () => {
    const result = summarizeRentPeriod(row({ netoACobrar: 1200, movimientos: [rent, { ...rent, id: 2, tipo: 'DESCUENTO', concepto: 'Descuento', monto: 100, montoAlquiler: 100, fechaCreacion: day }], ajustes: [{ id: 3, tipo: 'CREDITO', concepto: 'Acuerdo', impactoInquilino: -200, montoAlquiler: 200, fechaCreacion: day }] }));
    assert.equal(result.alquiler, 1200); assert.equal(result.saldo, 1200);
});

test('un importe ya devuelto no cubre un débito posterior de alquiler', () => {
    const result = summarizeRentPeriod(row({
        netoACobrar: 1400, pagos: [payment(1500, { montoAlquiler: 1500 })],
        creditosInquilinoOrigen: [{ moneda: 'ARS', montoOriginal: 200 }],
        ajustes: [
            { id: 3, tipo: 'CREDITO', concepto: 'Reducción', fechaCreacion: day, montoAlquiler: 200, impactoInquilino: -200 },
            { id: 4, tipo: 'DEBITO', concepto: 'Adicional', fechaCreacion: day, montoAlquiler: 100, impactoInquilino: 100 }
        ]
    }));
    assert.equal(result.partidas[0].monto, 1500);
    assert.equal(result.cobrado, 1300);
    assert.equal(result.saldo, 100);
    assert.equal(result.canceladoEn, null);
});
