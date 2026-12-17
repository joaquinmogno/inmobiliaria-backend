import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma';
import { authenticateToken, type AuthRequest } from '../middlewares/auth.middleware';
import { requirePermission } from '../middlewares/permissions.middleware';
import { nonNegativeMoney, requiredText, validateBody } from '../middlewares/validation.middleware';
import { getRentAccount } from '../services/rent-account.service';
import { financialError, financialOperation } from '../services/financial-operation.service';
import { auditService } from '../services/audit.service';
import { invalidatePerformanceCache } from '../services/performance-cache.service';
import { AppError } from '../errors/app-error';
import { createLiquidationVoucherSnapshot } from '../services/liquidation-voucher.service';

const router = Router();
const reviewSchema = z.object({
    version: z.number().int().positive(),
    motivo: requiredText('El motivo', 1000).min(5),
    liquidacionConsultaId: z.number().int().positive().optional(),
    partidas: z.array(z.object({ tipo: z.enum(['PAGO', 'CREDITO', 'AJUSTE', 'DESCUENTO']), id: z.number().int().positive(), montoAlquiler: nonNegativeMoney('El importe del alquiler') })).min(1).max(500)
}).strict();

router.get('/cuenta-alquiler/:id', authenticateToken, requirePermission('liquidaciones.ver'), async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('Liquidación inválida', { statusCode: 400 });
        res.json(await prisma.$transaction(tx => getRentAccount(tx, (req as AuthRequest).user!.inmobiliariaId, id), { isolationLevel: 'RepeatableRead' }));
    } catch (e: any) { res.status(e.statusCode || 500).json({ message: e.statusCode ? e.message : 'No se pudo consultar la deuda de alquiler' }); }
});

// Clasifica importes existentes; no crea ni modifica dinero, deuda documental ni asientos de caja.
router.put('/cuenta-alquiler/:id/imputaciones', authenticateToken, requirePermission('pagos.crear'), validateBody(reviewSchema, 'RENT_ALLOCATION_INVALID'), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    try {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('Liquidación inválida', { statusCode: 400 });
        const result = await financialOperation(req as AuthRequest, async tx => {
            const context = await tx.liquidacion.findFirst({ where: { id, inmobiliariaId }, include: { contrato: { select: { actasRescision: true } } } });
            if (!context) throw new AppError('Liquidación no encontrada', { statusCode: 404 });
            if (context.contrato.actasRescision.length) throw new AppError('El contrato tiene un cierre sin reclamos emitido', { statusCode: 409 });
            await tx.$queryRaw`SELECT id FROM "Liquidacion" WHERE "contratoId" = ${context.contratoId} AND "inmobiliariaId" = ${inmobiliariaId} ORDER BY id FOR UPDATE`;
            const account = await getRentAccount(tx, inmobiliariaId, id);
            const period = account.periodos.find(p => p.id === id);
            if (!period || period.version !== req.body.version) throw new AppError('Los importes cambiaron. Actualizá el detalle antes de guardar.', { statusCode: 409 });
            const seen = new Set();
            const changes = [];
            for (const part of req.body.partidas) {
                const key = `${part.tipo}:${part.id}`;
                const original = period.partidas.find(p => p.tipo === part.tipo && p.id === part.id && !p.anulado);
                if (seen.has(key) || !original || part.montoAlquiler > original.maximoAlquiler) throw new AppError('La imputación no corresponde al importe disponible de esta liquidación.', { statusCode: 400 });
                seen.add(key);
                const data = { montoAlquiler: part.montoAlquiler };
                if (part.tipo === 'PAGO') await tx.pago.update({ where: { id: part.id }, data });
                if (part.tipo === 'CREDITO') await tx.aplicacionCreditoInquilino.update({ where: { id: part.id }, data });
                if (part.tipo === 'AJUSTE') await tx.ajusteLiquidacion.update({ where: { id: part.id }, data });
                if (part.tipo === 'DESCUENTO') await tx.movimiento.update({ where: { id: part.id }, data });
                changes.push({ tipo: part.tipo, id: part.id, anterior: original.alquiler, nuevo: part.montoAlquiler });
            }
            await tx.liquidacion.update({ where: { id }, data: { version: { increment: 1 } } });
            const updated = await getRentAccount(tx, inmobiliariaId, id);
            if (updated.periodos.find(p => p.id === id)?.revisar) throw new AppError('Completá todos los importes de alquiler. La suma debe coincidir con los cobros, créditos y saldo de la liquidación.', { statusCode: 409 });
            await createLiquidationVoucherSnapshot({ tx, liquidacionId: id, inmobiliariaId, usuarioId, evento: 'IMPUTACION_ALQUILER' });
            if (req.body.liquidacionConsultaId && req.body.liquidacionConsultaId !== id) {
                const viewed = await tx.liquidacion.findFirst({ where: { id: req.body.liquidacionConsultaId, inmobiliariaId, contratoId: context.contratoId, estado: { in: ['CONFIRMADA', 'BORRADOR'] }, periodo: { gte: context.periodo } } });
                if (!viewed) throw new AppError('La liquidación de consulta no corresponde al mismo contrato y período.', { statusCode: 400 });
                if (viewed.estado === 'CONFIRMADA') await createLiquidationVoucherSnapshot({ tx, liquidacionId: viewed.id, inmobiliariaId, usuarioId, evento: 'IMPUTACION_ALQUILER' });
            }
            await auditService.log({ inmobiliariaId, usuarioId, entidad: 'Liquidacion', entidadId: id, accion: 'IMPUTAR_ALQUILER', detalle: JSON.stringify({ motivo: req.body.motivo, cambios: changes }) }, tx);
            return updated;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.json(result);
    } catch (e: any) { const error = financialError(e); res.status(error.statusCode || 500).json({ message: error.message, code: error.code || 'RENT_ALLOCATION_INVALID' }); }
});
export default router;
