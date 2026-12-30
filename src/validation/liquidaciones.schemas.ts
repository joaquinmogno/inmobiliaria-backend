import { outgoingPaymentMethodSchema, optionalCardId } from '../services/credit-card.service';
import { z } from 'zod';
import {
    dateOnlyString,
    nonNegativeDecimal,
    nonNegativeMoney,
    optionalDateOnlyString,
    optionalText,
    positiveMoney,
    requiredText
} from '../middlewares/validation.middleware';
import { optimisticVersionSchema } from '../utils/optimistic-lock';

export const liquidacionCreateSchema = z.object({
    contratoId: z.coerce.number().int().positive('Contrato inválido'),
    periodo: dateOnlyString('El período').refine(value => value.endsWith('-01'), {
        message: 'El período debe comenzar el día 01'
    }),
    montoHonorarios: nonNegativeMoney('El monto de honorarios').optional(),
    porcentajeHonorarios: z.preprocess(value => value === '' ? undefined : value, nonNegativeDecimal('El porcentaje de honorarios').max(100).optional()),
    cuotasIds: z.array(z.coerce.number().int().positive()).optional()
});

export const movimientoSchema = z.object({
    tipo: z.enum(['INGRESO', 'DESCUENTO', 'EGRESO']),
    concepto: requiredText('El concepto', 255),
    monto: positiveMoney('El monto'),
    moneda: z.enum(['ARS', 'USD']).optional(),
    observaciones: optionalText(1000),
    esParaInmobiliaria: z.boolean().optional().default(false),
    expectedVersion: z.coerce.number().int().positive().optional()
});

export const notaLiquidacionSchema = z.object({
    notaLiquidacion: z.string().trim().max(3000, 'La nota no puede superar los 3000 caracteres').nullable().transform(value => value || null),
    destinatarioNotaLiquidacion: z.enum(['INQUILINO', 'PROPIETARIO', 'AMBOS']),
    expectedVersion: optimisticVersionSchema
});

export const notaInternaContratoSchema = z.object({
    texto: z.string().trim().max(3000, 'La nota interna no puede superar los 3000 caracteres').nullable().transform(value => value || null),
    expectedVersion: optimisticVersionSchema
}).strict();

export const honorariosSchema = z.object({
    montoHonorarios: nonNegativeMoney('El monto de honorarios').optional(),
    porcentajeHonorarios: z.preprocess(value => value === '' ? undefined : value, nonNegativeDecimal('El porcentaje de honorarios').max(100).optional()),
    motivo: requiredText('El motivo del cambio', 1000).refine(value => value.length >= 5, { message: 'El motivo debe tener al menos 5 caracteres' }),
    expectedVersion: z.coerce.number().int().positive().optional()
}).refine(data => data.montoHonorarios !== undefined || data.porcentajeHonorarios !== undefined, {
    message: 'Debe indicar monto o porcentaje de honorarios'
}).refine(data => data.montoHonorarios === undefined || data.porcentajeHonorarios === undefined, {
    message: 'Indicá un porcentaje o un importe fijo, no ambos'
});

export const alquilerBorradorSchema = z.object({
    montoNuevo: positiveMoney('El nuevo alquiler'),
    alcance: z.enum(['SOLO_PERIODO', 'DESDE_PERIODO']),
    motivo: requiredText('El motivo del cambio', 1000).refine(value => value.length >= 5, { message: 'El motivo debe tener al menos 5 caracteres' }),
    fechaProximaNueva: optionalDateOnlyString('La próxima actualización'),
    porcentajeAplicado: z.preprocess(value => value === '' ? undefined : value, nonNegativeDecimal('El porcentaje aplicado').max(999).optional()),
    expectedVersion: optimisticVersionSchema,
    expectedContractVersion: optimisticVersionSchema.optional()
}).superRefine((data, ctx) => {
    if (data.alcance === 'DESDE_PERIODO' && !data.expectedContractVersion) {
        ctx.addIssue({ code: 'custom', path: ['expectedContractVersion'], message: 'Actualizá los datos del contrato antes de guardar el nuevo alquiler' });
    }
});

export const pagoPropietarioSchema = z.object({
    monto: positiveMoney('El monto a pagar'),
    moneda: z.enum(['ARS', 'USD']).optional(),
    fechaPago: optionalDateOnlyString('La fecha de pago'),
    metodoPago: outgoingPaymentMethodSchema.optional().default('EFECTIVO'),
    tarjetaId: optionalCardId,
    cuentaBancariaId: z.coerce.number().int().positive().optional(),
    propietarioId: z.coerce.number().int().positive('Propietario inválido'),
    comprobante: optionalText(120),
    observaciones: optionalText(1000),
    motivoAdelanto: optionalText(1000),
    expectedVersion: z.coerce.number().int().positive().optional()
});

export const ajusteLiquidacionSchema = z.object({
    expectedVersion: z.coerce.number().int().positive().optional(),
    tipo: z.enum(['CREDITO', 'DEBITO']),
    concepto: requiredText('El concepto', 255),
    motivo: requiredText('El motivo', 1000).refine(value => value.length >= 5, { message: 'El motivo debe tener al menos 5 caracteres' }),
    // El operador informa importes positivos. El backend define el signo según
    // el tipo para impedir que el comprobante y los saldos se contradigan.
    montoInquilino: nonNegativeMoney('El importe del inquilino').optional().default(0),
    montoPropietario: nonNegativeMoney('El importe del propietario').optional().default(0),
    destinoCredito: z.enum(['DEVOLUCION', 'SALDO_A_FAVOR', 'COMPENSACION']).optional(),
    liquidacionDestinoId: z.coerce.number().int().positive('Liquidación destino inválida').optional(),
    fechaDevolucion: optionalDateOnlyString('La fecha de devolución'),
    metodoDevolucion: outgoingPaymentMethodSchema.optional().default('EFECTIVO'),
    tarjetaIdDevolucion: optionalCardId,
    cuentaBancariaIdDevolucion: z.coerce.number().int().positive().optional(),
    observacionesDevolucion: optionalText(1000)
}).refine(data => data.montoInquilino > 0 || data.montoPropietario > 0, {
    message: 'El ajuste debe afectar al inquilino o al propietario'
}).superRefine((data, ctx) => {
    if (data.tipo !== 'CREDITO' && data.destinoCredito) {
        ctx.addIssue({ code: 'custom', path: ['destinoCredito'], message: 'Sólo una nota de crédito puede generar devolución, saldo a favor o compensación' });
    }
    if (data.destinoCredito === 'COMPENSACION' && !data.liquidacionDestinoId) {
        ctx.addIssue({ code: 'custom', path: ['liquidacionDestinoId'], message: 'Elegí la liquidación a compensar' });
    }
    if (data.destinoCredito !== 'COMPENSACION' && data.liquidacionDestinoId) {
        ctx.addIssue({ code: 'custom', path: ['liquidacionDestinoId'], message: 'Sólo indicá una liquidación destino al compensar un crédito' });
    }
    if (data.destinoCredito === 'DEVOLUCION' && ['TRANSFERENCIA', 'CHEQUE'].includes(data.metodoDevolucion) && !data.cuentaBancariaIdDevolucion) {
        ctx.addIssue({ code: 'custom', path: ['cuentaBancariaIdDevolucion'], message: 'Seleccioná una cuenta bancaria para la devolución.' });
    }
});

export const aplicarCreditoInquilinoSchema = z.object({
    liquidacionDestinoId: z.coerce.number().int().positive('Liquidación destino inválida'),
    monto: positiveMoney('El monto a aplicar')
});

export const anulacionPagoPropietarioSchema = z.object({
    motivo: requiredText('El motivo', 1000).refine(value => value.trim().length >= 5, {
        message: 'El motivo debe tener al menos 5 caracteres'
    })
});

export const generarPeriodoSchema = z.object({
    periodo: dateOnlyString('El período').refine(value => value.endsWith('-01'), {
        message: 'El período debe comenzar el día 01'
    }),
    contratoIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
    selecciones: z.array(z.object({
        contratoId: z.coerce.number().int().positive(),
        contratoVersion: z.coerce.number().int().positive().optional(),
        cuotasVencidasIds: z.array(z.coerce.number().int().positive()).max(100).optional(),
        cuotasVencidasRevisadas: z.boolean().optional()
    })).max(200).optional()
});

export const confirmacionLiquidacionSchema = z.object({
    expectedVersion: z.coerce.number().int().positive().optional()
});

export const decisionLiquidacionMensualSchema = z.object({
    contratoId: z.coerce.number().int().positive('Contrato inválido'),
    periodo: dateOnlyString('El período').refine(value => value.endsWith('-01'), {
        message: 'El período debe comenzar el día 01'
    }),
    motivo: requiredText('El motivo', 500).refine(value => value.length >= 5, {
        message: 'El motivo debe tener al menos 5 caracteres'
    })
});

export const reabrirDecisionLiquidacionMensualSchema = decisionLiquidacionMensualSchema.pick({
    contratoId: true,
    periodo: true
});
