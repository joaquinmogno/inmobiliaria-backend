import { Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error';
import { AuthRequest } from '../middlewares/auth.middleware';
import { prisma } from '../prisma';
import { auditService } from './audit.service';

function identity(req: AuthRequest, path: '/' | '/transferencias') {
    const clave = req.get('Idempotency-Key');
    if (!clave || !/^[A-Za-z0-9_-]{16,100}$/.test(clave)) {
        throw new AppError('Falta un identificador válido de operación.', { statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    const { id: usuarioId, inmobiliariaId } = req.user!;
    return { inmobiliariaId, usuarioId, clave, alcance: 'POST:' + req.baseUrl + path };
}

export async function submissionStatus(req: AuthRequest, path: '/' | '/transferencias' = '/') {
    const { alcance, ...where } = identity(req, path);
    const record = await prisma.operacionFinanciera.findFirst({
        where: { ...where, alcance: { in: [alcance, 'CANCEL:' + alcance] } }, select: { alcance: true }
    });
    return record && record.alcance !== alcance ? { registrada: false, cancelada: true } : { registrada: !!record };
}

// The unique index also used by submissionOperation arbitrates the race. INSERT
// waits for a pending writer. A committed cancellation permanently reserves the
// key, so even a delayed upload can never create the movement afterwards.
export async function cancelPendingSubmission(req: AuthRequest, path: '/' | '/transferencias' = '/') {
    const { alcance, inmobiliariaId, usuarioId, clave } = identity(req, path);
    const cancelled = 'CANCEL:' + alcance;
    return prisma.$transaction(async tx => {
        const inserted = await tx.operacionFinanciera.createMany({
            data: [{ inmobiliariaId, usuarioId, clave, alcance: cancelled, hashSolicitud: 'cancelled', respuesta: {} }],
            skipDuplicates: true
        });
        const record = await tx.operacionFinanciera.findUniqueOrThrow({
            where: { inmobiliariaId_clave: { inmobiliariaId, clave } },
            select: { id: true, usuarioId: true, alcance: true }
        });
        if (record.usuarioId !== usuarioId || ![alcance, cancelled].includes(record.alcance)) {
            throw new AppError('No se pudo confirmar la operación. Revisá el identificador.', { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        }
        if (inserted.count) {
            await auditService.log({
                usuarioId, inmobiliariaId, accion: 'CANCELAR_ENVIO_PENDIENTE',
                entidad: 'OperacionFinanciera', entidadId: record.id, detalle: alcance
            }, tx);
        }
        return { registrada: record.alcance === alcance, cancelada: record.alcance === cancelled };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 20000 });
}
