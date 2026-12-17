const test = require('node:test');
const assert = require('node:assert/strict');
const { prisma } = require('../dist/prisma');
const ExcelJS = require('exceljs');
const bcrypt = require('bcrypt');

const apiBase = process.env.INTEGRATION_API_URL || 'http://127.0.0.1:3100/api';

test('Gestión financiera filtra días civiles y conserva filtros, paginación y correcciones', async t => {
    const login = await fetch(`${apiBase}/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin.integration@example.com', password: 'ProdTest!2026_Strong' })
    });
    assert.equal(login.status, 200);
    const cookies = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const { user } = await login.json();
    const agency = await prisma.inmobiliaria.findFirstOrThrow();
    const marker = `cash-day-${Date.now()}`;
    const createdIds = [];
    let reversalId;
    let deniedUserId;
    let deniedRoleId;
    const create = async (fecha, fields = {}) => {
        const movement = await prisma.movimientoCaja.create({ data: {
            inmobiliariaId: agency.id, creadoPorId: user.id,
            concepto: marker, monto: '10.50', moneda: 'ARS', tipo: 'INGRESO',
            cuenta: 'CAJA', metodoPago: 'EFECTIVO', fecha: new Date(`${fecha}T00:00:00.000Z`), ...fields
        } });
        createdIds.push(movement.id);
        return movement;
    };
    const get = async (query) => {
        const response = await fetch(`${apiBase}/cajachica?search=${marker}&${query}`, { headers: { cookie: cookies } });
        return { status: response.status, body: await response.json() };
    };

    try {
        await create('2026-12-13');
        const first = await create('2026-12-14');
        const second = await create('2026-12-14');
        const outgoing = await create('2026-12-14', { tipo: 'EGRESO' });
        await create('2026-12-15');
        const yearEnd = await create('2025-12-31');
        await create('2026-01-01');
        const leapDay = await create('2024-02-29');
        await create('2024-03-01');
        const original = await create('2026-11-30', { anuladoEn: new Date(), motivoAnulacion: 'Prueba de corrección' });
        const reversal = await create('2026-12-14', { tipo: 'EGRESO', reversionDeId: original.id });
        reversalId = reversal.id;

        await t.test('incluye el día completo sin traer el anterior ni el siguiente', async () => {
            const result = await get('mes=12&anio=2026&dia=14');
            assert.equal(result.status, 200);
            assert.deepEqual(result.body.data.map(row => row.id), [reversal.id, outgoing.id, second.id, first.id]);
            assert.equal(result.body.meta.total, 4);
            assert.ok(result.body.data.every(row => row.fecha === '2026-12-14T00:00:00.000Z'));
            const monthly = await get('mes=12&anio=2026');
            assert.equal(monthly.body.meta.total, 6);
        });
        await t.test('combina día, tipo y cuenta antes de paginar', async () => {
            const result = await get('mes=12&anio=2026&dia=14&tipo=INGRESO&cuenta=CAJA&limit=1&page=2');
            assert.equal(result.status, 200);
            assert.deepEqual(result.body.data.map(row => row.id), [first.id]);
            assert.deepEqual(result.body.meta, { total: 2, page: 2, limit: 1, totalPages: 2 });
            const empty = await get('mes=12&anio=2026&dia=14&cuenta=BANCO');
            assert.equal(empty.body.meta.total, 0);
            assert.deepEqual(empty.body.data, []);
        });
        await t.test('resuelve fin de año y febrero bisiesto', async () => {
            const end = await get('mes=12&anio=2025&dia=31');
            assert.equal(end.status, 200);
            assert.deepEqual(end.body.data.map(row => row.id), [yearEnd.id]);
            const leap = await get('mes=2&anio=2024&dia=29');
            assert.equal(leap.status, 200);
            assert.deepEqual(leap.body.data.map(row => row.id), [leapDay.id]);
        });
        await t.test('rechaza días inexistentes y filtros incompletos con 400', async () => {
            for (const query of [
                'mes=2&anio=2026&dia=29', 'mes=4&anio=2026&dia=31',
                'mes=12&anio=2026&dia=0', 'mes=12&anio=2026&dia=32',
                'mes=12&anio=2026&dia=1.5', 'mes=12&anio=2026&dia=14foo',
                'mes=12&anio=2026&dia=14&dia=15', 'dia=14', 'mes=12&dia=14',
                'mes=13&anio=2026', 'mes=12&anio=2026foo'
            ]) {
                const result = await get(query);
                assert.equal(result.status, 400, query);
                assert.equal(result.body.code, 'INVALID_CASH_MOVEMENT_DATE_FILTER', query);
            }
        });
        await t.test('una corrección conserva el par completo cuando sólo un asiento está en el día', async () => {
            for (const query of ['mes=12&anio=2026&dia=14', 'mes=11&anio=2026&dia=30']) {
                const result = await get(`${query}&estado=REVERSIONES&limit=1`);
                assert.equal(result.status, 200);
                assert.deepEqual(result.body.data.map(row => row.id), [reversal.id, original.id]);
                assert.equal(result.body.meta.total, 1);
            }
            const empty = await get('mes=12&anio=2026&dia=13&estado=REVERSIONES');
            assert.equal(empty.body.meta.total, 0);
        });
        await t.test('Excel y PDF exportan toda la selección por día, con los mismos filtros y sin paginación', async () => {
            for (let index = 0; index < 25; index++) await create('2026-12-14');
            const query = 'mes=12&anio=2026&dia=14&tipo=INGRESO&cuenta=CAJA';
            const list = await get(`${query}&limit=100`);
            assert.equal(list.body.meta.total, 27);
            for (const format of ['excel', 'pdf']) {
                const response = await fetch(`${apiBase}/cajachica/reportes/${format}?search=${marker}&${query}&page=2&limit=1`, { headers: { cookie: cookies } });
                assert.equal(response.status, 200);
                assert.match(response.headers.get('content-disposition'), /gestion-financiera-2026-12-14/);
                assert.equal(response.headers.get('cache-control'), 'private, no-store');
                const buffer = Buffer.from(await response.arrayBuffer());
                if (format === 'pdf') {
                    assert.match(response.headers.get('content-type'), /application\/pdf/);
                    assert.equal(buffer.subarray(0, 5).toString(), '%PDF-');
                } else {
                    const book = new ExcelJS.Workbook();
                    await book.xlsx.load(buffer);
                    const sheet = book.getWorksheet('Movimientos');
                    const ids = [];
                    sheet.eachRow((row, number) => { if (number > 5) ids.push(row.getCell(1).value); });
                    assert.deepEqual(ids, list.body.data.map(row => row.id));
                    assert.match(sheet.getCell('A2').value, /Día: 14\/12\/2026.*Ingresos.*Caja/);
                    assert.equal(book.getWorksheet('Resumen').getCell('B4').value, 283.5);
                    assert.equal(book.getWorksheet('Resumen').getCell('C4').value, 0);
                }
            }
            const invalid = await fetch(`${apiBase}/cajachica/reportes/pdf?mes=2&anio=2026&dia=31`, { headers: { cookie: cookies } });
            assert.equal(invalid.status, 400);
            assert.equal((await invalid.json()).code, 'INVALID_CASH_MOVEMENT_DATE_FILTER');
        });
        await t.test('el reporte de correcciones conserva el par y excluye los anulados de los totales', async () => {
            const response = await fetch(`${apiBase}/cajachica/reportes/excel?search=${marker}&mes=12&anio=2026&dia=14&estado=REVERSIONES`, { headers: { cookie: cookies } });
            assert.equal(response.status, 200);
            const book = new ExcelJS.Workbook();
            await book.xlsx.load(Buffer.from(await response.arrayBuffer()));
            const sheet = book.getWorksheet('Movimientos');
            assert.equal(sheet.rowCount, 7);
            assert.deepEqual([sheet.getCell('A6').value, sheet.getCell('A7').value], [reversal.id, original.id]);
            assert.equal(sheet.getCell('B7').value.toISOString().slice(0, 10), '2026-11-30');
            assert.equal(book.getWorksheet('Resumen').getCell('D4').value, 0);
        });
        await t.test('descargar reportes exige sesión y permiso de ver caja', async () => {
            deniedRoleId = (await prisma.rol.create({ data: { nombre: marker, inmobiliariaId: agency.id } })).id;
            const password = 'UserWithoutCash!2026_Strong';
            deniedUserId = (await prisma.usuario.create({ data: {
                nombreCompleto: 'Sin acceso a caja', email: `${marker}@example.com`,
                password: await bcrypt.hash(password, 10), tipo: 'USUARIO', inmobiliariaId: agency.id, rolId: deniedRoleId
            } })).id;
            const login = await fetch(`${apiBase}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `${marker}@example.com`, password }) });
            assert.equal(login.status, 200);
            const deniedCookies = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
            for (const format of ['excel', 'pdf']) {
                const endpoint = `${apiBase}/cajachica/reportes/${format}?mes=12&anio=2026`;
                assert.equal((await fetch(endpoint)).status, 401);
                assert.equal((await fetch(endpoint, { headers: { cookie: deniedCookies } })).status, 403);
            }
        });
    } finally {
        if (reversalId) await prisma.movimientoCaja.delete({ where: { id: reversalId } });
        await prisma.movimientoCaja.deleteMany({ where: { id: { in: createdIds } } });
        if (deniedUserId) {
            await prisma.userSession.deleteMany({ where: { usuarioId: deniedUserId } });
            await prisma.auditLog.deleteMany({ where: { usuarioId: deniedUserId } });
            await prisma.usuario.delete({ where: { id: deniedUserId } });
        }
        if (deniedRoleId) await prisma.rol.delete({ where: { id: deniedRoleId } });
        await prisma.$disconnect();
    }
});
