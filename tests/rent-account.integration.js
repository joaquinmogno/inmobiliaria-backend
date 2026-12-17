process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET ||= 'rent-account-integration-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { randomUUID } = require('crypto');
const { spawnSync } = require('child_process');
const { prisma } = require('../dist/prisma');
const app = require('../dist/app').default;

test('deuda de alquiler: imputación histórica, FIFO, abonos, caja, concurrencia y anulaciones', async t => {
    const unique = `rent-account-${Date.now()}`;
    const agency = await prisma.inmobiliaria.findFirst() || await prisma.inmobiliaria.create({ data: { nombre: unique } });
    const password = 'RentAccount!2026_Strong';
    const user = await prisma.usuario.create({ data: { email: `${unique}@example.com`, nombreCompleto: unique, password: await bcrypt.hash(password, 10), tipo: 'ADMIN', inmobiliariaId: agency.id } });
    const property = await prisma.propiedad.create({ data: { direccion: unique, inmobiliariaId: agency.id } });
    const owner = await prisma.persona.create({ data: { nombreCompleto: 'Propietario', inmobiliariaId: agency.id } });
    const tenant = await prisma.persona.create({ data: { nombreCompleto: 'Inquilino', inmobiliariaId: agency.id } });
    const contract = await prisma.contrato.create({ data: { propiedadId: property.id, inmobiliariaId: agency.id, fechaInicio: new Date('2026-01-01'), fechaFin: new Date('2027-12-31'), montoAlquiler: 1000000, montoHonorarios: 50000, porcentajeHonorarios: 5, requiereActualizacion: false, propietarios: { create: { personaId: owner.id, esPrincipal: true } }, inquilinos: { create: { personaId: tenant.id, esPrincipal: true } } } });
    const bill = async (month, expenses = 0, estado = 'CONFIRMADA') => prisma.liquidacion.create({ data: {
        contratoId: contract.id, inmobiliariaId: agency.id, periodo: new Date(`2026-${month}-01`), fechaVencimiento: new Date(`2026-${month}-10`), estado,
        montoAlquilerBase: 1000000, montoHonorarios: 50000, montoPropietario: 950000 + expenses, netoACobrar: 1000000 + expenses, totalIngresos: 1000000 + expenses,
        movimientos: { create: [{ tipo: 'INGRESO', concepto: 'Alquiler Mensual', monto: 1000000 }, ...(expenses ? [{ tipo: 'INGRESO', concepto: 'Expensas', monto: expenses }] : [])] }
    } });
    const september = await bill('09', 500000); const october = await bill('10'); const november = await bill('11'); const draft = await bill('08', 0, 'BORRADOR'); const voided = await bill('07', 0, 'ANULADA');
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    let cookie = '', csrf = '';
    const request = async (path, method = 'GET', body, key = randomUUID()) => {
        const r = await fetch(base + path, { method, headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', 'Idempotency-Key': key }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, body: await r.json() };
    };
    const ok = async (...args) => { const r = await request(...args); assert.ok(r.status < 300, `${r.status}: ${JSON.stringify(r.body)}`); return r.body; };
    const account = id => ok(`/pagos/cuenta-alquiler/${id}`);
    const pay = async (amount, date = '2026-10-10', key = randomUUID(), snapshot) => {
        const a = snapshot || await account(october.id);
        return request('/pagos', 'POST', { contratoId: contract.id, aplicacion: 'ALQUILER_ACUMULADO', hastaLiquidacionId: october.id, huellaCuenta: a.huella, monto: amount, moneda: 'ARS', fechaPago: date, metodoPago: 'EFECTIVO' }, key);
    };
    const cashSum = async () => Number((await prisma.movimientoCaja.aggregate({ where: { contratoId: contract.id, tipo: 'INGRESO' }, _sum: { monto: true } }))._sum.monto || 0);
    try {
        const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: user.email, password }) });
        assert.equal(login.status, 200); const auth = await login.json(); csrf = auth.csrfToken;
        cookie = `pc_session=${login.headers.getSetCookie().join(',').match(/pc_session=([^;,\s]+)/)[1]}; pc_csrf=${csrf}`;
        const legacy = await ok('/pagos', 'POST', { contratoId: contract.id, liquidacionId: september.id, monto: 900000, fechaPago: '2026-09-20', metodoPago: 'EFECTIVO', moneda: 'ARS' });
        const originalVoucher = await prisma.comprobanteLiquidacion.findFirstOrThrow({ where: { liquidacionId: september.id }, orderBy: { version: 'asc' } });
        await t.test('separa el cobro histórico sin inventar cuánto fue alquiler ni cambiar caja', async () => {
            const a = await account(october.id); assert.equal(a.totalPendiente, null); assert.equal(a.revisar, true);
            assert.equal((await pay(1)).status, 409);
            await ok(`/pagos/cuenta-alquiler/${september.id}/imputaciones`, 'PUT', { version: a.periodos[0].version, motivo: 'El cobro fue solamente de alquiler', liquidacionConsultaId: october.id, partidas: [{ tipo: 'PAGO', id: legacy.pagos[0].id, montoAlquiler: 900000 }] });
            const updated = await account(october.id); assert.equal(updated.deudaAnterior, 100000); assert.equal(updated.totalPendiente, 1100000); assert.equal(await cashSum(), 900000);
            assert.deepEqual(updated.periodos.map(p => p.id), [september.id, october.id]);
        });
        let split;
        await t.test('900000 cancela 100000 del mes anterior y 800000 del actual, dejando 200000', async () => {
            const a = await account(october.id); const key = randomUUID();
            split = await pay(900000, '2026-10-10', key, a); assert.equal(split.status, 201, JSON.stringify(split.body));
            assert.deepEqual(split.body.distribucion.map(p => p.monto), [100000, 800000]);
            const replay = await pay(900000, '2026-10-10', key, a); assert.equal(replay.status, 201); assert.deepEqual(replay.body, split.body);
            assert.equal(await cashSum(), 1800000);
            const updated = await account(october.id); assert.equal(updated.totalPendiente, 200000); assert.equal(updated.deudaAnterior, 0);
            assert.equal(updated.periodos[0].canceladoEn, '2026-10-10'); assert.equal(updated.periodos[1].cobrado, 800000);
            const voucher = await prisma.comprobanteLiquidacion.findFirstOrThrow({ where: { liquidacionId: october.id }, orderBy: { version: 'desc' } });
            assert.equal(voucher.fotografia.cuentaAlquiler.totalPendiente, 200000);
            const pdf = await fetch(`${base}/liquidaciones/${october.id}/pdf?version=${voucher.version}`, { headers: { cookie } });
            assert.equal(pdf.status, 200);
            const text = spawnSync('pdftotext', ['-layout', '-', '-'], { input: Buffer.from(await pdf.arrayBuffer()), encoding: 'utf8' });
            assert.equal(text.status, 0, text.stderr);
            assert.match(text.stdout, /TOTAL ALQUILER PENDIENTE[^\n]*200\.000,00/);
            const old = await prisma.liquidacion.findUniqueOrThrow({ where: { id: september.id } });
            assert.equal(Number(old.netoACobrar), 1500000); assert.equal(Number(old.montoHonorarios), 50000); assert.equal(Number(old.montoPropietario), 1450000);
            assert.equal(old.estadoCobroInquilino, 'PARCIAL'); // Las expensas siguen pendientes.
            assert.equal((await account(november.id)).totalPendiente, 1200000);
            assert.equal((await prisma.pago.count({ where: { liquidacionId: { in: [draft.id, voided.id, november.id] } } })), 0);
        });
        await t.test('abonos pequeños y anulación restauran el mes de origen', async () => {
            const result = await pay(20000, '2026-10-11'); assert.equal(result.status, 201);
            assert.equal((await account(october.id)).totalPendiente, 180000);
            await ok(`/pagos/${result.body.pagos[0].id}/anular`, 'POST', { motivo: 'El abono fue registrado por error' });
            assert.equal((await account(october.id)).totalPendiente, 200000);
        });
        await t.test('rechaza exceso, otra moneda y una vista previa desactualizada', async () => {
            assert.equal((await pay(200001)).status, 409);
            const a = await account(october.id);
            assert.equal((await request('/pagos', 'POST', { contratoId: contract.id, aplicacion: 'ALQUILER_ACUMULADO', hastaLiquidacionId: october.id, huellaCuenta: a.huella, monto: 1, moneda: 'USD', metodoPago: 'EFECTIVO' })).status, 409);
            assert.equal((await pay(10000)).status, 201);
            assert.equal((await pay(10000, '2026-10-10', randomUUID(), a)).status, 409);
        });
        await t.test('dos operadores no cobran dos veces el mismo saldo; se conserva el comprobante original', async () => {
            const a = await account(october.id);
            const results = await Promise.all([pay(190000, '2026-10-15', randomUUID(), a), pay(190000, '2026-10-15', randomUUID(), a)]);
            assert.equal(results.filter(r => r.status === 201).length, 1);
            assert.equal((await account(october.id)).totalPendiente, 0);
            assert.equal((await prisma.comprobanteLiquidacion.findUniqueOrThrow({ where: { id: originalVoucher.id } })).fotografia.pagos[0].monto, 900000);
            assert.deepEqual((await prisma.comprobanteLiquidacion.findUniqueOrThrow({ where: { id: originalVoucher.id } })).fotografia, originalVoucher.fotografia);
        });
        await t.test('rechaza liquidaciones inexistentes y referencias a otro contrato', async () => {
            assert.equal((await request('/pagos/cuenta-alquiler/2147483647')).status, 404);
            const otherProperty = await prisma.propiedad.create({ data: { direccion: unique + '-other', inmobiliariaId: agency.id } });
            const otherContract = await prisma.contrato.create({ data: { propiedadId: otherProperty.id, inmobiliariaId: agency.id, fechaInicio: new Date('2026-01-01'), fechaFin: new Date('2027-12-31'), montoAlquiler: 1, montoHonorarios: 0 } });
            const foreign = await prisma.liquidacion.create({ data: { contratoId: otherContract.id, inmobiliariaId: agency.id, periodo: new Date('2026-10-01') } });
            const a = await account(foreign.id);
            assert.equal((await request('/pagos', 'POST', { contratoId: contract.id, aplicacion: 'ALQUILER_ACUMULADO', hastaLiquidacionId: foreign.id, huellaCuenta: a.huella, monto: 1, metodoPago: 'EFECTIVO' })).status, 409);
        });
        await t.test('cobra otros conceptos sin sumarlos al alquiler y valida la parte imputada', async () => {
            const a = await account(september.id);
            const bad = await request('/pagos', 'POST', { contratoId: contract.id, liquidacionId: september.id, monto: 500000, montoAlquiler: 1, moneda: 'ARS', fechaPago: '2026-11-01', metodoPago: 'EFECTIVO' });
            assert.equal(bad.status, 409);
            await ok('/pagos', 'POST', { contratoId: contract.id, liquidacionId: september.id, monto: 500000, montoAlquiler: 0, moneda: 'ARS', fechaPago: '2026-11-01', metodoPago: 'EFECTIVO' });
            const updated = await account(september.id);
            assert.equal(updated.totalPendiente, 0); assert.equal(updated.periodos[0].cobrado, a.periodos[0].cobrado);
            const stored = await prisma.liquidacion.findUniqueOrThrow({ where: { id: september.id } }); assert.equal(stored.estadoCobroInquilino, 'COBRADO');
        });
    } finally { await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); }
});
