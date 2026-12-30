const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

assert.match(process.env.DATABASE_URL || '', /127\.0\.0\.1:55433\/propcontrol_(integration|regression)(?:\?|$)/);
process.env.NODE_ENV = 'test';
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'propcontrol-integrity-'));
process.env.UPLOAD_DIR = uploads;
const { prisma } = require('../dist/prisma');
const { auditService } = require('../dist/services/audit.service');
const app = require('../dist/app').default;
let server, base, headers;
test.before(async () => {
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port + '/api';
    const { INTEGRATION_ADMIN_EMAIL: email, INTEGRATION_ADMIN_PASSWORD: password } = process.env;
    assert.ok(email && password);
    const login = await fetch(base + '/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password })
    });
    assert.equal(login.status, 200);
    headers = { cookie: login.headers.getSetCookie().map(v => v.split(';')[0]).join('; '), 'x-csrf-token': (await login.json()).csrfToken };
});
test.after(async () => {
    server?.close();
    await prisma.$disconnect();
    fs.rmSync(uploads, { recursive: true, force: true });
});

async function request(route, data, key = randomUUID(), method = 'POST') {
    const isForm = data instanceof FormData;
    const response = await fetch(base + route, {
        method, headers: { ...headers, ...(key ? { 'Idempotency-Key': key } : {}), ...(isForm ? {} : { 'content-type': 'application/json' }) },
        body: isForm ? data : JSON.stringify(data)
    });
    return { status: response.status, body: await response.json() };
}
function success(response, status = 201) {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
}
async function voucherText(id, version, recipient = 'pdf') {
    const response = await fetch(base + '/liquidaciones/' + id + '/' + recipient + '?version=' + version, { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/pdf/);
    return execFileSync('pdftotext', ['-layout', '-', '-'], {
        input: Buffer.from(await response.arrayBuffer()), encoding: 'utf8'
    });
}
async function repeated(send) {
    const [a, b] = await Promise.all([send(), send()]);
    const result = success(a);
    assert.deepEqual(success(b), result);
    assert.deepEqual(success(await send()), result);
    return result;
}
async function failAudit(t, action, send) {
    const log = auditService.log;
    let reached = false;
    const stub = t.mock.method(auditService, 'log', async (params, tx) => {
        if (params.accion !== action) return log(params, tx);
        reached = Boolean(tx);
        throw new Error('Falla de auditoría simulada');
    });
    try {
        const response = await send();
        assert.equal(reached, true, JSON.stringify(response.body));
        assert.equal(response.status, 500);
    } finally { stub.mock.restore(); }
}
const storedFiles = () => fs.readdirSync(uploads, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length;
const internal = (detalle, file) => {
    const data = new FormData();
    for (const [key, value] of Object.entries({ detalle, fecha: '2026-11-16', monto: '25000.50', tipo: 'GASTO', moneda: 'ARS' })) data.append(key, value);
    if (file) data.append('comprobantes', new Blob(['%PDF-1.4\n', file, '\n%%EOF'], { type: 'application/pdf' }), 'factura.pdf');
    return data;
};
for (const [route, suffix] of [['/control-interno', 'INTERNO'], ['/teodoro', 'TEODORO'], ['/daniel', 'DANIEL']]) {
    test(suffix + ': doble envío, consulta, comprobantes, auditoría y un segundo gasto intencional', async t => {
        const key = randomUUID();
        const send = () => request(route, internal(key, 'original'), key);
        const action = 'CREAR_MOVIMIENTO_' + suffix;
        const count = () => prisma.movimientoInterno.count({ where: { detalle: key } });
        const verify = async url => success(await request(url + '/operacion', undefined, key, 'GET'), 200).registrada;
        const before = storedFiles();
        assert.equal((await request(route, internal(key), null)).body.code, 'IDEMPOTENCY_KEY_REQUIRED');
        await failAudit(t, action, send);
        assert.equal(await count(), 0);
        assert.equal(storedFiles(), before);
        assert.equal(await verify(route), false);
        const saved = await repeated(send);
        assert.equal(Number(saved.monto), 25000.50);
        assert.equal(saved.adjuntos.length, 1);
        assert.equal(await count(), 1);
        assert.equal(await verify(route), true);
        const other = route === '/daniel' ? '/teodoro' : '/daniel';
        assert.equal(await verify(other), false);
        assert.equal((await request(other, internal(key, 'original'), key)).status, 409);
        assert.equal((await request(route, internal(key, 'changed'), key)).body.code, 'IDEMPOTENCY_KEY_REUSED');
        assert.equal(storedFiles(), before + 1);
        assert.equal(await prisma.auditLog.count({ where: { accion: action, entidadId: saved.id } }), 1);
        assert.notEqual(success(await request(route, internal(key, 'original'))).id, saved.id);
        assert.equal(await count(), 2);
        const bareKey = randomUUID();
        await repeated(() => request(route, internal(key), bareKey));
        assert.equal(await count(), 3);
        assert.equal(await prisma.movimientoCaja.count({ where: { concepto: key } }), 0);
    });
}

test('se rechazan importes internos ambiguos o con exceso de decimales antes de reservar la clave', async () => {
    const key = randomUUID();
    for (const monto of ['1.000', '1,50', '1e3', 10.00001, 0, -1]) {
        const response = await request('/control-interno', { fecha: '2026-11-16', detalle: key, monto }, key);
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'INVALID_INTERNAL_MOVEMENT');
    }
    assert.equal(await prisma.operacionFinanciera.count({ where: { clave: key } }), 0);
});

async function contract(moneda = 'ARS') {
    return success(await request('/contratos', {
        propiedad: { direccion: randomUUID() }, propietarios: [{ nombreCompleto: 'Propietario de prueba' }],
        inquilinos: [{ nombreCompleto: 'Inquilino de prueba' }], fechaInicio: '2026-01-01', fechaFin: '2028-12-31',
        montoAlquiler: 100000, moneda, porcentajeHonorarios: 0, requiereActualizacion: false
    }));
}
async function confirmed(contratoId, periodo = '2026-11-01', mixed = false) {
    const created = success(await request('/liquidaciones', { contratoId, periodo }));
    const route = '/liquidaciones/' + created.id;
    if (mixed) success(await request(route + '/movimientos', { tipo: 'INGRESO', concepto: 'Expensas', monto: 200000, moneda: 'ARS', esParaInmobiliaria: false }));
    const draft = success(await request(route, undefined, null, 'GET'), 200);
    success(await request(route + '/confirmar', { expectedVersion: draft.version }, randomUUID(), 'PATCH'), 200);
    return prisma.liquidacion.findUniqueOrThrow({ where: { id: created.id } });
}
const debit = { tipo: 'DEBITO', concepto: 'Diferencia', motivo: 'Corregir la liquidación', montoInquilino: 1750.50, montoPropietario: 1000 };
test('ajuste: reversión completa ante una falla de auditoría, versión, reintento y comprobante único', async t => {
    const liq = await confirmed((await contract()).id);
    const key = randomUUID();
    const route = '/liquidaciones/' + liq.id + '/ajustes';
    const payload = { ...debit, expectedVersion: liq.version };
    const send = () => request(route, payload, key);
    const where = { liquidacionId: liq.id };
    const read = () => prisma.liquidacion.findUniqueOrThrow({ where: { id: liq.id } });
    const count = await prisma.comprobanteLiquidacion.count({ where });
    assert.equal((await request(route, payload, null)).body.code, 'IDEMPOTENCY_KEY_REQUIRED');
    await failAudit(t, 'AJUSTAR_LIQUIDACION', send);
    assert.deepEqual(await read(), liq);
    assert.equal(await prisma.ajusteLiquidacion.count({ where }), 0);
    assert.equal(await prisma.comprobanteLiquidacion.count({ where }), count);
    assert.equal(await prisma.operacionFinanciera.count({ where: { clave: key } }), 0);
    const saved = await repeated(send);
    const updated = await read();
    assert.equal(Number(updated.netoACobrar), 101750.50);
    assert.equal(Number(updated.montoPropietario), 101000);
    assert.equal(updated.version, liq.version + 1);
    assert.equal(await prisma.ajusteLiquidacion.count({ where }), 1);
    assert.equal(await prisma.auditLog.count({ where: { accion: 'AJUSTAR_LIQUIDACION', entidadId: liq.id } }), 1);
    assert.equal(await prisma.comprobanteLiquidacion.count({ where }), count + 1);
    const voucher = await prisma.comprobanteLiquidacion.findFirstOrThrow({ where, orderBy: { version: 'desc' } });
    assert.equal(voucher.fotografia.ajustes[0].montoInquilino, 1750.50);
    assert.equal(voucher.fotografia.ajustes[0].montoPropietario, 1000);
    const tenantPdf = await voucherText(liq.id, voucher.version);
    const ownerPdf = await voucherText(liq.id, voucher.version, 'pdf-propietario');
    assert.match(tenantPdf, /Nota de débito.*\+\$1\.750,50/);
    assert.match(tenantPdf, /TOTAL CORREGIDO\s+\$101\.750,50/);
    assert.match(ownerPdf, /Nota de débito.*\+\$1\.000,00/);
    assert.match(ownerPdf, /TOTAL CORREGIDO\s+\$101\.000,00/);
    assert.equal((await request(route, { ...debit, montoInquilino: 99999999.99 })).body.code, 'ADJUSTED_TOTAL_OUT_OF_RANGE');
    assert.equal((await request(route, { ...payload, montoInquilino: 1 }, key)).body.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal((await request(route, payload)).body.code, 'LIQUIDATION_CHANGED');
    assert.notEqual(success(await request(route, { ...payload, expectedVersion: updated.version })).adjustment.id, saved.adjustment.id);
    assert.equal(Number((await read()).netoACobrar), 103501);
});

test('saldo a favor: sólo se descuenta una vez después de una respuesta perdida', async t => {
    const { id: contratoId } = await contract();
    const source = await confirmed(contratoId, '2026-10-01');
    const target = await confirmed(contratoId);
    success(await request('/pagos', { contratoId, liquidacionId: source.id, monto: 100000, moneda: 'ARS', fechaPago: '2026-11-16', metodoPago: 'EFECTIVO' }));
    const key = randomUUID();
    const note = await repeated(() => request('/liquidaciones/' + source.id + '/ajustes', { ...debit, tipo: 'CREDITO', destinoCredito: 'SALDO_A_FAVOR' }, key));
    const creditId = note.creditoInquilino.id;
    const applicationKey = randomUUID();
    const apply = () => request('/liquidaciones/creditos-inquilino/' + creditId + '/aplicar', { liquidacionDestinoId: target.id, monto: 1000.50 }, applicationKey);
    const remaining = async () => Number((await prisma.creditoInquilino.findUniqueOrThrow({ where: { id: creditId } })).saldoPendiente);
    await failAudit(t, 'APLICAR_SALDO_A_FAVOR', apply);
    assert.equal(await remaining(), 1750.50);
    await repeated(apply);
    assert.equal(await remaining(), 750);
    assert.equal(await prisma.aplicacionCreditoInquilino.count({ where: { creditoInquilinoId: creditId } }), 1);
    assert.equal(await prisma.auditLog.count({ where: { accion: 'APLICAR_SALDO_A_FAVOR', entidadId: creditId } }), 1);
});

test('un ajuste en USD mantiene separado el cobro de expensas en ARS', async () => {
    const { id: contratoId } = await contract('USD');
    const source = await confirmed(contratoId, '2026-11-01', true);
    success(await request('/pagos', { contratoId, liquidacionId: source.id, monto: 200000, moneda: 'ARS', fechaPago: '2026-11-16', metodoPago: 'EFECTIVO' }));
    const result = success(await request('/liquidaciones/' + source.id + '/ajustes', { ...debit, tipo: 'CREDITO' }));
    assert.equal(result.creditoInquilino, null);
    assert.equal(Number(result.liquidacion.netoACobrar), 98249.50);
    assert.equal(result.liquidacion.estadoCobroInquilino, 'PARCIAL');
});

test('cada nota sólo genera el nuevo excedente, incluso si ya hubo devolución o saldo a favor', async () => {
    const { id: contratoId } = await contract();
    const source = await confirmed(contratoId);
    const path = '/liquidaciones/' + source.id;
    const payment = success(await request('/pagos', { contratoId, liquidacionId: source.id, monto: 100000, moneda: 'ARS', fechaPago: '2026-11-16', metodoPago: 'EFECTIVO' }));
    const note = { ...debit, tipo: 'CREDITO', destinoCredito: 'SALDO_A_FAVOR' };
    const first = success(await request(path + '/ajustes', note));
    const next = success(await request(path + '/ajustes', { ...note, destinoCredito: 'DEVOLUCION', metodoDevolucion: 'EFECTIVO', fechaDevolucion: '2026-11-16' }));
    assert.equal(Number(first.creditoInquilino.montoOriginal), 1750.50);
    assert.equal(Number(next.creditoInquilino.montoOriginal), 1750.50);
    const refund = await prisma.movimientoCaja.findUniqueOrThrow({ where: { id: next.creditoInquilino.movimientoDevolucionId } });
    assert.equal(Number(refund.monto), 1750.50);
    const corrected = success(await request(path + '/ajustes', debit));
    assert.equal(corrected.liquidacion.estadoCobroInquilino, 'PARCIAL');
    const detail = success(await request(path, undefined, null, 'GET'), 200);
    assert.equal(detail.resumenMonedas[0].saldoInquilino, 1750.50);
    assert.equal(detail.resumenMonedas[0].cobradoInquilino, 96499);
    const debt = success(await request('/pagos/deuda/contrato/' + contratoId, undefined, null, 'GET'), 200);
    assert.equal(debt.totalDeuda, 1750.50);
    const voucher = await prisma.comprobanteLiquidacion.findFirstOrThrow({ where: { liquidacionId: source.id }, orderBy: { version: 'desc' } });
    assert.match(await voucherText(source.id, voucher.version), /SALDO PENDIENTE\s+\$1\.750,50/);
    const reverse = await request('/pagos/' + payment.pagos[0].id + '/anular', { motivo: 'El pago ya se usó para generar créditos' });
    assert.equal(reverse.status, 409);
    assert.equal(reverse.body.code, 'PAYMENT_BACKS_TENANT_CREDIT');
});

test('un pedido cancelado en cada planilla no deja movimientos ni archivos si llega tarde', async () => {
    for (const route of ['/control-interno', '/teodoro', '/daniel']) {
        const key = randomUUID();
        const before = storedFiles();
        assert.deepEqual(success(await request(route + '/operacion/cancelar', {}, key), 200), { registrada: false, cancelada: true });
        assert.equal((await request(route, internal(key, 'tardío'), key)).status, 409);
        assert.equal(await prisma.movimientoInterno.count({ where: { detalle: key } }), 0);
        assert.equal(storedFiles(), before);
    }
});
