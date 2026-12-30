import { submissionOperation, financialError } from '../services/financial-operation.service';
import { updateContractPhones } from '../services/contract-phones.service';
import { isPersonIdentityUniqueConflict, PERSON_IDENTITY_DUPLICATE_CODE, PERSON_IDENTITY_DUPLICATE_MESSAGE } from '../utils/person-identity';
import { Router } from 'express';
import { lockContractDraft } from '../services/contract-draft.service';
import { prisma } from '../prisma';
import { authenticateToken, AuthRequest, requireRecentAuthentication } from '../middlewares/auth.middleware';
import { cleanupFailedUpload, commitUploadedFile, removeUploadedFile, upload, validateUploadedFileContent } from '../middlewares/upload.middleware';
import { Decimal } from '@prisma/client/runtime/library';
import { auditService } from '../services/audit.service';
import { validateBody } from '../middlewares/validation.middleware';
import { Prisma, TipoDocumentoContrato } from '@prisma/client';
import { logger } from '../services/logger.service';
import { AppError } from '../errors/app-error';
import { requirePermission } from '../middlewares/permissions.middleware';
import { formatCurrency } from '../utils/currency';
import { resolveMoneda } from '../services/currency-rules.service';
import { deleteContractPermanently } from '../services/contract-deletion.service';
import {
    getContractFinancialHistory,
    getContractOutstandingObligations,
    hasContractFinancialHistory,
    hasContractOutstandingObligations
} from '../services/contract-financial-integrity.service';
import {
    getContractStateForDates,
    syncPropertyOccupancy
} from '../services/contract-lifecycle.service';
import { argentinaTodayAsDate, parseDateOnly } from '../utils/argentina-date';
import { assertCashPeriodOpen } from '../services/cash-closing.service';
import { assertOptimisticUpdate } from '../utils/optimistic-lock';
import {
    contractAttachmentSchema,
    contractCreateSchema,
    contractRentUpdateSchema,
    contractUpdateSchema,
    normalizeContractUpdateSettings,
    type ContractCreateInput
} from '../validation/contratos.schemas';
import {
    assertPropertyAvailableForPeriod,
    buildContractCreateError,
    createPeopleIfNeeded,
    createPropertyIfNeeded,
    ensureExistingProperty,
    assertUniqueContractParties
} from '../services/contract-write.service';
import { createPrincipalContractDocument } from '../services/contract-document-version.service';
import { assertValidContractRenewal } from '../services/contract-renewal.service';
import contractQueryRouter from './contratos-query.routes';
import contractDraftRouter from './contratos-drafts.routes';
import contractRescissionRouter from './contratos-rescision.routes';
import { replaceDraftMonthlyRent } from '../services/liquidacion-financial.service';
import { invalidatePerformanceCache } from '../services/performance-cache.service';

const router = Router();

router.use(authenticateToken);
router.use('/borradores', contractDraftRouter);
router.use(contractQueryRouter);
router.use(contractRescissionRouter);


function compactChanges(changes: Record<string, { anterior: unknown; nuevo: unknown }>) {
    return JSON.stringify(changes, (_key, value) => {
        if (value instanceof Decimal) return value.toString();
        if (value instanceof Date) return value.toISOString().slice(0, 10);
        return value;
    });
}

async function assertAgreedCollectionAccount(tx: Prisma.TransactionClient, accountId: number | null | undefined, inmobiliariaId: number, moneda: 'ARS' | 'USD') {
    if (!accountId) return;
    const account = await tx.cuentaBancaria.findFirst({ where: { id: accountId, inmobiliariaId, moneda, activa: true }, select: { id: true } });
    if (!account) throw new AppError('La cuenta de cobro acordada debe estar activa y usar la moneda del contrato', { statusCode: 400, code: 'INVALID_AGREED_COLLECTION_ACCOUNT' });
}

// Create contract
router.post('/', requirePermission('contratos.crear'), upload.single('pdf'), validateUploadedFileContent, cleanupFailedUpload, validateBody(contractCreateSchema), async (req, res) => {
    const authReq = req as AuthRequest;
    const { inmobiliariaId, id: userId } = authReq.user!;
    const payload = req.body as ContractCreateInput;
    const updateSettings = normalizeContractUpdateSettings(payload);
    const fechaInicio = parseDateOnly(payload.fechaInicio);
    const fechaFin = parseDateOnly(payload.fechaFin);

    try {
        const contract = await submissionOperation(authReq, async tx => {
            const contractFilePath = await commitUploadedFile(req.file, inmobiliariaId);
            if (payload.borradorId) await lockContractDraft(tx, payload.borradorId, authReq.user!);
            const draft = payload.borradorId ? await tx.borradorContrato.findFirst({
                where: {
                    id: payload.borradorId,
                    inmobiliariaId,
                    ...(authReq.user!.tipo === 'ADMIN' ? {} : { creadoPorId: userId })
                },
                include: { adjuntos: { orderBy: { id: 'asc' } } }
            }) : null;
            if (payload.borradorId && !draft) {
                throw new AppError('El borrador no existe o ya fue utilizado.', { statusCode: 404, code: 'DRAFT_NOT_FOUND' });
            }
            if (draft && draft.version !== payload.borradorVersion) {
                throw new AppError('El borrador cambió en otra pestaña. Tus cambios siguen en el formulario; revisá la versión actual antes de crear el contrato.', { statusCode: 409, code: 'DRAFT_CHANGED' });
            }
            const draftPrincipal = draft?.adjuntos.find(attachment => attachment.tipo === TipoDocumentoContrato.CONTRATO_PRINCIPAL);
            const principalFilePath = contractFilePath || draftPrincipal?.rutaArchivo || null;
            const propiedad = await createPropertyIfNeeded(tx, payload, inmobiliariaId, userId);
            const propietariosIds = await createPeopleIfNeeded(
                tx,
                payload.propietarios,
                payload.propietarioIds,
                inmobiliariaId,
                userId,
                'propietario'
            );
            const inquilinosIds = await createPeopleIfNeeded(
                tx,
                payload.inquilinos,
                payload.inquilinoIds,
                inmobiliariaId,
                userId,
                'inquilino'
            );
            assertUniqueContractParties(propietariosIds, inquilinosIds);
            const contratoAnterior = await assertValidContractRenewal(tx, {
                contratoAnteriorId: payload.contratoAnteriorId,
                inmobiliariaId,
                propiedadId: propiedad.id,
                fechaInicio,
                inquilinoIds: inquilinosIds
            });
            await assertPropertyAvailableForPeriod(
                tx,
                propiedad.id,
                fechaInicio,
                fechaFin,
                undefined,
                contratoAnterior?.id
            );
            await assertAgreedCollectionAccount(tx, payload.cuentaCobroAcordadaId, inmobiliariaId, resolveMoneda(payload.moneda));

            const newContract = await tx.contrato.create({
                data: {
                    fechaInicio,
                    fechaFin,
                    estado: getContractStateForDates(
                        fechaInicio,
                        fechaFin
                    ),
                    fechaProximaActualizacion: updateSettings.fechaProximaActualizacion,
                    frecuenciaActualizacionMeses: updateSettings.frecuenciaActualizacionMeses,
                    observaciones: payload.observaciones,
                    rutaArchivoContrato: principalFilePath,
                    propiedadId: propiedad.id,
                    inmobiliariaId,
                    montoAlquiler: new Decimal(payload.montoAlquiler || 0),
                    montoHonorarios: new Decimal(payload.montoHonorarios || 0),
                    moneda: resolveMoneda(payload.moneda),
                    porcentajeHonorarios: new Decimal(payload.porcentajeHonorarios ?? 5),
                    pagaHonorarios: 'PROPIETARIO',
                    diaVencimiento: payload.diaVencimiento ? Number(payload.diaVencimiento) : 10,
                    modalidadCobroInquilino: payload.modalidadCobroInquilino || null,
                    modalidadPagoPropietario: payload.modalidadPagoPropietario || null,
                    cuentaCobroAcordadaId: payload.modalidadCobroInquilino === 'TRANSFERENCIA' ? payload.cuentaCobroAcordadaId || null : null,
                    porcentajeActualizacion: updateSettings.porcentajeActualizacion,
                    tipoAjuste: updateSettings.tipoAjuste,
                    administrado: Boolean(payload.administrado),
                    requiereActualizacion: updateSettings.requiereActualizacion,
                    creadoPorId: userId,
                    contratoAnteriorId: contratoAnterior?.id,
                    ...(payload.serviciosGastos?.length ? {
                        serviciosGastos: {
                            create: payload.serviciosGastos.map((servicioGasto, index) => ({
                                concepto: servicioGasto.concepto,
                                responsable: servicioGasto.responsable,
                                orden: index
                            }))
                        }
                    } : {}),
                    propietarios: {
                        create: propietariosIds.map((id, index) => ({
                            personaId: id,
                            esPrincipal: index === 0
                        }))
                    },
                    inquilinos: {
                        create: inquilinosIds.map((id, index) => ({
                            personaId: id,
                            esPrincipal: index === 0
                        }))
                    }
                }
            });

            if (contractFilePath) {
                await createPrincipalContractDocument(tx, {
                    contratoId: newContract.id,
                    rutaArchivo: contractFilePath,
                    nombreArchivo: req.file?.originalname,
                    observacion: payload.observacionDocumento,
                    creadoPorId: userId
                });
            } else if (draftPrincipal) {
                await createPrincipalContractDocument(tx, {
                    contratoId: newContract.id,
                    rutaArchivo: draftPrincipal.rutaArchivo,
                    nombreArchivo: draftPrincipal.nombreArchivo,
                    observacion: payload.observacionDocumento,
                    creadoPorId: draftPrincipal.creadoPorId || userId
                });
            }

            if (draft) {
                const attachmentsToCarry = draft.adjuntos.filter(attachment =>
                    attachment.tipo !== TipoDocumentoContrato.CONTRATO_PRINCIPAL || Boolean(contractFilePath)
                );
                if (attachmentsToCarry.length) {
                    await tx.adjuntoContrato.createMany({
                        data: attachmentsToCarry.map(attachment => ({
                            contratoId: newContract.id,
                            rutaArchivo: attachment.rutaArchivo,
                            nombreArchivo: attachment.nombreArchivo,
                            tipo: attachment.tipo === TipoDocumentoContrato.CONTRATO_PRINCIPAL
                                ? TipoDocumentoContrato.ADJUNTO
                                : attachment.tipo,
                            fechaDocumento: argentinaTodayAsDate(),
                            esVigente: false,
                            creadoPorId: attachment.creadoPorId || userId
                        }))
                    });
                }
                await tx.borradorContrato.delete({ where: { id: draft.id } });
            }

            await syncPropertyOccupancy(tx, [propiedad.id]);

            if (payload.honorarioInicial && Number(payload.honorarioInicial) > 0) {
                const initialFeePaymentMethod = payload.honorarioInicialMetodoPago || 'EFECTIVO';
                const initialFeeDate = argentinaTodayAsDate();
                const initialFeeAccount = initialFeePaymentMethod === 'EFECTIVO' ? 'CAJA' : 'BANCO';
                // El honorario de alta es un cobro puntual: puede estar en una
                // moneda distinta al alquiler mensual del contrato.
                const initialFeeCurrency = resolveMoneda(payload.monedaHonorarioInicial ?? payload.moneda);
                const initialFeeBankAccount = initialFeeAccount === 'CAJA' ? null : await tx.cuentaBancaria.findFirst({
                    where: { id: payload.honorarioInicialCuentaBancariaId, inmobiliariaId, activa: true, moneda: initialFeeCurrency },
                    select: { id: true }
                });
                if (initialFeeAccount === 'BANCO' && !initialFeeBankAccount) {
                    throw new AppError('Seleccioná una cuenta bancaria activa y de la misma moneda para el honorario inicial.', { statusCode: 400, code: 'BANK_ACCOUNT_REQUIRED' });
                }
                await assertCashPeriodOpen(tx, {
                    inmobiliariaId,
                    fecha: initialFeeDate,
                    cuenta: initialFeeAccount,
                    moneda: initialFeeCurrency,
                    cuentaBancariaId: initialFeeBankAccount?.id
                });
                await tx.movimientoCaja.create({
                    data: {
                        inmobiliariaId,
                        tipo: 'INGRESO',
                        concepto: `Honorarios por Alta de Contrato - ${propiedad.direccion}`,
                        monto: new Decimal(payload.honorarioInicial),
                        moneda: initialFeeCurrency,
                        fecha: initialFeeDate,
                        creadoPorId: userId,
                        contratoId: newContract.id,
                        metodoPago: initialFeePaymentMethod,
                        cuenta: initialFeeAccount,
                        cuentaBancariaId: initialFeeBankAccount?.id
                    }
                });
            }

            await auditService.log({
                usuarioId: userId,
                inmobiliariaId,
                accion: 'CREAR_CONTRATO',
                entidad: 'Contrato',
                entidadId: newContract.id,
                detalle: contratoAnterior
                    ? `Contrato creado como renovación del contrato #${contratoAnterior.id} para propiedad: ${propiedad.direccion}`
                    : `Contrato creado${payload.borradorId ? ` desde borrador #${payload.borradorId}` : ''} para propiedad: ${propiedad.direccion}`
            }, tx);
            return newContract;
        });
        invalidatePerformanceCache(inmobiliariaId);
        res.status(201).json(contract);
    } catch (error) {
        const appError = buildContractCreateError(error, authReq.requestId);
        logger.error('Error creating contract', {
            requestId: authReq.requestId,
            inmobiliariaId,
            userId,
            code: appError.code,
            error
        });

        res.status(appError.statusCode).json({
            message: appError.message,
            code: appError.code,
            details: appError.details,
            requestId: authReq.requestId
        });
    }
});

// Add attachment
router.post('/:id/adjuntos', requirePermission('contratos.editar'), upload.single('archivo'), validateUploadedFileContent, cleanupFailedUpload, validateBody(contractAttachmentSchema), async (req, res) => {
    const { inmobiliariaId, id: userId } = (req as AuthRequest).user!;
    const { id } = req.params;
    const { nombreArchivo, tipo, fechaDocumento, observacion } = req.body;

    if (!req.file) {
        return res.status(400).json({ message: 'No se subió ningún archivo' });
    }

    const file = req.file;
    try {
        const attachment = await submissionOperation(req as AuthRequest, async tx => {
            const contract = await tx.contrato.findFirst({
                where: { id: Number(id), inmobiliariaId }, select: { id: true }
            });
            if (!contract) throw new AppError('Contrato no encontrado', { statusCode: 404, code: 'CONTRACT_NOT_FOUND' });
            const filePath = await commitUploadedFile(file, inmobiliariaId);
            const attachment = await tx.adjuntoContrato.create({
                data: {
                    rutaArchivo: filePath!,
                    nombreArchivo: nombreArchivo || file.originalname,
                    contratoId: Number(id),
                    tipo: tipo === 'ADENDA' ? TipoDocumentoContrato.ADENDA : TipoDocumentoContrato.ADJUNTO,
                    fechaDocumento: fechaDocumento ? parseDateOnly(fechaDocumento) : argentinaTodayAsDate(),
                    observacion: observacion || null,
                    creadoPorId: userId
                }
            });
            await auditService.log({
                usuarioId: userId,
                inmobiliariaId,
                accion: 'AGREGAR_ADJUNTO_CONTRATO',
                entidad: 'Contrato',
                entidadId: Number(id),
                detalle: `${attachment.tipo === TipoDocumentoContrato.ADENDA ? 'Adenda' : 'Adjunto'} agregado: ${attachment.nombreArchivo || file.originalname}`
            }, tx);
            return attachment;
        });
        res.status(201).json(attachment);
    } catch (error) {
        const failure = financialError(error);
        res.status(failure.statusCode).json({ message: failure.message, code: failure.code });
    }
});

// Soft delete (Move to trash)
router.delete('/:id', requirePermission('contratos.eliminar'), async (req, res) => {
    const { inmobiliariaId, id: usuarioId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const contract = await prisma.$transaction(async tx => {
            const current = await tx.contrato.findFirst({ where: { id: Number(id), inmobiliariaId } });
            if (!current) throw new AppError('Contrato no encontrado', { statusCode: 404, code: 'CONTRACT_NOT_FOUND' });
            if (current.estado === 'PAPELERA') throw new AppError('El contrato ya está en la papelera', { statusCode: 409, code: 'CONTRACT_ALREADY_IN_TRASH' });

            const [history, obligations] = await Promise.all([
                getContractFinancialHistory(tx, current.id),
                getContractOutstandingObligations(tx, current.id)
            ]);
            const actas = await tx.actaRescision.count({ where: { contratoId: current.id } });
            const actasLlaves = await tx.actaEntregaLlaves.count({ where: { contratoId: current.id } });
            if (hasContractFinancialHistory(history) || hasContractOutstandingObligations(obligations) || actas > 0 || actasLlaves > 0) {
                throw new AppError('El contrato tiene historial financiero, actas u obligaciones pendientes y no puede enviarse a la papelera. Conservá el historial mediante la rescisión.', {
                    statusCode: 409,
                    code: 'CONTRACT_REQUIRES_RESCISSION',
                    details: { history, obligations }
                });
            }

            await tx.contrato.update({
                where: { id: current.id },
                data: {
                    estadoAnteriorPapelera: current.estado,
                    estado: 'PAPELERA',
                    eliminadoEn: new Date(),
                    actualizadoPorId: usuarioId,
                    version: { increment: 1 }
                }
            });
            await syncPropertyOccupancy(tx, [current.propiedadId]);
            return current;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        await auditService.log({
            usuarioId,
            inmobiliariaId,
            accion: 'ELIMINAR_CONTRATO',
            entidad: 'Contrato',
            entidadId: Number(id),
            detalle: 'Contrato movido a la papelera'
        });

        res.json({ message: 'Contrato movido a la papelera' });
    } catch (error) {
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ message: error.message, code: error.code, details: error.details });
        }
        res.status(500).json({ message: 'Error al eliminar contrato' });
    }
});

// Restore contract
router.post('/:id/restaurar', requirePermission('contratos.restaurar'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const contract = await prisma.contrato.findFirst({
            where: { id: Number(id), inmobiliariaId }
        });

        if (!contract) {
            return res.status(404).json({ message: 'Contrato no encontrado' });
        }

        if (contract.estado !== 'PAPELERA') {
            return res.status(409).json({ message: 'Solo se pueden restaurar contratos que estén en la papelera' });
        }

        const previousState = contract.estadoAnteriorPapelera && contract.estadoAnteriorPapelera !== 'PAPELERA'
            ? contract.estadoAnteriorPapelera
            : null;
        const restoredState = previousState === 'FINALIZADO' || previousState === 'RESCINDIDO' || previousState === 'EN_CIERRE'
            ? previousState
            : getContractStateForDates(contract.fechaInicio, contract.fechaFin);

        await prisma.$transaction(async tx => {
            if (restoredState === 'ACTIVO' || restoredState === 'PROGRAMADO') {
                await assertPropertyAvailableForPeriod(tx, contract.propiedadId, contract.fechaInicio, contract.fechaFin, contract.id);
            }
            await tx.contrato.update({
                where: { id: Number(id) },
                data: {
                    estado: restoredState,
                    estadoAnteriorPapelera: null,
                    eliminadoEn: null,
                    actualizadoPorId: (req as AuthRequest).user!.id,
                    version: { increment: 1 }
                }
            });
            await syncPropertyOccupancy(tx, [contract.propiedadId]);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id,
            inmobiliariaId,
            accion: 'RESTAURAR_CONTRATO',
            entidad: 'Contrato',
            entidadId: Number(id)
        });

        res.json({ message: 'Contrato restaurado con éxito' });
    } catch (error) {
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ message: error.message, code: error.code });
        }
        res.status(500).json({ message: 'Error al restaurar contrato' });
    }
});

// Permanent delete
router.delete('/:id/permanente', requirePermission('contratos.eliminar'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const result = await deleteContractPermanently(Number(id), inmobiliariaId);
        
        await auditService.log({
            usuarioId: (req as AuthRequest).user!.id,
            inmobiliariaId,
            accion: 'ELIMINAR_PERMANENTE_CONTRATO',
            entidad: 'Contrato',
            entidadId: Number(id),
            detalle: 'Eliminación definitiva del contrato'
        });

        res.json({ message: 'Contrato eliminado permanentemente', ...result });
    } catch (error) {
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ message: error.message, code: error.code, details: error.details });
        }
        res.status(500).json({ message: 'Error al eliminar contrato permanentemente' });
    }
});

// Update contract
router.put('/:id', requirePermission('contratos.editar'), upload.single('pdf'), validateUploadedFileContent, cleanupFailedUpload, validateBody(contractUpdateSchema), (req, res, next) => {
    if (req.body.telefonosPersonas?.length) return requirePermission('personas.editar')(req, res, next);
    next();
}, async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;
    const {
        fechaInicio,
        fechaFin,
        fechaActualizacion,
        frecuenciaActualizacionMeses,
        observaciones,
        montoAlquiler,
        montoHonorarios,
        porcentajeHonorarios,
        pagaHonorarios,
        diaVencimiento,
        modalidadCobroInquilino,
        modalidadPagoPropietario,
        cuentaCobroAcordadaId,
        porcentajeActualizacion,
        tipoAjuste,
        administrado,
        requiereActualizacion,
        moneda,
        serviciosGastos,
        observacionDocumento,
        telefonosPersonas,
        version
    } = req.body;

    const uploadedFilePath = await commitUploadedFile(req.file, inmobiliariaId);

    try {
        const contract = await prisma.contrato.findFirst({
            where: { id: Number(id), inmobiliariaId },
            include: { serviciosGastos: { orderBy: { orden: 'asc' } } }
        });

        if (!contract) {
            return res.status(404).json({ message: 'Contrato no encontrado' });
        }

        if (contract.version !== version) {
            assertOptimisticUpdate(0, version, contract.version);
        }

        if (contract.estado === 'PAPELERA') {
            return res.status(409).json({ message: 'Restaurá el contrato antes de editarlo' });
        }

        const updateData: any = {
            actualizadoPorId: (req as AuthRequest).user!.id
        };
        const changes: Record<string, { anterior: unknown; nuevo: unknown }> = {};

        if (fechaInicio) {
            updateData.fechaInicio = parseDateOnly(fechaInicio);
            changes.fechaInicio = { anterior: contract.fechaInicio, nuevo: updateData.fechaInicio };
        }
        if (fechaFin) {
            updateData.fechaFin = parseDateOnly(fechaFin);
            changes.fechaFin = { anterior: contract.fechaFin, nuevo: updateData.fechaFin };
        }
        const updatesScheduling = requiereActualizacion !== undefined;
        if (updatesScheduling && !requiereActualizacion) {
            updateData.requiereActualizacion = false;
            updateData.fechaProximaActualizacion = null;
            updateData.frecuenciaActualizacionMeses = null;
            updateData.porcentajeActualizacion = null;
            updateData.tipoAjuste = null;
            changes.requiereActualizacion = { anterior: contract.requiereActualizacion, nuevo: updateData.requiereActualizacion };
            changes.fechaProximaActualizacion = { anterior: contract.fechaProximaActualizacion, nuevo: updateData.fechaProximaActualizacion };
            changes.frecuenciaActualizacionMeses = { anterior: contract.frecuenciaActualizacionMeses, nuevo: null };
            changes.porcentajeActualizacion = { anterior: contract.porcentajeActualizacion, nuevo: updateData.porcentajeActualizacion };
            changes.tipoAjuste = { anterior: contract.tipoAjuste, nuevo: updateData.tipoAjuste };
        } else if (updatesScheduling && requiereActualizacion) {
            const nextUpdateDate = fechaActualizacion ? parseDateOnly(fechaActualizacion) : contract.fechaProximaActualizacion;
            if (!nextUpdateDate) {
                return res.status(400).json({ message: 'La próxima actualización es obligatoria si el contrato tiene actualización programada.' });
            }

            updateData.requiereActualizacion = true;
            updateData.fechaProximaActualizacion = nextUpdateDate;
            updateData.frecuenciaActualizacionMeses = frecuenciaActualizacionMeses ?? contract.frecuenciaActualizacionMeses;
            updateData.porcentajeActualizacion = porcentajeActualizacion !== undefined
                ? (porcentajeActualizacion ? new Decimal(porcentajeActualizacion) : null)
                : contract.porcentajeActualizacion;
            updateData.tipoAjuste = tipoAjuste !== undefined ? (tipoAjuste || null) : contract.tipoAjuste;
            changes.requiereActualizacion = { anterior: contract.requiereActualizacion, nuevo: updateData.requiereActualizacion };
            changes.fechaProximaActualizacion = { anterior: contract.fechaProximaActualizacion, nuevo: updateData.fechaProximaActualizacion };
            changes.frecuenciaActualizacionMeses = { anterior: contract.frecuenciaActualizacionMeses, nuevo: updateData.frecuenciaActualizacionMeses };
            changes.porcentajeActualizacion = { anterior: contract.porcentajeActualizacion, nuevo: updateData.porcentajeActualizacion };
            changes.tipoAjuste = { anterior: contract.tipoAjuste, nuevo: updateData.tipoAjuste };
        } else if (fechaActualizacion !== undefined) {
            updateData.fechaProximaActualizacion = fechaActualizacion ? parseDateOnly(fechaActualizacion) : null;
            changes.fechaProximaActualizacion = { anterior: contract.fechaProximaActualizacion, nuevo: updateData.fechaProximaActualizacion };
        }
        if (observaciones !== undefined) {
            updateData.observaciones = observaciones;
            changes.observaciones = { anterior: contract.observaciones, nuevo: observaciones };
        }
        if (serviciosGastos !== undefined) {
            changes.serviciosGastos = { anterior: contract.serviciosGastos, nuevo: serviciosGastos };
        }
        if (montoAlquiler) {
            updateData.montoAlquiler = new Decimal(montoAlquiler);
            changes.montoAlquiler = { anterior: contract.montoAlquiler, nuevo: updateData.montoAlquiler };
        }
        if (montoHonorarios !== undefined) {
            updateData.montoHonorarios = new Decimal(montoHonorarios || 0);
            changes.montoHonorarios = { anterior: contract.montoHonorarios, nuevo: updateData.montoHonorarios };
        }
        if (moneda && moneda !== contract.moneda) {
            const [liquidaciones, pagos, movimientosCaja, planesCuotas] = await Promise.all([
                prisma.liquidacion.count({ where: { contratoId: contract.id } }),
                prisma.pago.count({ where: { contratoId: contract.id } }),
                prisma.movimientoCaja.count({ where: { contratoId: contract.id } }),
                prisma.planCuotas.count({ where: { contratoId: contract.id } })
            ]);

            if (liquidaciones > 0 || pagos > 0 || movimientosCaja > 0 || planesCuotas > 0) {
                return res.status(400).json({
                    message: 'No se puede cambiar la moneda del contrato porque ya tiene liquidaciones, pagos, movimientos de caja o planes de cuotas asociados.'
                });
            }

            updateData.moneda = moneda;
            changes.moneda = { anterior: contract.moneda, nuevo: moneda };
        }
        if (porcentajeHonorarios !== undefined) {
            updateData.porcentajeHonorarios = new Decimal(porcentajeHonorarios);
            changes.porcentajeHonorarios = { anterior: contract.porcentajeHonorarios, nuevo: updateData.porcentajeHonorarios };
        }
        if (pagaHonorarios) {
            updateData.pagaHonorarios = pagaHonorarios;
            changes.pagaHonorarios = { anterior: contract.pagaHonorarios, nuevo: pagaHonorarios };
        }
        if (diaVencimiento) {
            updateData.diaVencimiento = Number(diaVencimiento);
            changes.diaVencimiento = { anterior: contract.diaVencimiento, nuevo: updateData.diaVencimiento };
        }
        if (modalidadCobroInquilino !== undefined) {
            updateData.modalidadCobroInquilino = modalidadCobroInquilino || null;
            changes.modalidadCobroInquilino = { anterior: contract.modalidadCobroInquilino, nuevo: updateData.modalidadCobroInquilino };
        }
        if (cuentaCobroAcordadaId !== undefined || (modalidadCobroInquilino !== undefined && modalidadCobroInquilino !== 'TRANSFERENCIA')) {
            updateData.cuentaCobroAcordadaId = (modalidadCobroInquilino ?? contract.modalidadCobroInquilino) === 'TRANSFERENCIA' ? cuentaCobroAcordadaId || null : null;
            changes.cuentaCobroAcordadaId = { anterior: contract.cuentaCobroAcordadaId, nuevo: updateData.cuentaCobroAcordadaId };
        }
        if (modalidadPagoPropietario !== undefined) {
            updateData.modalidadPagoPropietario = modalidadPagoPropietario || null;
            changes.modalidadPagoPropietario = { anterior: contract.modalidadPagoPropietario, nuevo: updateData.modalidadPagoPropietario };
        }
        if (!updatesScheduling && porcentajeActualizacion !== undefined) {
            updateData.porcentajeActualizacion = porcentajeActualizacion ? new Decimal(porcentajeActualizacion) : null;
            changes.porcentajeActualizacion = { anterior: contract.porcentajeActualizacion, nuevo: updateData.porcentajeActualizacion };
        }
        if (!updatesScheduling && tipoAjuste !== undefined) {
            updateData.tipoAjuste = tipoAjuste || null;
            changes.tipoAjuste = { anterior: contract.tipoAjuste, nuevo: updateData.tipoAjuste };
        }
        if (administrado !== undefined) {
            updateData.administrado = administrado === 'true' || administrado === true;
            changes.administrado = { anterior: contract.administrado, nuevo: updateData.administrado };
        }
        if (uploadedFilePath) {
            updateData.rutaArchivoContrato = uploadedFilePath;
            changes.rutaArchivoContrato = { anterior: contract.rutaArchivoContrato, nuevo: updateData.rutaArchivoContrato };
        }

        const nextStartDate = updateData.fechaInicio || contract.fechaInicio;
        const nextEndDate = updateData.fechaFin || contract.fechaFin;
        if (nextStartDate > nextEndDate) {
            throw new AppError('La fecha de fin debe ser posterior o igual a la fecha de inicio', {
                statusCode: 400,
                code: 'INVALID_CONTRACT_DATES'
            });
        }

        if (contract.estado === 'ACTIVO' || contract.estado === 'PROGRAMADO') {
            updateData.estado = getContractStateForDates(nextStartDate, nextEndDate);
            if (updateData.estado !== contract.estado) {
                changes.estado = { anterior: contract.estado, nuevo: updateData.estado };
            }
        }

        const rentChanged = updateData.montoAlquiler !== undefined
            && !new Decimal(updateData.montoAlquiler).equals(contract.montoAlquiler);

        const updated = await prisma.$transaction(async tx => {
            const agreedMethod = updateData.modalidadCobroInquilino !== undefined ? updateData.modalidadCobroInquilino : contract.modalidadCobroInquilino;
            const agreedAccountId = updateData.cuentaCobroAcordadaId !== undefined ? updateData.cuentaCobroAcordadaId : contract.cuentaCobroAcordadaId;
            if (agreedMethod === 'TRANSFERENCIA' && !agreedAccountId) throw new AppError('Seleccioná la cuenta acordada para cobrar las transferencias del inquilino', { statusCode: 400, code: 'AGREED_COLLECTION_ACCOUNT_REQUIRED' });
            await assertAgreedCollectionAccount(tx, agreedAccountId, inmobiliariaId, updateData.moneda || contract.moneda);
            if (updateData.estado === 'ACTIVO' || updateData.estado === 'PROGRAMADO') {
                await assertPropertyAvailableForPeriod(tx, contract.propiedadId, nextStartDate, nextEndDate, contract.id);
            }
            const claim = await tx.contrato.updateMany({
                where: { id: Number(id), inmobiliariaId, version },
                data: { ...updateData, version: { increment: 1 } }
            });
            const currentVersion = claim.count === 0
                ? (await tx.contrato.findFirst({ where: { id: Number(id), inmobiliariaId }, select: { version: true } }))?.version
                : undefined;
            assertOptimisticUpdate(claim.count, version, currentVersion);
            const phoneChanges = await updateContractPhones(tx, {
                contratoId: contract.id, inmobiliariaId,
                usuarioId: (req as AuthRequest).user!.id,
                updates: telefonosPersonas || []
            });
            if (phoneChanges.length) {
                changes.telefonosPersonas = {
                    anterior: phoneChanges.map(change => ({ personaId: change.personaId, telefono: change.anterior })),
                    nuevo: phoneChanges.map(change => ({ personaId: change.personaId, telefono: change.nuevo }))
                };
            }
            if (rentChanged) {
                await tx.actualizacionContrato.create({
                    data: {
                        contratoId: contract.id,
                        montoAnterior: contract.montoAlquiler,
                        montoNuevo: updateData.montoAlquiler,
                        moneda: contract.moneda,
                        fechaProximaAnterior: contract.fechaProximaActualizacion,
                        fechaProximaNueva: updateData.fechaProximaActualizacion
                            || contract.fechaProximaActualizacion
                            || argentinaTodayAsDate(),
                        observaciones: 'Cambio de alquiler registrado desde la edición del contrato',
                        usuarioId: (req as AuthRequest).user!.id
                    }
                });
            }
            if (uploadedFilePath) {
                await createPrincipalContractDocument(tx, {
                    contratoId: contract.id,
                    rutaArchivo: uploadedFilePath,
                    nombreArchivo: req.file?.originalname,
                    observacion: observacionDocumento,
                    creadoPorId: (req as AuthRequest).user!.id
                });
            }
            if (serviciosGastos !== undefined) {
                await tx.servicioGastoContrato.deleteMany({ where: { contratoId: contract.id } });
                if (serviciosGastos.length) {
                    await tx.servicioGastoContrato.createMany({
                        data: serviciosGastos.map((servicioGasto: { concepto: string; responsable: 'INQUILINO' | 'PROPIETARIO' }, index: number) => ({
                            contratoId: contract.id,
                            concepto: servicioGasto.concepto,
                            responsable: servicioGasto.responsable,
                            orden: index
                        }))
                    });
                }
            }
            const result = await tx.contrato.findUniqueOrThrow({
                where: { id: Number(id) },
                include: {
                    propiedad: true,
                    inquilinos: { include: { persona: true } },
                    propietarios: { include: { persona: true } },
                    serviciosGastos: { orderBy: { orden: 'asc' } },
                    adjuntos: {
                        include: { creadoPor: { select: { id: true, nombreCompleto: true } } },
                        orderBy: [{ tipo: 'asc' }, { versionDocumento: 'desc' }, { id: 'desc' }]
                    }
                }
            });
            await syncPropertyOccupancy(tx, [contract.propiedadId]);
            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'ACTUALIZAR_CONTRATO',
                entidad: 'Contrato',
                entidadId: Number(id),
                detalle: compactChanges(changes)
            }, tx);
            return result;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        res.json(updated);
    } catch (error) {
        if (uploadedFilePath) await removeUploadedFile(uploadedFilePath);
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ message: error.message, code: error.code, details: error.details });
        }
        if (isPersonIdentityUniqueConflict(error)) {
            return res.status(409).json({ message: PERSON_IDENTITY_DUPLICATE_MESSAGE, code: PERSON_IDENTITY_DUPLICATE_CODE });
        }
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
            return res.status(409).json({ message: 'Otro usuario modificó el contrato o sus contactos. Cerrá y volvé a abrir la ficha para revisar los datos.', code: 'STALE_WRITE' });
        }
        console.error(error);
        res.status(500).json({ message: 'Error al actualizar contrato' });
    }
});

// Actualizar monto de alquiler con registro de historia
router.post('/:id/actualizar', requirePermission('contratos.editar'), validateBody(contractRentUpdateSchema), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;
    const { montoNuevo, fechaProximaNueva, observaciones, version } = req.body;

    try {
        const contrato = await prisma.contrato.findFirst({
            where: { id: Number(id), inmobiliariaId }
        });

        if (!contrato) {
            return res.status(404).json({ message: 'Contrato no encontrado' });
        }

        if (contrato.version !== version) {
            assertOptimisticUpdate(0, version, contrato.version);
        }

        if (!contrato.requiereActualizacion) {
            return res.status(400).json({ message: 'Este contrato no tiene actualización de alquiler programada.' });
        }

        if (contrato.fechaEntregaLlaves) {
            return res.status(409).json({ message: 'Después de entregar las llaves, ajustá el alquiler final desde su liquidación.', code: 'FINAL_RENT_SCOPE_INVALID' });
        }

        const scheduledFrom = contrato.fechaProximaActualizacion || argentinaTodayAsDate();
        const effectivePeriod = new Date(Date.UTC(scheduledFrom.getUTCFullYear(), scheduledFrom.getUTCMonth(), 1));
        const nextUpdate = parseDateOnly(fechaProximaNueva);
        const nextPeriod = new Date(Date.UTC(effectivePeriod.getUTCFullYear(), effectivePeriod.getUTCMonth() + 1, 1));
        if (nextUpdate < nextPeriod) {
            return res.status(400).json({ message: 'La próxima actualización debe ser posterior al período actualizado.', code: 'INVALID_NEXT_RENT_UPDATE' });
        }
        const newRent = new Decimal(montoNuevo.toString()).toDecimalPlaces(2);

        const result = await prisma.$transaction(async (tx) => {
            const confirmed = await tx.liquidacion.findFirst({
                where: { contratoId: contrato.id, inmobiliariaId, periodo: { gte: effectivePeriod }, estado: 'CONFIRMADA' },
                select: { id: true }
            });
            if (confirmed) {
                throw new AppError('Existe una liquidación confirmada desde ese período. Revisá su ajuste antes de actualizar el contrato.', { statusCode: 409, code: 'CONFIRMED_RENT_PERIOD_REQUIRES_REVIEW' });
            }
            const claim = await tx.contrato.updateMany({
                where: { id: Number(id), inmobiliariaId, version },
                data: {
                    montoAlquiler: newRent,
                    ...(contrato.porcentajeHonorarios != null ? { montoHonorarios: newRent.mul(contrato.porcentajeHonorarios).div(100).toDecimalPlaces(2) } : {}),
                    fechaProximaActualizacion: nextUpdate,
                    actualizadoPorId: (req as AuthRequest).user!.id,
                    version: { increment: 1 }
                }
            });
            const currentVersion = claim.count === 0
                ? (await tx.contrato.findFirst({ where: { id: Number(id), inmobiliariaId }, select: { version: true } }))?.version
                : undefined;
            assertOptimisticUpdate(claim.count, version, currentVersion);

            // Registrar la historia sólo después de reservar la versión del contrato.
            await tx.actualizacionContrato.create({
                data: {
                    contratoId: Number(id),
                    montoAnterior: contrato.montoAlquiler,
                    montoNuevo: newRent,
                    fechaVigencia: effectivePeriod,
                    moneda: contrato.moneda,
                    fechaProximaAnterior: contrato.fechaProximaActualizacion,
                    fechaProximaNueva: parseDateOnly(fechaProximaNueva),
                    observaciones,
                    usuarioId: (req as AuthRequest).user!.id
                }
            });

            const drafts = await tx.liquidacion.findMany({
                where: { contratoId: contrato.id, inmobiliariaId, estado: 'BORRADOR', periodo: { gte: effectivePeriod }, alquilerExcepcional: false },
                orderBy: { periodo: 'asc' }
            });
            for (const draft of drafts) {
                await replaceDraftMonthlyRent(tx, draft, newRent, {
                    alquilerExcepcional: false,
                    motivo: observaciones || `Actualización del contrato vigente desde ${effectivePeriod.toISOString().slice(0, 7)}`
                });
            }

            const actualizado = await tx.contrato.findUniqueOrThrow({
                where: { id: Number(id) },
                include: {
                    propiedad: true,
                    inquilinos: { include: { persona: true } },
                    propietarios: { include: { persona: true } },
                    adjuntos: true,
                    actualizaciones: {
                        orderBy: { fechaActualizacion: 'desc' },
                        include: { usuario: true }
                    }
                }
            });

            await auditService.log({
                usuarioId: (req as AuthRequest).user!.id,
                inmobiliariaId,
                accion: 'ACTUALIZAR_ALQUILER_CON_HISTO',
                entidad: 'Contrato',
                entidadId: Number(id),
                detalle: `Actualización de monto de alquiler: ${formatCurrency(contrato.montoAlquiler.toString(), contrato.moneda)} -> ${formatCurrency(montoNuevo, contrato.moneda)}`
            }, tx);
            return actualizado;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        invalidatePerformanceCache(inmobiliariaId);
        res.json(result);
    } catch (error) {
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ message: error.message, code: error.code, details: error.details });
        }
        console.error('Error al actualizar monto de contrato:', error);
        res.status(500).json({ message: 'Error al actualizar contrato' });
    }
});

export default router;

