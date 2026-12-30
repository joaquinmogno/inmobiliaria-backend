import { cancelPendingSubmission, submissionStatus } from '../services/submission-recovery.service';
import { financialError, submissionOperation } from '../services/financial-operation.service';
import { outgoingPaymentMethodSchema, optionalCardId, resolvePaymentCard } from '../services/credit-card.service';
import { Router } from 'express';
import { createMovementReceiptRouter } from './movement-receipt.routes';
import { prisma } from '../prisma';
import { authenticateToken, AuthRequest, requireRecentAuthentication } from '../middlewares/auth.middleware';
import { TipoMovimiento, MetodoPago, CuentaCaja, Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { validateBody, requiredText, positiveMoney, moneyAmount, dateOnlyString, optionalText, idParamSchema } from '../middlewares/validation.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { userHasPermission } from '../services/permissions.service';
import { copyCashMovement, personalCopySelect } from '../services/cash-personal-copy.service';
import { z } from 'zod';
import { auditService } from '../services/audit.service';
import { cached, invalidatePerformanceCache } from '../services/performance-cache.service';
import { argentinaTodayAsDate, argentinaYearMonth, assertOperationalDateIsNotFuture, parseDateOnly } from '../utils/argentina-date';
import { withPagination } from '../middlewares/pagination.middleware';
import { assertCashPeriodOpen, closeCashPeriod, monthStart, prepareCashCorrection, reopenCashPeriod } from '../services/cash-closing.service';
import { getCashLedgerReport, getMonthlyReportPeriod } from '../services/financial-reporting.service';
import { cleanupFailedUpload, commitUploadedFile, removeUploadedFile, upload, validateUploadedFilesContent } from '../middlewares/upload.middleware';

import { AppError } from '../errors/app-error';
import { cashMovementSelection, cashCorrectionIds, groupCashCorrections } from '../services/cash-movements.service';
import { buildCashExcel, buildCashPdf, cashReportFilterLabel, cashReportInclude } from '../services/cash-movements-report.service';

const router = Router();
router.use('/:id/recibos', authenticateToken, createMovementReceiptRouter('CAJA', { view: 'caja_chica.ver', issue: ['caja_chica.crear'] }));

for (const destino of ['TEODORO', 'DANIEL'] as const) {
    const slug = destino === 'TEODORO' ? 'teodoro' : 'daniel';
    router.post(`/:id/duplicar/${slug}`, authenticateToken, requirePermission('caja_chica.ver'),
        requirePermission(`${slug}.ver`), requirePermission(`${slug}.crear`),
        validateBody(z.object({}).strict()), async (req, res) => {
            const parsed = idParamSchema.safeParse(req.params.id);
            if (!parsed.success) return res.status(400).json({ message: 'Movimiento inválido' });
            const user = (req as AuthRequest).user!;
            const result = await copyCashMovement({ movimientoId: parsed.data, inmobiliariaId: user.inmobiliariaId, usuarioId: user.id, destino });
            res.status(result.creada ? 201 : 200).json(result);
        });
}

const movimientoCajaSchema = z.object({
    tipo: z.enum(['INGRESO', 'DESCUENTO', 'EGRESO']),
    concepto: requiredText('El concepto', 255),
    monto: positiveMoney('El monto'),
    moneda: z.enum(['ARS', 'USD']).optional().default('ARS'),
    fecha: dateOnlyString('La fecha'),
    metodoPago: outgoingPaymentMethodSchema.optional().default('EFECTIVO'),
    tarjetaId: optionalCardId,
    cuentaBancariaId: z.coerce.number().int().positive().optional(),
    observaciones: optionalText(1000)
}).refine(data => data.metodoPago !== 'TARJETA_CREDITO' || data.tipo === 'EGRESO', { path: ['metodoPago'], message: 'Las tarjetas propias sólo se utilizan para egresos.' });

const transferenciaInternaSchema = z.object({
    fecha: dateOnlyString('La fecha'),
    moneda: z.enum(['ARS', 'USD']),
    monto: positiveMoney('El monto'),
    cuentaOrigenId: z.coerce.number().int().positive('La cuenta de origen es inválida'),
    cuentaDestinoId: z.coerce.number().int().positive('La cuenta de destino es inválida'),
    concepto: requiredText('El concepto', 255),
    observaciones: optionalText(1000)
}).refine(data => data.cuentaOrigenId !== data.cuentaDestinoId, {
    path: ['cuentaDestinoId'],
    message: 'La cuenta de destino debe ser distinta de la cuenta de origen'
});

const anulacionSchema = z.object({
    motivo: requiredText('El motivo de anulación', 1000).min(5, 'El motivo debe tener al menos 5 caracteres')
});

// Obtener movimientos de caja con filtros y paginación
router.get('/', authenticateToken, requirePermission('caja_chica.ver'), withPagination(50), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { cuenta, tarjetaId } = req.query;

    const { page: pageNum, limit: limitNum, skip } = res.locals.pagination;

    try {
        const { where: whereClause, isReversalsFilter } = cashMovementSelection(inmobiliariaId, req.query);

        const user = (req as AuthRequest).user!;
        const visibleScopes = (await Promise.all((['TEODORO', 'DANIEL'] as const).map(async ambito =>
            await userHasPermission(user.id, user.tipo, ambito === 'TEODORO' ? 'teodoro.ver' : 'daniel.ver') ? ambito : null
        ))).filter((ambito): ambito is 'TEODORO' | 'DANIEL' => ambito !== null);
        const includeRelations = {
            copiasPersonales: { where: { inmobiliariaId, ambito: { in: visibleScopes } }, select: personalCopySelect },
            cuentaBancaria: { select: { id: true, banco: true, nombre: true, moneda: true } },
            transferenciaInterna: { select: { id: true, concepto: true } },
            adjuntos: { select: { id: true, rutaArchivo: true, nombreArchivo: true, fechaCreacion: true } },
            contrato: { include: { propiedad: true } },
            creadoPor: { select: { id: true, nombreCompleto: true } },
            anuladoPor: { select: { id: true, nombreCompleto: true } },
            reversion: { select: { id: true, fechaCreacion: true } }
        } satisfies Prisma.MovimientoCajaInclude;

        const cardAmounts = (tarjetaId || cuenta === 'TARJETA') && !isReversalsFilter
            ? await prisma.movimientoCaja.groupBy({ by: ['moneda'], where: { AND: [whereClause, { cuenta: 'TARJETA', tipo: 'EGRESO', anuladoEn: null, reversionDeId: null, reversion: null }] }, _sum: { monto: true } })
            : [];
        const gastosTarjetaFiltrados = Object.fromEntries(['ARS', 'USD'].map(moneda => [moneda, Number(cardAmounts.find(row => row.moneda === moneda)?._sum.monto || 0)]));

        if (isReversalsFilter) {
            // Se pagina por corrección, en lugar de por asiento: un resultado puede
            // contener el original anulado y su reversión, siempre consecutivos.
            const matchingMovements = await prisma.movimientoCaja.findMany({
                where: whereClause,
                orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
                include: includeRelations
            });

            const relatedIds = cashCorrectionIds(matchingMovements);
            const pairMovements = relatedIds.length
                ? await prisma.movimientoCaja.findMany({
                    where: { inmobiliariaId, id: { in: relatedIds } },
                    include: includeRelations
                })
                : [];
            const orderedGroups = groupCashCorrections(pairMovements);
            const movimientos = orderedGroups
                .slice(skip, skip + limitNum)
                .flat();
            const total = orderedGroups.length;

            return res.json({ data: movimientos, gastosTarjetaFiltrados, meta: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) } });
        }

        const [total, movimientos] = await Promise.all([
            prisma.movimientoCaja.count({ where: whereClause }),
            prisma.movimientoCaja.findMany({
                where: whereClause,
                orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
                include: includeRelations,
                skip,
                take: limitNum
            })
        ]);

        res.json({ data: movimientos, gastosTarjetaFiltrados, meta: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) } });
    } catch (error) {
        if (error instanceof AppError) return res.status(error.statusCode).json({ message: error.message, code: error.code });
        console.error('Error fetching caja chica:', error);
        res.status(500).json({ message: 'Error al obtener la caja chica' });
    }
});

for (const format of ['excel', 'pdf'] as const) {
    router.get(`/reportes/${format}`, authenticateToken, requirePermission('caja_chica.ver'), async (req, res) => {
        const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
        const { where, period, isReversalsFilter } = cashMovementSelection(inmobiliariaId, req.query, true);
        const reportLimit = 20000;
        const ensureReportSize = (size: number) => {
            if (size > reportLimit) throw new AppError('La selección supera los 20.000 movimientos. Acotá los filtros para generar el reporte.', { statusCode: 422, code: 'CASH_REPORT_TOO_LARGE' });
        };
        const rows = await prisma.$transaction(async tx => {
            const matching = await tx.movimientoCaja.findMany({ where, include: cashReportInclude, orderBy: [{ fecha: 'desc' }, { id: 'desc' }], take: reportLimit + 1 });
            ensureReportSize(matching.length);
            if (!isReversalsFilter || !matching.length) return matching;
            const pairs = await tx.movimientoCaja.findMany({
                where: { inmobiliariaId, id: { in: cashCorrectionIds(matching) } }, include: cashReportInclude, take: reportLimit + 1
            });
            ensureReportSize(pairs.length);
            return groupCashCorrections(pairs).flat();
        }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
        const agency = await prisma.inmobiliaria.findUniqueOrThrow({ where: { id: inmobiliariaId }, select: { nombre: true } });
        const report = { rows, period: period!, agency: agency.nombre, filterLabel: cashReportFilterLabel(req.query, period!) };
        const buffer = format === 'excel' ? await buildCashExcel(report) : await buildCashPdf(report);
        await auditService.log({ usuarioId, inmobiliariaId, accion: 'EXPORTAR_GESTION_FINANCIERA', entidad: 'CajaChica',
            detalle: JSON.stringify({ formato: format, filtros: req.query, registros: rows.length }) });
        res.setHeader('Content-Type', format === 'excel' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="gestion-financiera-${period!.etiqueta}.${format === 'excel' ? 'xlsx' : 'pdf'}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(buffer);
    });
}

router.get('/resumen', authenticateToken, requirePermission('caja_chica.ver'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const [currentYear, currentMonth] = argentinaYearMonth().split('-').map(Number);
    const mes = Number(req.query.mes || currentMonth);
    const anio = Number(req.query.anio || currentYear);
    if (!Number.isInteger(mes) || mes < 1 || mes > 12 || !Number.isInteger(anio) || anio < 2000 || anio > 2200) {
        return res.status(400).json({ message: 'Período inválido' });
    }

    try {
      const summary = await cached(`inmobiliaria:${inmobiliariaId}:caja:${anio}-${mes}`, 20_000, async () => {
      const ledger = await getCashLedgerReport(prisma, inmobiliariaId, getMonthlyReportPeriod(anio, mes));
      const cuentasBancarias = await prisma.cuentaBancaria.findMany({ where: { inmobiliariaId }, select: { id: true, banco: true, nombre: true, moneda: true, activa: true } });
        const totalsFor = (moneda: 'ARS' | 'USD') => {
          const delPeriodo = ledger.movimientosDelPeriodo[moneda];
          const alCierre = ledger.saldoAlCierre[moneda];
          const gastosOperativos = delPeriodo.otrosEgresos;
          return {
            // Los movimientos son del mes; el balance corresponde al último día
            // del mes y por eso puede utilizarse para cerrar períodos históricos.
            totalIngresos: delPeriodo.ingresos,
            totalEgresos: delPeriodo.egresos,
            gastosTarjeta: delPeriodo.gastosTarjeta,
            balance: alCierre.saldo,
            balanceCaja: alCierre.cuentas.CAJA.saldo,
            balanceBanco: alCierre.cuentas.BANCO.saldo,
            totalCobrado: delPeriodo.cobrosInquilinos,
            totalPagadoPropietarios: delPeriodo.pagosPropietarios,
            gastosGenerales: gastosOperativos,
            gananciaBruta: delPeriodo.otrosIngresos,
            resultadoNeto: delPeriodo.otrosIngresos - gastosOperativos,
            fondosEnCustodia: Math.max(0, delPeriodo.cobrosInquilinos - delPeriodo.pagosPropietarios),
            otrosIngresos: delPeriodo.otrosIngresos,
            otrosEgresos: delPeriodo.otrosEgresos
          };
        };
        const totalesPorMoneda = { ARS: totalsFor('ARS'), USD: totalsFor('USD') };
        const ars = totalesPorMoneda.ARS;

        return {
          ...ledger,
          balanceGeneral: ars.balance,
          totalIngresos: ars.totalIngresos,
          totalEgresos: ars.totalEgresos,
          totalIngresosARS: ars.totalIngresos,
          totalEgresosARS: ars.totalEgresos,
          balanceARS: ars.balance,
          totalIngresosUSD: totalesPorMoneda.USD.totalIngresos,
          totalEgresosUSD: totalesPorMoneda.USD.totalEgresos,
          balanceUSD: totalesPorMoneda.USD.balance,
          totalesPorMoneda,
          saldosBancarios: Object.fromEntries(cuentasBancarias.map(cuenta => [cuenta.id, {
            ...cuenta,
            ingresos: ledger.movimientosDelPeriodo[cuenta.moneda as 'ARS' | 'USD'].cuentasBancarias[String(cuenta.id)]?.ingresos || 0,
            egresos: ledger.movimientosDelPeriodo[cuenta.moneda as 'ARS' | 'USD'].cuentasBancarias[String(cuenta.id)]?.egresos || 0,
            saldo: ledger.saldoAlCierre[cuenta.moneda as 'ARS' | 'USD'].cuentasBancarias[String(cuenta.id)]?.saldo || 0
          }])),
          balanceCaja: ars.balanceCaja,
          balanceBanco: ars.balanceBanco,
          totalCobrado: ars.totalCobrado,
          totalPagadoPropietarios: ars.totalPagadoPropietarios,
          gastosGenerales: ars.gastosGenerales,
          gananciaBruta: ars.gananciaBruta,
          resultadoNeto: ars.resultadoNeto,
          fondosEnCustodia: ars.fondosEnCustodia
        };
      });
      res.json(summary);
    } catch (error) {
        if (error instanceof AppError) return res.status(error.statusCode).json({ message: error.message, code: error.code });
        console.error('Error fetching caja chica:', error);
        res.status(500).json({ message: 'Error al obtener la caja chica' });
    }
});

router.get('/cierres', authenticateToken, requirePermission('caja_chica.ver'), async (req, res) => {
  const { inmobiliariaId } = (req as AuthRequest).user!;
  res.json(await prisma.cierreCaja.findMany({
    where: { inmobiliariaId },
    include: {
      cuentaBancaria: { select: { id: true, banco: true, nombre: true, moneda: true, activa: true, esHistorica: true } },
      cerradoPor: { select: { nombreCompleto: true } },
      reabiertoPor: { select: { nombreCompleto: true } },
      eventos: {
        include: { usuario: { select: { nombreCompleto: true } } },
        orderBy: { version: 'asc' }
      }
    },
    orderBy: { periodo: 'desc' }
  }));
});

const cierreSchema = z.object({
  version: z.number().int().nonnegative().optional(),
  periodo: dateOnlyString('El período').refine(value => value.endsWith('-01')),
  cuenta: z.enum(['CAJA', 'BANCO']),
  cuentaBancariaId: z.coerce.number().int().positive().optional(),
  moneda: z.enum(['ARS', 'USD']),
  saldoDeclarado: moneyAmount('El saldo declarado'),
  motivoDiferencia: optionalText(1000)
}).superRefine((data, ctx) => {
  if (data.cuenta === 'BANCO' && !data.cuentaBancariaId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cuentaBancariaId'], message: 'Seleccioná la cuenta bancaria a conciliar.' });
  }
  if (data.cuenta === 'CAJA' && data.cuentaBancariaId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cuentaBancariaId'], message: 'Caja no lleva cuenta bancaria.' });
  }
});
router.post('/cierres', authenticateToken, requirePermission('caja_chica.cerrar'), requireRecentAuthentication, validateBody(cierreSchema), async (req, res) => {
  const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
  const body = req.body;
  const periodo = parseDateOnly(body.periodo);
  const currentPeriod = monthStart(argentinaTodayAsDate());
  if (periodo > currentPeriod) {
    return res.status(409).json({ message: 'No se puede cerrar un período futuro', code: 'FUTURE_CASH_CLOSING' });
  }

  try {
    const cierre = await prisma.$transaction(async tx => {
      const cuentaBancariaId = body.cuenta === CuentaCaja.BANCO ? Number(body.cuentaBancariaId) : null;
      if (cuentaBancariaId) {
        const cuentaBancaria = await tx.cuentaBancaria.findFirst({
          where: { id: cuentaBancariaId, inmobiliariaId, moneda: body.moneda },
          select: { id: true }
        });
        if (!cuentaBancaria) {
          throw Object.assign(new Error('La cuenta bancaria no pertenece a la inmobiliaria o no coincide con la moneda.'), { statusCode: 400, code: 'INVALID_BANK_ACCOUNT' });
        }
      }
      // La conciliación y el cambio de estado comparten transacción serializable
      // con los movimientos de caja para que no se intercale un asiento nuevo.
      const ledger = await getCashLedgerReport(tx, inmobiliariaId, getMonthlyReportPeriod(periodo.getUTCFullYear(), periodo.getUTCMonth() + 1));
      const saldoSistema = new Decimal(body.cuenta === CuentaCaja.BANCO
        ? ledger.saldoAlCierre[body.moneda as 'ARS' | 'USD'].cuentasBancarias[String(cuentaBancariaId)]?.saldo || 0
        : ledger.saldoAlCierre[body.moneda as 'ARS' | 'USD'].cuentas.CAJA.saldo);
      const declarado = new Decimal(body.saldoDeclarado);
      const diferencia = declarado.minus(saldoSistema);
      if (!diferencia.isZero() && !body.motivoDiferencia) {
        throw Object.assign(new Error('Indicá el motivo de la diferencia de cierre'), { statusCode: 400, code: 'CASH_CLOSING_DIFFERENCE_REASON_REQUIRED' });
      }

      const { cierre, transition } = await closeCashPeriod(tx, {
        version: body.version,
        inmobiliariaId,
        periodo,
        cuenta: body.cuenta as CuentaCaja,
        cuentaBancariaId,
        moneda: body.moneda,
        saldoSistema,
        saldoDeclarado: declarado,
        diferencia,
        motivoDiferencia: body.motivoDiferencia,
        usuarioId
      });
      await auditService.log({
        usuarioId,
        inmobiliariaId,
        accion: 'CERRAR_CAJA',
        entidad: 'CierreCaja',
        entidadId: cierre.id,
        detalle: JSON.stringify({ periodo: body.periodo, cuenta: body.cuenta, cuentaBancariaId: cierre.cuentaBancariaId, moneda: body.moneda, saldoSistema: cierre.saldoSistema, declarado: cierre.saldoDeclarado, version: cierre.version, transition, criterio: 'CUENTA_AL_ULTIMO_DIA_DEL_PERIODO' })
      }, tx);
      return cierre;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    invalidatePerformanceCache(inmobiliariaId);
    res.status(201).json(cierre);
  } catch (error: any) {
    console.error('No se pudo cerrar el período de caja:', error);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return res.status(409).json({
        message: 'El período de caja fue cerrado por otra operación. Actualizá la pantalla.',
        code: 'CASH_PERIOD_ALREADY_CLOSED'
      });
    }
    res.status(error.statusCode || 409).json({ message: error.message || 'No se pudo cerrar el período', code: error.code });
  }
});

router.post('/cierres/:id/reabrir', authenticateToken, requirePermission('caja_chica.reabrir'), requireRecentAuthentication, validateBody(anulacionSchema.extend({ version: z.number().int().positive().optional() })), async (req, res) => {
  const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
  const cierreId = Number(req.params.id);
  if (!Number.isInteger(cierreId) || cierreId <= 0) {
    return res.status(400).json({ message: 'Cierre inválido', code: 'INVALID_CASH_CLOSING' });
  }

  try {
    const updated = await prisma.$transaction(async tx => {
      const updated = await reopenCashPeriod(tx, { cierreId, version: req.body.version, inmobiliariaId, usuarioId, motivo: req.body.motivo });
      await auditService.log({
        usuarioId,
        inmobiliariaId,
        accion: 'REABRIR_CAJA',
        entidad: 'CierreCaja',
        entidadId: updated.id,
        severidad: 'WARNING',
        detalle: JSON.stringify({ motivo: req.body.motivo, version: updated.version })
      }, tx);
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    invalidatePerformanceCache(inmobiliariaId);
    res.json(updated);
  } catch (error: any) {
    console.error('No se pudo reabrir el período de caja:', error);
    res.status(error.statusCode || 409).json({ message: error.message || 'No se pudo reabrir el período', code: error.code });
  }
});

// An operator can check their own last entries from another device without
// exposing request keys, stored responses or another user's activity.
router.get('/operaciones-recientes', authenticateToken, requirePermission('caja_chica.ver'), requirePermission('caja_chica.crear'), async (req: AuthRequest, res) => {
    const { id: creadoPorId, inmobiliariaId } = req.user!;
    const scope = { inmobiliariaId, creadoPorId };
    const select = { id: true, fecha: true, fechaCreacion: true, concepto: true, monto: true, moneda: true } as const;
    if (req.query.tipo === 'transferencia') {
        const rows = await prisma.transferenciaInterna.findMany({
            where: scope, select, orderBy: { id: 'desc' }, take: 5
        });
        return res.json(rows);
    }
    const rows = await prisma.movimientoCaja.findMany({
        where: { ...scope, pagoId: null, liquidacionId: null, contratoId: null, reversionDeId: null, transferenciaInternaId: null },
        select: { ...select, tipo: true, anuladoEn: true, reversion: { select: { id: true } } },
        orderBy: { id: 'desc' }, take: 5
    });
    res.json(rows.map(({ reversion, ...row }) => ({ ...row, revertido: Boolean(reversion) })));
});

// Resolve a lost response after reload without requiring the original files.
router.get('/operacion', authenticateToken, requirePermission('caja_chica.crear'), async (req: AuthRequest, res) => {
    const path = req.query.tipo === 'transferencia' ? '/transferencias' : '/';
    res.set('Cache-Control', 'no-store').json(await submissionStatus(req, path));
});

router.post('/operacion/cancelar', authenticateToken, requirePermission('caja_chica.crear'), async (req: AuthRequest, res) => {
    const path = req.query.tipo === 'transferencia' ? '/transferencias' : '/';
    res.json(await cancelPendingSubmission(req, path));
});

// Crear nuevo movimiento manual. Los comprobantes son documentación de respaldo
// y no alteran el importe ni el impacto contable del asiento.
router.post('/', authenticateToken, requirePermission('caja_chica.crear'), upload.array('comprobantes', 10), validateUploadedFilesContent, cleanupFailedUpload, validateBody(movimientoCajaSchema, 'INVALID_CASH_MOVEMENT'), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const { tipo, concepto, monto, moneda, fecha, metodoPago, tarjetaId, cuentaBancariaId, observaciones } = req.body;
    const uploadedFiles = Array.isArray(req.files) ? req.files : [];

    if (!tipo || !concepto || !monto || !fecha) {
        return res.status(400).json({ message: 'Faltan campos obligatorios' });
    }

    // El crédito se registra separado de los fondos disponibles en caja y banco.
    const cuentaFinal: CuentaCaja = metodoPago === 'EFECTIVO' ? 'CAJA' : metodoPago === 'TARJETA_CREDITO' ? 'TARJETA' : 'BANCO';

    try {
        const movimiento = await submissionOperation(req as AuthRequest, async tx => {
            const card = await resolvePaymentCard(tx, { inmobiliariaId, ambito: 'CAJA', metodoPago, tarjetaId });
            const fechaMovimiento = parseDateOnly(fecha);
            assertOperationalDateIsNotFuture(fechaMovimiento, 'La fecha del movimiento de caja');
            let cuentaBancariaFinal: number | null = null;
            if (cuentaFinal === 'BANCO') {
                if (!cuentaBancariaId) {
                    throw Object.assign(new Error('Seleccioná la cuenta bancaria donde se registró la operación.'), { statusCode: 400, code: 'BANK_ACCOUNT_REQUIRED' });
                }
                const cuentaBancaria = await tx.cuentaBancaria.findFirst({
                    where: { id: cuentaBancariaId, inmobiliariaId, activa: true, moneda: moneda || 'ARS' },
                    select: { id: true }
                });
                if (!cuentaBancaria) {
                    throw Object.assign(new Error('La cuenta bancaria elegida no está activa o no corresponde a la moneda del movimiento.'), { statusCode: 400, code: 'INVALID_BANK_ACCOUNT' });
                }
                cuentaBancariaFinal = cuentaBancaria.id;
            }
            await assertCashPeriodOpen(tx, {
                inmobiliariaId,
                fecha: fechaMovimiento,
                cuenta: cuentaFinal,
                moneda: moneda || 'ARS',
                cuentaBancariaId: cuentaBancariaFinal
            });
            const persistedAttachments: Array<{ rutaArchivo: string; nombreArchivo: string }> = [];
            for (const file of uploadedFiles) {
                const rutaArchivo = await commitUploadedFile(file, inmobiliariaId);
                if (rutaArchivo) persistedAttachments.push({ rutaArchivo, nombreArchivo: file.originalname.slice(0, 255) });
            }
            const movimiento = await tx.movimientoCaja.create({
                data: {
                    inmobiliariaId,
                    tipo: tipo as TipoMovimiento,
                    concepto,
                    monto: new Decimal(monto),
                    moneda: moneda || 'ARS',
                    fecha: fechaMovimiento,
                    metodoPago: (metodoPago as MetodoPago) || 'EFECTIVO',
                    ...card,
                    cuenta: cuentaFinal,
                    cuentaBancariaId: cuentaBancariaFinal,
                    observaciones,
                    creadoPorId: usuarioId,
                    adjuntos: persistedAttachments.length > 0 ? {
                        create: persistedAttachments.map(attachment => ({ ...attachment, creadoPorId: usuarioId }))
                    } : undefined
                },
                include: {
                    adjuntos: { select: { id: true, rutaArchivo: true, nombreArchivo: true, fechaCreacion: true } }
                }
            });
            await auditService.log({
                usuarioId,
                inmobiliariaId,
                accion: 'CREAR_MOVIMIENTO_CAJA',
                entidad: 'MovimientoCaja',
                entidadId: movimiento.id,
                detalle: `${movimiento.tipo}: ${movimiento.concepto} por ${movimiento.moneda === 'USD' ? 'US$' : '$'}${movimiento.monto}${persistedAttachments.length ? ` · ${persistedAttachments.length} comprobante(s)` : ''}`
            }, tx);
            return movimiento;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(movimiento);
    } catch (error) {
        const failure = financialError(error);
        res.status(failure.statusCode).json({ message: failure.message, code: failure.code });
    }
});

// Permite completar el respaldo documental luego de registrar el movimiento,
// por ejemplo cuando el comprobante de transferencia llega más tarde.
router.post('/:id/comprobantes', authenticateToken, requirePermission('caja_chica.crear'), upload.array('comprobantes', 10), validateUploadedFilesContent, cleanupFailedUpload, async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const movimientoId = Number(req.params.id);
    const uploadedFiles = Array.isArray(req.files) ? req.files : [];

    if (!Number.isInteger(movimientoId) || movimientoId <= 0) {
        return res.status(400).json({ message: 'Movimiento inválido.', code: 'INVALID_CASH_MOVEMENT' });
    }
    if (uploadedFiles.length === 0) {
        return res.status(400).json({ message: 'Seleccioná al menos un comprobante.', code: 'ATTACHMENT_REQUIRED' });
    }

    const movimiento = await prisma.movimientoCaja.findFirst({
        where: { id: movimientoId, inmobiliariaId, anuladoEn: null },
        select: { id: true, concepto: true }
    });
    if (!movimiento) {
        return res.status(404).json({ message: 'Movimiento no encontrado o anulado.', code: 'CASH_MOVEMENT_NOT_FOUND' });
    }

    const persistedAttachments: Array<{ rutaArchivo: string; nombreArchivo: string }> = [];
    try {
        for (const file of uploadedFiles) {
            const rutaArchivo = await commitUploadedFile(file, inmobiliariaId);
            if (rutaArchivo) persistedAttachments.push({ rutaArchivo, nombreArchivo: file.originalname.slice(0, 255) });
        }
        const adjuntos = await prisma.$transaction(async tx => {
            const adjuntos = await Promise.all(persistedAttachments.map(attachment => tx.adjuntoMovimientoCaja.create({
                data: { ...attachment, movimientoCajaId: movimiento.id, creadoPorId: usuarioId }
            })));
            await auditService.log({
                usuarioId,
                inmobiliariaId,
                accion: 'ADJUNTAR_COMPROBANTES_MOVIMIENTO_CAJA',
                entidad: 'MovimientoCaja',
                entidadId: movimiento.id,
                detalle: `${adjuntos.length} comprobante(s) adjuntado(s) a: ${movimiento.concepto}`
            }, tx);
            return adjuntos;
        });
        res.status(201).json({ data: adjuntos });
    } catch (error: any) {
        await Promise.all(persistedAttachments.map(attachment => removeUploadedFile(attachment.rutaArchivo)));
        console.error('Error al adjuntar comprobantes del movimiento de caja:', error);
        res.status(error.statusCode || 500).json({ message: error.message || 'No se pudieron adjuntar los comprobantes.', code: error.code });
    }
});

/**
 * Traslada fondos entre dos cuentas propias. Los dos asientos usan el mismo
 * identificador de transferencia, de modo que el historial conserva origen y
 * destino sin alterar el saldo consolidado de bancos ni el total general.
 */
router.post('/transferencias', authenticateToken, requirePermission('caja_chica.crear'), requireRecentAuthentication, validateBody(transferenciaInternaSchema, 'INVALID_INTERNAL_TRANSFER'), async (req: AuthRequest, res) => {
    const { inmobiliariaId, id: usuarioId } = req.user!;
    const { fecha, moneda, monto, cuentaOrigenId, cuentaDestinoId, concepto, observaciones } = req.body as z.infer<typeof transferenciaInternaSchema>;

    try {
        const result = await submissionOperation(req, async tx => {
            const fechaTransferencia = parseDateOnly(fecha);
            assertOperationalDateIsNotFuture(fechaTransferencia, 'La fecha de la transferencia interna');
            const cuentas = await tx.cuentaBancaria.findMany({
                where: {
                    id: { in: [cuentaOrigenId, cuentaDestinoId] },
                    inmobiliariaId,
                    activa: true,
                    moneda
                },
                select: { id: true, banco: true, nombre: true, moneda: true }
            });
            const origen = cuentas.find(cuenta => cuenta.id === cuentaOrigenId);
            const destino = cuentas.find(cuenta => cuenta.id === cuentaDestinoId);
            if (!origen || !destino) {
                throw Object.assign(new Error('Origen y destino deben ser cuentas activas de la inmobiliaria y de la misma moneda.'), { statusCode: 400, code: 'INVALID_INTERNAL_TRANSFER_ACCOUNT' });
            }

            // Ambos bloqueos se verifican antes de crear nada: una transferencia
            // nunca puede quedar a medias porque una de las dos cuentas cerró.
            await assertCashPeriodOpen(tx, { inmobiliariaId, fecha: fechaTransferencia, cuenta: CuentaCaja.BANCO, moneda, cuentaBancariaId: origen.id });
            await assertCashPeriodOpen(tx, { inmobiliariaId, fecha: fechaTransferencia, cuenta: CuentaCaja.BANCO, moneda, cuentaBancariaId: destino.id });

            const transferencia = await tx.transferenciaInterna.create({
                data: { inmobiliariaId, creadoPorId: usuarioId, fecha: fechaTransferencia, moneda, monto: new Decimal(monto), concepto, observaciones }
            });
            const prefijo = `Transferencia interna #${transferencia.id}`;
            const [egreso, ingreso] = await Promise.all([
                tx.movimientoCaja.create({
                    data: {
                        inmobiliariaId,
                        creadoPorId: usuarioId,
                        transferenciaInternaId: transferencia.id,
                        tipo: TipoMovimiento.EGRESO,
                        concepto: `${prefijo}: ${origen.banco} — ${origen.nombre} → ${destino.banco} — ${destino.nombre}`.slice(0, 255),
                        monto: new Decimal(monto),
                        moneda,
                        fecha: fechaTransferencia,
                        metodoPago: MetodoPago.TRANSFERENCIA,
                        cuenta: CuentaCaja.BANCO,
                        cuentaBancariaId: origen.id,
                        observaciones
                    }
                }),
                tx.movimientoCaja.create({
                    data: {
                        inmobiliariaId,
                        creadoPorId: usuarioId,
                        transferenciaInternaId: transferencia.id,
                        tipo: TipoMovimiento.INGRESO,
                        concepto: `${prefijo}: ${origen.banco} — ${origen.nombre} → ${destino.banco} — ${destino.nombre}`.slice(0, 255),
                        monto: new Decimal(monto),
                        moneda,
                        fecha: fechaTransferencia,
                        metodoPago: MetodoPago.TRANSFERENCIA,
                        cuenta: CuentaCaja.BANCO,
                        cuentaBancariaId: destino.id,
                        observaciones
                    }
                })
            ]);
            await auditService.log({
                usuarioId,
                inmobiliariaId,
                accion: 'TRANSFERIR_ENTRE_CUENTAS',
                entidad: 'TransferenciaInterna',
                entidadId: transferencia.id,
                detalle: `${transferencia.moneda} ${transferencia.monto} desde ${origen.banco} — ${origen.nombre} hacia ${destino.banco} — ${destino.nombre}`
            }, tx);
            return { transferencia, egreso, ingreso, origen, destino };
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(result);
    } catch (error) {
        const failure = financialError(error);
        res.status(failure.statusCode).json({ message: failure.message, code: failure.code });
    }
});

/**
 * Anula un asiento manual mediante contrapartida. Los asientos generados por
 * pagos o liquidaciones se corrigen desde su operación de origen.
 */
router.post('/:id/anular', authenticateToken, requirePermission('caja_chica.eliminar'), requireRecentAuthentication, validateBody(anulacionSchema), async (req, res) => {
    const movimientoId = Number(req.params.id);
    const { motivo } = req.body;
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;

    if (!Number.isInteger(movimientoId) || movimientoId <= 0) {
        return res.status(400).json({ message: 'Movimiento inválido' });
    }

    try {
        const result = await prisma.$transaction(async (tx) => {
            const movimiento = await tx.movimientoCaja.findFirst({
                where: { id: movimientoId, inmobiliariaId },
                include: { reversion: true }
            });

            if (!movimiento) {
                throw Object.assign(new Error('Movimiento no encontrado'), { statusCode: 404, code: 'CASH_MOVEMENT_NOT_FOUND' });
            }
            if (movimiento.anuladoEn || movimiento.reversion) {
                throw Object.assign(new Error('El movimiento ya fue anulado'), { statusCode: 409, code: 'CASH_MOVEMENT_ALREADY_VOIDED' });
            }
            if (movimiento.reversionDeId) {
                throw Object.assign(new Error('Un asiento de reversión no puede volver a anularse'), { statusCode: 409, code: 'REVERSAL_CANNOT_BE_VOIDED' });
            }
            if (movimiento.pagoId || movimiento.liquidacionId || movimiento.contratoId || movimiento.transferenciaInternaId) {
                throw Object.assign(
                    new Error('Este movimiento fue generado por otra operación y debe corregirse desde su módulo de origen'),
                    { statusCode: 409, code: 'SYSTEM_CASH_MOVEMENT' }
                );
            }
            if (movimiento.tipo !== TipoMovimiento.INGRESO && movimiento.tipo !== TipoMovimiento.EGRESO) {
                throw Object.assign(new Error('Este tipo de movimiento histórico no admite reversión automática'), { statusCode: 409, code: 'UNSUPPORTED_CASH_MOVEMENT_TYPE' });
            }

            const anulacionEn = new Date();
            const fechaCorreccion = argentinaTodayAsDate(anulacionEn);
            const { originalPeriodClosed } = await prepareCashCorrection(tx, {
                inmobiliariaId,
                fechaCorreccion,
                movimientoOriginal: movimiento
            });

            if (!originalPeriodClosed) {
                const updated = await tx.movimientoCaja.updateMany({
                    where: { id: movimiento.id, inmobiliariaId, anuladoEn: null },
                    data: { anuladoEn: anulacionEn, anuladoPorId: usuarioId, motivoAnulacion: motivo }
                });
                if (updated.count !== 1) {
                    throw Object.assign(new Error('El movimiento ya fue anulado'), { statusCode: 409, code: 'CASH_MOVEMENT_ALREADY_VOIDED' });
                }
            }

            const reversion = await tx.movimientoCaja.create({
                data: {
                    inmobiliariaId,
                    tipo: movimiento.tipo === TipoMovimiento.INGRESO ? TipoMovimiento.EGRESO : TipoMovimiento.INGRESO,
                    concepto: `Reversión #${movimiento.id}: ${movimiento.concepto}`,
                    monto: movimiento.monto,
                    moneda: movimiento.moneda,
                    fecha: fechaCorreccion,
                    metodoPago: movimiento.metodoPago,
                    cuenta: movimiento.cuenta,
                    cuentaBancariaId: movimiento.cuentaBancariaId,
                    tarjetaId: movimiento.tarjetaId,
                    tarjetaDescripcion: movimiento.tarjetaDescripcion,
                    observaciones: motivo,
                    creadoPorId: usuarioId,
                    reversionDeId: movimiento.id
                }
            });

            await tx.auditLog.create({
                data: {
                    usuarioId,
                    inmobiliariaId,
                    accion: 'ANULAR_MOVIMIENTO_CAJA',
                    entidad: 'MovimientoCaja',
                    entidadId: movimiento.id,
                    severidad: 'WARNING',
                    detalle: `${movimiento.tipo} de ${movimiento.moneda} ${movimiento.monto} anulado. Motivo: ${motivo}. Asiento inverso #${reversion.id}.`
                }
            });

            return { movimientoId: movimiento.id, anuladoEn: anulacionEn, motivoAnulacion: motivo, reversion };
        }, { isolationLevel: 'Serializable' });

        invalidatePerformanceCache(inmobiliariaId);
        res.json(result);
    } catch (error: any) {
        console.error('Error al anular movimiento de caja:', error);
        res.status(error.statusCode || 400).json({ message: error.message || 'Error al anular el movimiento', code: error.code });
    }
});

export default router;
