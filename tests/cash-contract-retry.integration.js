const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('../dist/prisma');
const { argentinaTodayAsDate } = require('../dist/utils/argentina-date');
const base = process.env.INTEGRATION_API_URL || 'http://127.0.0.1:3100/api';
assert.match(process.env.DATABASE_URL || '', /127\.0\.0\.1:55433\/propcontrol_(integration|regression)(?:\?|$)/);
assert.equal(new URL(base).hostname, '127.0.0.1');
let headers;
test.before(async () => {
    const { INTEGRATION_ADMIN_EMAIL: email, INTEGRATION_ADMIN_PASSWORD: password } = process.env;
    assert.ok(email && password, 'Definí INTEGRATION_ADMIN_EMAIL e INTEGRATION_ADMIN_PASSWORD para la base de prueba.');
    const login = await fetch(base + '/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password })
    });
    assert.equal(login.status, 200);
    headers = { cookie: login.headers.getSetCookie().map(v => v.split(';')[0]).join('; '), 'x-csrf-token': (await login.json()).csrfToken };
});
test.after(() => prisma.$disconnect());

async function post(path, key, data) {
    const json = !(data instanceof FormData);
    const response = await fetch(base + path, {
        method: 'POST', headers: { ...headers, 'Idempotency-Key': key, ...(json ? { 'content-type': 'application/json' } : {}) },
        body: json ? JSON.stringify(data) : data
    });
    return { status: response.status, data: await response.json() };
}
const pdf = (text) => new Blob(['%PDF-1.4\n', text, '\n%%EOF'], { type: 'application/pdf' });
const today = argentinaTodayAsDate().toISOString().slice(0, 10);

test('caja: reintentos simultáneos y respuesta perdida conservan un movimiento, un archivo y una auditoría', async () => {
    const key = randomUUID();
    const send = (id, file = 'uno', amount = '32100.50') => {
        const data = new FormData();
        for (const [field, value] of Object.entries({ concepto: key, tipo: 'INGRESO', fecha: today, monto: amount })) data.append(field, value);
        data.append('comprobantes', pdf(file), 'original.pdf');
        return post('/cajachica', id, data);
    };
    const [first, second] = await Promise.all([send(key), send(key)]);
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(second.status, 201, JSON.stringify(second.data));
    assert.deepEqual(second.data, first.data);
    assert.deepEqual((await send(key)).data, first.data);
    assert.equal((await send(key, 'dos')).status, 409);
    assert.equal((await send(key, 'uno', '129.50')).status, 409);
    assert.equal(await prisma.movimientoCaja.count({ where: { concepto: key } }), 1);
    assert.equal(first.data.adjuntos.length, 1);
    assert.equal(await prisma.auditLog.count({ where: { accion: 'CREAR_MOVIMIENTO_CAJA', entidadId: first.data.id } }), 1);
    const next = await send(randomUUID());
    assert.equal(next.status, 201);
    assert.notEqual(next.data.id, first.data.id);
});

test('contrato: reintentar el alta y el adjunto conserva un solo honorario y el documento original', async () => {
    const key = randomUUID();
    const payload = { propiedad: { direccion: key }, propietarios: [{ nombreCompleto: 'Propietario de prueba' }],
        inquilinos: [{ nombreCompleto: 'Inquilino de prueba' }], fechaInicio: '2026-01-01', fechaFin: '2028-12-31',
        montoAlquiler: 500000, honorarioInicial: 5250, honorarioInicialMetodoPago: 'EFECTIVO', porcentajeHonorarios: 5, requiereActualizacion: false };
    const first = await post('/contratos', key, payload);
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const repeated = await post('/contratos', key, payload);
    const changed = await post('/contratos', key, { ...payload, honorarioInicial: 6500 });
    assert.equal(changed.status, 409);
    assert.equal(changed.data.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(repeated.data.id, first.data.id);
    assert.equal(await prisma.movimientoCaja.count({ where: { contratoId: first.data.id } }), 1);
    assert.equal(await prisma.auditLog.count({ where: { accion: 'CREAR_CONTRATO', entidadId: first.data.id } }), 1);
    const attachKey = randomUUID();
    const attach = (text) => {
        const data = new FormData();
        data.append('archivo', pdf(text), 'acta.pdf');
        return post('/contratos/' + first.data.id + '/adjuntos', attachKey, data);
    };
    const original = await attach('uno');
    assert.equal(original.status, 201);
    assert.deepEqual((await attach('uno')).data, original.data);
    assert.equal((await attach('dos')).status, 409);
    assert.equal(await prisma.adjuntoContrato.count({ where: { contratoId: first.data.id } }), 1);
});

test('cierre: rechazar entradas vacías o no canónicas antes de procesar la diferencia', async () => {
    for (const saldoDeclarado of ['', null, '1.000', '1.000,50', 1.005, -100000000]) {
        const result = await post('/cajachica/cierres', randomUUID(), {
            periodo: '2099-01-01', moneda: 'ARS', cuenta: 'CAJA', saldoDeclarado
        });
        assert.equal(result.status, 400, JSON.stringify(result.data));
    }
});

test('transferencia: una sola pareja de asientos y verificación limitada a la operación indicada', async () => {
    const key = randomUUID();
    const { id: inmobiliariaId } = await prisma.inmobiliaria.findFirstOrThrow();
    const account = nombre => prisma.cuentaBancaria.create({ data: { nombre, banco: 'Banco de prueba', inmobiliariaId, moneda: 'ARS' } });
    const from = await account('Origen ' + key);
    const to = await account('Destino ' + key);
    const body = { fecha: today, moneda: 'ARS', monto: 234.56, cuentaOrigenId: from.id, cuentaDestinoId: to.id, concepto: key };
    const result = await post('/cajachica/transferencias', key, body);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    assert.deepEqual(await post('/cajachica/transferencias', key, body), result);
    assert.equal(await prisma.movimientoCaja.count({ where: { transferenciaInternaId: result.data.transferencia.id } }), 2);
    for (const tipo of ['transferencia', 'movimiento']) {
        const check = await fetch(base + '/cajachica/operacion?tipo=' + tipo, { headers: { ...headers, 'Idempotency-Key': key } });
        assert.deepEqual(await check.json(), { registrada: tipo === 'transferencia' });
    }
});

test('cierre: el saldo negativo conserva signo y centavos y exige justificar la diferencia', async () => {
    const { id: inmobiliariaId } = await prisma.inmobiliaria.findFirstOrThrow();
    const bank = await prisma.cuentaBancaria.create({ data: { inmobiliariaId, banco: 'Banco de prueba', nombre: randomUUID(), moneda: 'USD' } });
    const data = { periodo: '2022-03-01', moneda: 'USD', cuenta: 'BANCO', cuentaBancariaId: bank.id, saldoDeclarado: -1000.50 };
    const invalid = await post('/cajachica/cierres', randomUUID(), data);
    assert.equal(invalid.data.code, 'CASH_CLOSING_DIFFERENCE_REASON_REQUIRED');
    const closed = await post('/cajachica/cierres', randomUUID(), { ...data, motivoDiferencia: 'Descubierto de prueba' });
    assert.equal(closed.status, 201, JSON.stringify(closed.data));
    assert.equal(Number(closed.data.saldoDeclarado), -1000.50);
    assert.equal(Number(closed.data.diferencia), -1000.50);
});

test('cancelación confirmada gana o reconoce la escritura y nunca libera la clave para una petición tardía', async () => {
    for (const order of ['cancelar', 'guardar', 'simultáneo']) {
        const key = randomUUID();
        const send = () => post('/cajachica', key, { concepto: key, tipo: 'INGRESO', fecha: today, monto: 220.20 });
        const cancel = () => post('/cajachica/operacion/cancelar', key, {});
        const [cancelled, saved] = order === 'cancelar' ? [await cancel(), await send()]
            : order === 'guardar' ? [await send(), await cancel()].reverse() : await Promise.all([cancel(), send()]);
        assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
        const registered = cancelled.data.registrada;
        assert.equal(cancelled.data.cancelada, !registered);
        assert.equal(saved.status, registered ? 201 : 409, JSON.stringify(saved.data));
        assert.deepEqual((await cancel()).data, cancelled.data);
        assert.equal((await send()).status, registered ? 201 : 409);
        assert.equal((await post('/teodoro/operacion/cancelar', key, {})).status, 409);
        assert.equal(await prisma.movimientoCaja.count({ where: { concepto: key } }), registered ? 1 : 0);
        const record = await prisma.operacionFinanciera.findFirstOrThrow({ where: { clave: key } });
        assert.equal(await prisma.auditLog.count({ where: { accion: 'CANCELAR_ENVIO_PENDIENTE', entidadId: record.id } }), registered ? 0 : 1);
    }
});
