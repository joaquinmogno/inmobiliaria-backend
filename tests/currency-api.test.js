require('./financial-request-fixture');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-for-currency-api-suite';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const fs = require('node:fs');
const path = require('node:path');

const { prisma } = require('../dist/prisma');
const { auditService } = require('../dist/services/audit.service');
const permissionsService = require('../dist/services/permissions.service');
const { SESSION_COOKIE, CSRF_COOKIE, sha256 } = require('../dist/services/security.service');
const contratosRoutes = require('../dist/routes/contratos.routes').default;
const liquidacionesRoutes = require('../dist/routes/liquidaciones.routes').default;
const pagosRoutes = require('../dist/routes/pagos.routes').default;
const cajaRoutes = require('../dist/routes/cajachica.routes').default;

const createdContracts = [];
const createdLiquidaciones = [];
const createdMovimientos = [];
const createdPagos = [];
const createdCaja = [];
const createdCuotas = [];
const createdComprobantes = [];
const createdCajaAttachments = [];

const SESSION_TOKEN = 'currency-session-token';
const CSRF_TOKEN = 'currency-csrf-token';

async function request(app, path, options = {}) {
  const response = await fetch(`http://127.0.0.1:${app.address.port}${path}`, {
    ...options,
    headers: {
      Cookie: `${SESSION_COOKIE}=${SESSION_TOKEN}; ${CSRF_COOKIE}=${CSRF_TOKEN}`,
      'X-CSRF-Token': CSRF_TOKEN,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
  };
}

async function multipartRequest(app, path, formData) {
  const response = await fetch(`http://127.0.0.1:${app.address.port}${path}`, {
    method: 'POST',
    headers: {
      Cookie: `${SESSION_COOKIE}=${SESSION_TOKEN}; ${CSRF_COOKIE}=${CSRF_TOKEN}`,
      'X-CSRF-Token': CSRF_TOKEN,
    },
    body: formData,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function withServer(run) {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/contratos', contratosRoutes);
  app.use('/api/liquidaciones', liquidacionesRoutes);
  app.use('/api/pagos', pagosRoutes);
  app.use('/api/caja-chica', cajaRoutes);

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });

  try {
    await run({ address: server.address() });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function resetState() {
  createdContracts.length = 0;
  createdLiquidaciones.length = 0;
  createdMovimientos.length = 0;
  createdPagos.length = 0;
  createdCaja.length = 0;
  createdCuotas.length = 0;
  createdComprobantes.length = 0;
  createdCajaAttachments.length = 0;
}

function installPrismaMocks() {
  prisma.$executeRaw = async () => 0;
  prisma.anticipoAlquiler = { findFirst: async () => null };
  prisma.operacionFinanciera = { findUnique: async () => null, create: async ({ data }) => data, update: async ({ data }) => data };
  prisma.$queryRaw = async () => [];
  const allPermissions = permissionsService.MODULE_PERMISSIONS.map((clave) => ({ permiso: { clave } }));
  prisma.rolPermiso = { findMany: async () => allPermissions };
  prisma.usuarioPermiso = { findMany: async () => [] };
  prisma.usuarioPermisoDenegado = { findMany: async () => [] };
  // Las pruebas de operaciones financieras usan períodos abiertos por defecto.
  // El cierre se cubre de forma aislada en cash-closing.service.test.js.
  prisma.cierreCaja = { findUnique: async () => null };
  prisma.userSession = {
    findUnique: async ({ where }) => {
      if (where.tokenHash !== sha256(SESSION_TOKEN)) return null;
      return {
        id: 1,
        tokenHash: where.tokenHash,
        csrfTokenHash: sha256(CSRF_TOKEN),
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
        sessionVersion: 0,
        usuario: {
          id: 7001,
          email: 'moneda.test@inmobiliaria.local',
          tipo: 'ADMIN',
          inmobiliariaId: 1,
          activo: true,
          mfaEnabled: true,
          mustChangePassword: false,
          sessionVersion: 0,
          inmobiliaria: { id: 1, activa: true },
        },
      };
    },
    update: async () => undefined,
  };

  prisma.$transaction = async (callback) => {
    const snapshots = [createdLiquidaciones, createdMovimientos, createdCuotas]
      .map(items => items.map(item => ({ ...item, ...(item.plan ? { plan: { ...item.plan } } : {}) })));
    try {
      return await callback(prisma);
    } catch (error) {
      [createdLiquidaciones, createdMovimientos, createdCuotas].forEach((items, index) => {
        items.splice(0, items.length, ...snapshots[index]);
      });
      throw error;
    }
  };

  prisma.propiedad = {
    findFirst: async () => ({ id: 10, direccion: 'Av. Test 123' }),
    create: async ({ data }) => ({ id: 10, ...data }),
    update: async ({ where, data }) => ({ id: where.id, direccion: 'Av. Test 123', ...data }),
    updateMany: async () => ({ count: 1 }),
  };
  prisma.persona = {
    findMany: async ({ where }) => (where.id.in || []).map((id) => ({ id })),
    create: async ({ data }) => ({ id: createdContracts.length + 100, ...data }),
  };
  prisma.contrato = {
    count: async ({ where }) => createdContracts.filter(item => item.propiedadId === where.propiedadId && item.estado === 'ACTIVO').length,
    create: async ({ data }) => {
      const contrato = {
        id: createdContracts.length + 1,
        version: 1,
        ...data,
        moneda: data.moneda || 'ARS',
        requiereActualizacion: data.requiereActualizacion ?? true,
        montoAlquiler: data.montoAlquiler.toString(),
        montoHonorarios: data.montoHonorarios.toString(),
      };
      createdContracts.push(contrato);
      return contrato;
    },
    findFirst: async ({ where }) => {
      const item = createdContracts.find((contract) => contract.id === where.id);
      return item ? {
        fechaInicio: new Date('2026-01-01T00:00:00.000Z'),
        fechaFin: new Date('2027-12-31T00:00:00.000Z'),
        pagaHonorarios: 'INQUILINO',
        administrado: true,
        diaVencimiento: 10,
        porcentajeHonorarios: null,
        montoHonorarios: 0,
        actualizaciones: [],
        ...item,
        estado: item.estado || 'ACTIVO',
        propiedad: item.propiedad || { id: 10, direccion: 'Av. Test 123' },
        inquilinos: item.inquilinos || [{ persona: { id: 101, nombreCompleto: 'Inquilino Test' } }],
        propietarios: item.propietarios || [{ persona: { id: 102, nombreCompleto: 'Propietario Test' } }],
      } : null;
    },
    findUniqueOrThrow: async ({ where }) => {
      const contrato = createdContracts.find((item) => item.id === where.id);
      if (!contrato) throw new Error('Contract not found');
      return contrato;
    },
    updateMany: async ({ where, data }) => {
      const contrato = createdContracts.find((item) => item.id === where.id && item.version === where.version);
      if (!contrato) return { count: 0 };
      const nextData = { ...data };
      if (typeof data.version === 'object') nextData.version = contrato.version + data.version.increment;
      Object.assign(contrato, nextData);
      return { count: 1 };
    },
    update: async ({ where, data }) => {
      const contrato = createdContracts.find((item) => item.id === where.id);
      Object.assign(contrato, data);
      return contrato;
    },
  };
  prisma.liquidacion = {
    count: async ({ where }) => createdLiquidaciones.filter((item) => item.contratoId === where.contratoId).length,
    findFirst: async ({ where, include }) => {
      if (where.id) {
        const item = createdLiquidaciones.find((candidate) => candidate.id === where.id && candidate.inmobiliariaId === where.inmobiliariaId);
        if (!item || !include) return item || null;
        const source = createdContracts.find(contract => contract.id === item.contratoId) || {};
        return {
          ...item,
          fechaCreacion: item.fechaCreacion || new Date('2026-06-01T00:00:00.000Z'),
          fechaConfirmacion: item.fechaConfirmacion || new Date('2026-06-01T00:00:00.000Z'),
          fechaVencimiento: item.fechaVencimiento || new Date('2026-06-10T00:00:00.000Z'),
          montoAlquilerBase: item.montoAlquilerBase || item.netoACobrar,
          montoHonorarios: item.montoHonorarios || 0,
          movimientos: createdMovimientos.filter(movement => movement.liquidacionId === item.id),
          pagos: createdPagos.filter(pago => pago.liquidacionId === item.id && !pago.anuladoEn).map(pago => ({ ...pago, movimientoCaja: createdCaja.find(cash => cash.pagoId === pago.id) || null, imputacionesCuotas: [] })),
          pagosPropietario: [], aplicacionesCredito: [], ajustes: [],
          contrato: {
            id: item.contratoId, fechaInicio: source.fechaInicio || new Date('2026-01-01T00:00:00.000Z'),
            fechaFin: source.fechaFin || new Date('2027-01-01T00:00:00.000Z'), fechaProximaActualizacion: null,
            requiereActualizacion: false, tipoAjuste: null, porcentajeActualizacion: null, pagaHonorarios: item.pagaHonorarios || 'INQUILINO',
            modalidadCobroInquilino: null, modalidadPagoPropietario: null,
            propiedad: { id: 10, direccion: 'Av. Test 123' },
            inquilinos: [{ personaId: 101, esPrincipal: true, persona: { id: 101, nombreCompleto: 'Inquilino Test' } }],
            propietarios: [{ personaId: 102, esPrincipal: true, persona: { id: 102, nombreCompleto: 'Propietario Test' } }]
          }
        };
      }
      if (where.contratoId && where.periodo) return createdLiquidaciones.find((item) => item.contratoId === where.contratoId) || null;
      return null;
    },
    findUniqueOrThrow: async ({ where }) => {
      const liquidacion = createdLiquidaciones.find((item) => item.id === where.id);
      if (!liquidacion) throw new Error('Liquidation not found');
      return liquidacion;
    },
    findUnique: async ({ where }) => {
      const liquidacion = createdLiquidaciones.find((item) => item.id === where.id);
      return liquidacion ? {
        ...liquidacion,
        pagos: createdPagos.filter((pago) => pago.liquidacionId === liquidacion.id && !pago.anuladoEn),
        aplicacionesCredito: [],
      } : null;
    },
    findMany: async ({ where }) => createdLiquidaciones
      .filter((item) => item.contratoId === where.contratoId && item.inmobiliariaId === where.inmobiliariaId && item.estado === where.estado)
      .map((item) => ({
        ...item,
        version: item.version || 1,
        montoAlquilerBase: item.montoAlquilerBase || item.netoACobrar,
        montoHonorarios: item.montoHonorarios || 0,
        movimientos: createdMovimientos.filter(movement => movement.liquidacionId === item.id),
        aplicacionesCredito: [], ajustes: [], anticipoAlquiler: null,
        pagos: createdPagos.filter((pago) => pago.liquidacionId === item.id).map(pago => ({ ...pago, imputacionesCuotas: [] })),
        contrato: {
          propiedad: { direccion: 'Av. Test 123' },
        },
      })),
    create: async ({ data }) => {
      const liquidacion = {
        id: createdLiquidaciones.length + 1,
        ...data,
        moneda: data.moneda || 'ARS',
        totalIngresos: 0,
        totalDescuentos: 0,
        netoACobrar: 0,
        montoPropietario: 0,
        pagaHonorarios: data.pagaHonorarios || 'INQUILINO',
        movimientos: [],
      };
      createdLiquidaciones.push(liquidacion);
      return liquidacion;
    },
    update: async ({ where, data }) => {
      const liquidacion = createdLiquidaciones.find((item) => item.id === where.id);
      Object.assign(liquidacion, data);
      return liquidacion;
    },
    updateMany: async ({ where, data }) => {
      const liquidacion = createdLiquidaciones.find((item) => item.id === where.id && (!where.estado || item.estado === where.estado) && (!where.version || item.version === where.version));
      if (!liquidacion) return { count: 0 };
      const nextData = { ...data };
      if (typeof data.version === 'object') nextData.version = (liquidacion.version || 1) + data.version.increment;
      Object.assign(liquidacion, nextData);
      return { count: 1 };
    },
    aggregate: async () => ({ _sum: { netoACobrar: 0 } }),
  };
  prisma.movimiento = {
    findMany: async ({ where }) => createdMovimientos.filter((item) => item.liquidacionId === where.liquidacionId),
    create: async ({ data }) => {
      const movimiento = { id: createdMovimientos.length + 1, ...data };
      createdMovimientos.push(movimiento);
      return movimiento;
    },
  };
  prisma.cuotaPlan = {
    findUnique: async () => null,
    findFirst: async ({ where }) => createdCuotas.find(item =>
      item.id === where.id && item.estado === where.estado && item.liquidacionId === null && item.movimientoId === null
    ) || null,
    findMany: async ({ where }) => createdCuotas.filter(item => item.liquidacionId === where.liquidacionId),
    updateMany: async ({ where, data }) => {
      if (where.id?.in) {
        const cuotas = createdCuotas.filter(item => where.id.in.includes(item.id) && (!where.estado?.in || where.estado.in.includes(item.estado)));
        cuotas.forEach(cuota => Object.assign(cuota, data));
        return { count: cuotas.length };
      }
      const cuota = createdCuotas.find(item =>
        item.id === where.id && item.estado === where.estado && item.liquidacionId === null && item.movimientoId === null
      );
      if (!cuota) return { count: 0 };
      Object.assign(cuota, data);
      return { count: 1 };
    },
    update: async ({ where, data }) => {
      const cuota = createdCuotas.find(item => item.id === where.id);
      if (cuota) Object.assign(cuota, data);
      return cuota || data;
    },
  };
  prisma.pago = {
    count: async ({ where }) => createdPagos.filter((item) => item.contratoId === where.contratoId).length,
    create: async ({ data }) => {
      const pago = { id: createdPagos.length + 1, ...data };
      createdPagos.push(pago);
      return pago;
    },
    findMany: async ({ where }) => createdPagos
      .filter((item) => where.id?.in?.includes(item.id))
      .map((item) => ({
        ...item,
        liquidacion: {
          id: item.liquidacionId,
          periodo: new Date('2026-06-01T00:00:00.000Z'),
          contrato: {
            propiedad: { direccion: 'Av. Test 123' },
            inquilinos: [{ persona: { nombreCompleto: 'Inquilino Test' } }],
          },
        },
      })),
  };
  prisma.movimientoCaja = {
    count: async ({ where }) => where?.contratoId
      ? createdCaja.filter((item) => item.contratoId === where.contratoId).length
      : createdCaja.length,
    create: async ({ data }) => {
      const movimiento = { id: createdCaja.length + 1, ...data };
      createdCaja.push(movimiento);
      return movimiento;
    },
    findFirst: async ({ where }) => createdCaja.find(item =>
      item.id === where.id && item.inmobiliariaId === where.inmobiliariaId && (!where.anuladoEn || item.anuladoEn === null)
    ) || null,
    aggregate: async ({ where }) => {
      const sum = createdCaja
        .filter((item) => {
          if (where.inmobiliariaId && item.inmobiliariaId !== where.inmobiliariaId) return false;
          if (where.tipo && item.tipo !== where.tipo) return false;
          if (where.moneda && item.moneda !== where.moneda) return false;
          return true;
        })
        .reduce((acc, item) => acc + Number(item.monto), 0);
      return { _sum: { monto: sum } };
    },
    findMany: async () => createdCaja,
  };
  prisma.adjuntoMovimientoCaja = {
    create: async ({ data }) => {
      const attachment = { id: createdCajaAttachments.length + 1, ...data };
      createdCajaAttachments.push(attachment);
      return attachment;
    },
  };
  prisma.planCuotas = {
    count: async ({ where }) => createdLiquidaciones.some((item) => item.contratoId === where.contratoId) ? 0 : 0,
    findMany: async () => [],
  };
  prisma.comprobanteLiquidacion = {
    findFirst: async ({ where }) => createdComprobantes.filter(item => item.liquidacionId === where.liquidacionId).at(-1) || null,
    create: async ({ data }) => { const item = { id: createdComprobantes.length + 1, ...data }; createdComprobantes.push(item); return item; }
  };

  auditService.log = async () => ({ id: 1 });
  auditService.history = async () => [];
}

function contractPayload(moneda) {
  return {
    fechaInicio: '2026-01-01',
    fechaFin: '2027-01-01',
    fechaActualizacion: '2026-07-01',
    propiedadId: 10,
    propietarioIds: [1],
    inquilinoIds: [2],
    montoAlquiler: 1000,
    montoHonorarios: 100,
    moneda,
    administrado: true,
  };
}

test.beforeEach(() => {
  resetState();
  installPrismaMocks();
});

test('API currency: creates ARS contracts by default', async () => {
  await withServer(async (app) => {
    const response = await request(app, '/api/contratos', {
      method: 'POST',
      body: JSON.stringify(contractPayload(undefined)),
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.moneda, 'ARS');
  });
});

test('API currency: creates USD contracts', async () => {
  await withServer(async (app) => {
    const response = await request(app, '/api/contratos', {
      method: 'POST',
      body: JSON.stringify(contractPayload('USD')),
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.moneda, 'USD');
  });
});

test('API contracts: registers an initial fee in its own currency', async () => {
  await withServer(async (app) => {
    const response = await request(app, '/api/contratos', {
      method: 'POST',
      body: JSON.stringify({
        ...contractPayload('ARS'),
        honorarioInicial: 1000,
        monedaHonorarioInicial: 'USD',
        honorarioInicialMetodoPago: 'EFECTIVO'
      }),
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.moneda, 'ARS');
    assert.equal(createdCaja.length, 1);
    assert.equal(createdCaja[0].moneda, 'USD');
    assert.equal(Number(createdCaja[0].monto), 1000);
  });
});

test('API contracts: can skip scheduled rent updates for USD contracts', async () => {
  await withServer(async (app) => {
    const payload = contractPayload('USD');
    delete payload.fechaActualizacion;
    payload.requiereActualizacion = false;
    payload.tipoAjuste = 'Sin ajuste';
    payload.porcentajeActualizacion = 10;

    const response = await request(app, '/api/contratos', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.moneda, 'USD');
    assert.equal(response.body.requiereActualizacion, false);
    assert.equal(response.body.fechaProximaActualizacion, null);
    assert.equal(response.body.tipoAjuste, null);
    assert.equal(response.body.porcentajeActualizacion, null);
  });
});

test('API contracts: disabling scheduled updates clears update fields', async () => {
  createdContracts.push({
    id: 1,
    version: 1,
    inmobiliariaId: 1,
    moneda: 'USD',
    montoAlquiler: 1000,
    requiereActualizacion: true,
    fechaProximaActualizacion: new Date('2026-07-01T00:00:00.000Z'),
    porcentajeActualizacion: 10,
    tipoAjuste: 'IPC',
  });

  await withServer(async (app) => {
    const response = await request(app, '/api/contratos/1', {
      method: 'PUT',
      body: JSON.stringify({ requiereActualizacion: false, version: 1 }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.requiereActualizacion, false);
    assert.equal(response.body.fechaProximaActualizacion, null);
    assert.equal(response.body.tipoAjuste, null);
    assert.equal(response.body.porcentajeActualizacion, null);
  });
});

test('API currency: liquidations inherit contract currency and initial movement currency', async () => {
  createdContracts.push({ id: 1, inmobiliariaId: 1, moneda: 'USD', montoAlquiler: 1500 });

  await withServer(async (app) => {
    const response = await request(app, '/api/liquidaciones', {
      method: 'POST',
      body: JSON.stringify({ contratoId: 1, periodo: '2026-06-01', montoHonorarios: 0 }),
    });

    assert.equal(response.status, 201);
    assert.equal(createdLiquidaciones[0].moneda, 'USD');
    assert.equal(createdMovimientos[0].moneda, 'USD');
  });
});

test('API liquidations: a claimed installment cannot be reused and the failed transaction rolls back', async () => {
  createdContracts.push({ id: 1, inmobiliariaId: 1, moneda: 'ARS', montoAlquiler: 1500 });
  createdCuotas.push({
    id: 10,
    estado: 'PENDIENTE',
    liquidacionId: null,
    movimientoId: null,
    monto: 200,
    moneda: 'ARS',
    numeroCuota: 1,
    fechaVencimiento: new Date('2026-06-01T00:00:00.000Z'),
    plan: { contratoId: 1, inmobiliariaId: 1, moneda: 'ARS', tipoMovimiento: 'DESCUENTO', concepto: 'Arreglo', esParaInmobiliaria: false }
  });

  await withServer(async (app) => {
    const first = await request(app, '/api/liquidaciones', {
      method: 'POST',
      body: JSON.stringify({ contratoId: 1, periodo: '2026-06-01', montoHonorarios: 0, cuotasIds: [10] }),
    });
    const second = await request(app, '/api/liquidaciones', {
      method: 'POST',
      body: JSON.stringify({ contratoId: 1, periodo: '2026-07-01', montoHonorarios: 0, cuotasIds: [10] }),
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 409);
    assert.equal(createdLiquidaciones.length, 1);
    assert.equal(createdCuotas[0].liquidacionId, 1);
    assert.ok(createdCuotas[0].movimientoId);
  });
});

test('API currency: payment currency must match pending liquidation currency', async () => {
  createdContracts.push({ id: 1, inmobiliariaId: 1, moneda: 'USD', montoAlquiler: 1500 });
  createdLiquidaciones.push({
    id: 1,
    contratoId: 1,
    inmobiliariaId: 1,
    moneda: 'USD',
    estado: 'CONFIRMADA', estadoCobroInquilino: 'PENDIENTE', estadoPagoPropietario: 'PENDIENTE',
    netoACobrar: 1500,
    periodo: new Date('2026-06-01T00:00:00.000Z'),
  });

  await withServer(async (app) => {
    const originalConsoleError = console.error;
    console.error = () => {};
    let response;
    try {
      response = await request(app, '/api/pagos', {
        method: 'POST',
        body: JSON.stringify({ contratoId: 1, monto: 500, moneda: 'ARS', metodoPago: 'EFECTIVO' }),
      });
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(response.status, 400);
    assert.match(response.body.message, /USD/);
    assert.match(response.body.message, /mezclar monedas/);
  });
});

test('API payments: a partial payment creates its cash income immediately', async () => {
  createdContracts.push({ id: 1, inmobiliariaId: 1, moneda: 'ARS', montoAlquiler: 1500 });
  createdLiquidaciones.push({
    id: 1, contratoId: 1, inmobiliariaId: 1, moneda: 'ARS', estado: 'CONFIRMADA', estadoCobroInquilino: 'PENDIENTE', estadoPagoPropietario: 'PENDIENTE',
    netoACobrar: 1500, periodo: new Date('2026-06-01T00:00:00.000Z'),
  });

  await withServer(async (app) => {
    const response = await request(app, '/api/pagos', {
      method: 'POST',
      body: JSON.stringify({ contratoId: 1, monto: 500, moneda: 'ARS', metodoPago: 'EFECTIVO', fechaPago: '2026-06-10' }),
    });
    assert.equal(response.status, 201);
    assert.equal(createdPagos.length, 1);
    assert.equal(Number(createdPagos[0].monto), 500);
    assert.equal(createdCaja.length, 1);
    assert.equal(Number(createdCaja[0].monto), 500);
    assert.equal(createdLiquidaciones[0].estadoCobroInquilino, 'PARCIAL');
  });
});

test('API payments: rejects overpayments without creating payments or cash movements', async () => {
  createdContracts.push({ id: 1, inmobiliariaId: 1, moneda: 'ARS', montoAlquiler: 1500 });
  createdLiquidaciones.push({
    id: 1, contratoId: 1, inmobiliariaId: 1, moneda: 'ARS', estado: 'CONFIRMADA', estadoCobroInquilino: 'PENDIENTE', estadoPagoPropietario: 'PENDIENTE',
    netoACobrar: 1500, periodo: new Date('2026-06-01T00:00:00.000Z'),
  });

  await withServer(async (app) => {
    const response = await request(app, '/api/pagos', {
      method: 'POST',
      body: JSON.stringify({ contratoId: 1, monto: 1501, moneda: 'ARS', metodoPago: 'EFECTIVO' }),
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'PAYMENT_EXCEEDS_DEBT');
    assert.equal(createdPagos.length, 0);
    assert.equal(createdCaja.length, 0);
  });
});

test('API currency: cashbox manual movements keep separate currencies', async () => {
  await withServer(async (app) => {
    const ars = await request(app, '/api/caja-chica', {
      method: 'POST',
      body: JSON.stringify({ tipo: 'INGRESO', concepto: 'Ingreso ARS', monto: 1000, moneda: 'ARS', fecha: '2026-06-10' }),
    });
    const usd = await request(app, '/api/caja-chica', {
      method: 'POST',
      body: JSON.stringify({ tipo: 'EGRESO', concepto: 'Egreso USD', monto: 50, moneda: 'USD', fecha: '2026-06-10' }),
    });

    assert.equal(ars.status, 201);
    assert.equal(usd.status, 201);
    assert.equal(createdCaja[0].moneda, 'ARS');
    assert.equal(createdCaja[1].moneda, 'USD');
  });
});

test('API cash movements: stores supporting documents on creation and afterwards', async () => {
  const uploadedPaths = [];
  try {
    await withServer(async (app) => {
      const createForm = new FormData();
      createForm.append('tipo', 'EGRESO');
      createForm.append('concepto', 'Pinturería');
      createForm.append('monto', '350000');
      createForm.append('moneda', 'ARS');
      createForm.append('fecha', '2026-06-10');
      createForm.append('metodoPago', 'EFECTIVO');
      createForm.append('comprobantes', new Blob(['%PDF-1.7\nFactura de prueba'], { type: 'application/pdf' }), 'factura-pintureria.pdf');

      const created = await multipartRequest(app, '/api/caja-chica', createForm);
      assert.equal(created.status, 201);
      assert.equal(createdCaja.length, 1);
      assert.equal(createdCaja[0].adjuntos.create.length, 1);
      assert.equal(createdCaja[0].adjuntos.create[0].nombreArchivo, 'factura-pintureria.pdf');
      uploadedPaths.push(createdCaja[0].adjuntos.create[0].rutaArchivo);

      const laterProof = new FormData();
      laterProof.append('comprobantes', new Blob(['%PDF-1.7\nTransferencia de prueba'], { type: 'application/pdf' }), 'transferencia.pdf');
      const attached = await multipartRequest(app, '/api/caja-chica/1/comprobantes', laterProof);

      assert.equal(attached.status, 201);
      assert.equal(attached.body.data.length, 1);
      assert.equal(createdCajaAttachments[0].nombreArchivo, 'transferencia.pdf');
      uploadedPaths.push(createdCajaAttachments[0].rutaArchivo);
    });

    uploadedPaths.forEach(relativePath => assert.equal(fs.existsSync(path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '../uploads'), relativePath)), true));
  } finally {
    uploadedPaths.forEach(relativePath => fs.rmSync(path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '../uploads'), relativePath), { force: true }));
  }
});

test('API currency: contract currency change is rejected when financial operations exist', async () => {
  createdContracts.push({ id: 1, version: 1, inmobiliariaId: 1, moneda: 'ARS', montoAlquiler: 1000 });
  createdLiquidaciones.push({ id: 1, contratoId: 1, inmobiliariaId: 1, moneda: 'ARS' });

  await withServer(async (app) => {
    const response = await request(app, '/api/contratos/1', {
      method: 'PUT',
      body: JSON.stringify({ moneda: 'USD', version: 1 }),
    });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /No se puede cambiar la moneda/);
  });
});

test('API cash movements: persists exact cents in ARS/USD and rejects invalid amounts before writing', async () => {
  await withServer(async (app) => {
    for (const moneda of ['ARS', 'USD']) {
      const form = new FormData();
      Object.entries({ tipo: 'INGRESO', concepto: 'Centavos', monto: '1000.50', moneda, fecha: '2026-06-10', metodoPago: 'EFECTIVO' }).forEach(([key, value]) => form.append(key, value));
      const response = await multipartRequest(app, '/api/caja-chica', form);
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.equal(createdCaja.at(-1).monto.toString(), '1000.5');
      assert.equal(createdCaja.at(-1).moneda, moneda);
    }
    for (const monto of ['1000,50', '1.000,50', '1000.501', 0, -1, 100000000, true]) {
      const result = await request(app, '/api/caja-chica', { method: 'POST', body: JSON.stringify({ tipo: 'INGRESO', concepto: 'Inválido', monto, moneda: 'ARS', fecha: '2026-06-10' }) });
      assert.equal(result.status, 400, JSON.stringify(result.body));
    }
    assert.equal(createdCaja.length, 2);
  });
});
