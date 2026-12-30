import { issuedCreditAmounts } from '../services/tenant-credit.service';
import { Router } from 'express';
import { prisma } from '../prisma';
import { AuthRequest } from '../middlewares/auth.middleware';
import PDFDocument from 'pdfkit';
import type PDFKit from 'pdfkit';
import { requirePermission } from '../middlewares/permissions.middleware';
import { getContractDebtSummary } from '../services/debt.service';
import { argentinaTodayAsDate } from '../utils/argentina-date';
import {
    drawRentAccountPdf,
    drawCurrencyTotalsPdf,
    groupPdfAmountsByCurrency,
    drawDebtSummaryPdf,
    drawLiquidationNotePdf,
    drawPaymentRowsPdf,
    ensurePdfSpace,
    formatCurrencyPdf,
    formatDatePdf,
    formatPeriodPdf
} from '../services/liquidacion-pdf.service';
import { readLiquidationVoucherSnapshot, restoreVoucherSnapshotCurrencies, voucherSnapshotToPdfData } from '../services/liquidation-voucher.service';
import { getLiquidationCurrencySummaries } from '../services/liquidation-currency.service';

const router = Router();

const requestedVoucherVersion = (value: unknown) => {
    if (value === undefined) return 1;
    const version = Number(value);
    if (!Number.isInteger(version) || version < 1) {
        throw Object.assign(new Error('La versión del comprobante no es válida'), { statusCode: 400, code: 'INVALID_VOUCHER_VERSION' });
    }
    return version;
};

// La dirección sola no identifica una unidad cuando un propietario tiene más
// de un inmueble en el mismo edificio. El comprobante conserva estos datos
// desde su fotografía histórica cuando se consulta una versión emitida.
const formatVoucherProperty = (liquidacion: any) => {
    const property = liquidacion?.contrato?.propiedad;
    const address = liquidacion?.propiedadDireccion || property?.direccion || '-';
    return [
        address,
        property?.piso ? `Piso ${property.piso}` : null,
        property?.departamento ? `Depto. ${property.departamento}` : null
    ].filter(Boolean).join(' · ');
};

const drawVoucherCorrectionsPdf = (
    doc: PDFKit.PDFDocument,
    initialY: number,
    pageWidth: number,
    snapshot: ReturnType<typeof readLiquidationVoucherSnapshot>,
    moneyPdf: (amount: number) => string,
    recipient: 'INQUILINO' | 'PROPIETARIO'
) => {
    if (!snapshot?.ajustes.length) return initialY;
    const original = recipient === 'INQUILINO'
        ? snapshot.totalesOriginales.netoACobrar
        : snapshot.totalesOriginales.montoPropietario;
    const corrected = recipient === 'INQUILINO'
        ? snapshot.liquidacion.totales.netoACobrar
        : snapshot.liquidacion.totales.montoPropietario;
    const impactKey = recipient === 'INQUILINO' ? 'impactoInquilino' : 'impactoPropietario';
    let y = ensurePdfSpace(doc, initialY, 105);
    const accent = recipient === 'INQUILINO' ? '#4F46E5' : '#0F766E';

    doc.fillColor(accent).fontSize(11).font('Helvetica-Bold')
        .text(`CORRECCIONES DEL COMPROBANTE · V${snapshot.version}`, 50, y);
    doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(accent).lineWidth(1).stroke();
    y += 22;
    doc.rect(50, y, pageWidth, 22).fill('#F8FAFC');
    doc.fillColor('#475569').fontSize(9).font('Helvetica-Bold')
        .text('IMPORTE ORIGINAL', 58, y + 7)
        .text(moneyPdf(original), 50 + pageWidth - 120, y + 7, { width: 110, align: 'right' });
    y += 28;

    snapshot.ajustes.forEach(ajuste => {
        y = ensurePdfSpace(doc, y, 54);
        const impact = ajuste[impactKey];
        const documentedAmount = recipient === 'INQUILINO'
            ? (ajuste.montoInquilino ?? Math.abs(impact))
            : (ajuste.montoPropietario ?? Math.abs(impact));
        const sign = ajuste.tipo === 'CREDITO' ? '−' : '+';
        doc.fillColor('#111827').fontSize(9).font('Helvetica-Bold')
            .text(`${ajuste.tipo === 'CREDITO' ? 'Nota de crédito' : 'Nota de débito'} #${ajuste.id}: ${ajuste.concepto}`, 58, y, { width: pageWidth - 145 });
        doc.fillColor(ajuste.tipo === 'DEBITO' ? '#065F46' : '#991B1B').text(`${sign}${moneyPdf(documentedAmount)}`, 50 + pageWidth - 100, y, { width: 90, align: 'right' });
        doc.fillColor('#4B5563').font('Helvetica')
            .text(`Motivo: ${ajuste.motivo}`, 58, y + 13, { width: pageWidth - 16 })
            .text(`Emitido por ${ajuste.creadoPor.nombreCompleto} · ${formatDatePdf(ajuste.fechaCreacion)}`, 58, y + 26, { width: pageWidth - 16 });
        y += 42;
    });

    y = ensurePdfSpace(doc, y, 30);
    doc.rect(50, y, pageWidth, 24).fill(accent);
    doc.fillColor('white').fontSize(9).font('Helvetica-Bold')
        .text('TOTAL CORREGIDO', 58, y + 7)
        .text(moneyPdf(corrected), 50 + pageWidth - 120, y + 7, { width: 110, align: 'right' });
    return y + 36;
};

// ─── PDF Inquilino (Comprobante de pago) ─────────────────────────────────────
router.get('/:id/pdf', requirePermission('liquidaciones.ver'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const liquidacionViva = await prisma.liquidacion.findFirst({
            where: { id: Number(id), inmobiliariaId },
            include: {
                movimientos: true,
                contrato: {
                    include: {
                        propiedad: true,
                        cuentaCobroAcordada: { select: { banco: true, nombre: true } },
                        inquilinos: { include: { persona: true } },
                        propietarios: { include: { persona: true } }
                    }
                },
                propietarioPago: true,
                creditosInquilinoOrigen: issuedCreditAmounts,
                pagos: { where: { anuladoEn: null } },
                aplicacionesCredito: {
                    include: { creditoInquilino: { include: { ajusteLiquidacion: { select: { id: true, concepto: true } } } } }
                },
                ajustes: { include: { creditoInquilino: true }, orderBy: { fechaCreacion: 'asc' } }
            }
        });

        if (!liquidacionViva) return res.status(404).json({ message: 'Liquidación no encontrada' });
        const versionComprobante = requestedVoucherVersion(req.query.version);
        const comprobante = await prisma.comprobanteLiquidacion.findFirst({
            where: { liquidacionId: liquidacionViva.id, version: versionComprobante },
            select: { version: true, fotografia: true, fechaEmision: true }
        });
        if (req.query.version !== undefined && !comprobante) {
            return res.status(404).json({ message: 'No existe esa versión del comprobante', code: 'VOUCHER_VERSION_NOT_FOUND' });
        }
        const storedSnapshot = readLiquidationVoucherSnapshot(comprobante?.fotografia);
        const snapshot = storedSnapshot ? await restoreVoucherSnapshotCurrencies(storedSnapshot, prisma) : null;
        const liquidacion: any = snapshot ? voucherSnapshotToPdfData(snapshot) : liquidacionViva;
        const moneyPdf = (amount: number, moneda = liquidacion.moneda) => formatCurrencyPdf(amount, moneda);
        const currencySummaries = getLiquidationCurrencySummaries(liquidacion);
        const deudaAnterior = snapshot?.deudaAnterior || await getContractDebtSummary(liquidacion.contratoId, inmobiliariaId, Number(id));

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="comprobante-inquilino-${id}.pdf"`);
        doc.pipe(res);

        const INDIGO = '#4F46E5';
        const GRAY = '#6B7280';
        const LIGHT_GRAY = '#F9FAFB';
        const pageWidth = doc.page.width - 100;

        // Header
        doc.rect(50, 50, pageWidth, 80).fill(INDIGO);
        doc.fillColor('white').fontSize(20).font('Helvetica-Bold')
            .text('COMPROBANTE DE ALQUILER', 70, 68, { width: pageWidth - 20 });
        doc.fontSize(12).font('Helvetica')
            .text(`Período: ${formatPeriodPdf(liquidacion.periodo).toUpperCase()}`, 70, 95);
        doc.fontSize(10)
            .text(`N° ${String(liquidacion.id).padStart(6, '0')}  |  ${snapshot ? `Comprobante V${snapshot.version}` : 'Sin versión histórica'}  |  Estado: ${liquidacion.estado}`, 70, 112);

        // Datos contrato
        doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('DATOS DEL CONTRATO', 50, 150);
        doc.moveTo(50, 164).lineTo(50 + pageWidth, 164).strokeColor(INDIGO).lineWidth(1).stroke();

        const col1 = 50, col2 = 310;
        let y = 172;

        const field = (label: string, value: string, x: number, yPos: number) => {
            doc.fillColor(GRAY).fontSize(8).font('Helvetica').text(label.toUpperCase(), x, yPos);
            doc.fillColor('#111827').fontSize(10).font('Helvetica-Bold').text(value, x, yPos + 12);
        };

        const liqAny = liquidacion as any;
        field('Inmueble', formatVoucherProperty(liqAny), col1, y);
        const pPrincipal = liqAny.propietarioNombre
            || liqAny.propietarioPago?.nombreCompleto
            || liqAny.contrato?.propietarios?.find((p: any) => p.esPrincipal)?.persona.nombreCompleto
            || '-';
        field('Propietario', pPrincipal, col2, y);
        y += 40;
        const iPrincipal = liqAny.inquilinoNombre
            || liqAny.contrato?.inquilinos?.find((i: any) => i.esPrincipal)?.persona.nombreCompleto
            || '-';
        field('Inquilino', iPrincipal, col1, y);
        field('Fecha de Emisión', formatDatePdf(snapshot?.emitidoEn || liquidacion.fechaCreacion), col2, y);
        y += 40;
        field(
            'Próxima Actualización',
            liqAny.contrato?.requiereActualizacion ? formatDatePdf(liqAny.contrato?.fechaProximaActualizacion) : 'No programada',
            col1,
            y
        );
        field('Fin de contrato', formatDatePdf(liqAny.contrato?.fechaFin), col2, y);
        y += 40;
        field('Vencimiento de pago', formatDatePdf(liqAny.fechaVencimiento), col1, y);
        field('Cobro acordado', liqAny.contrato?.modalidadCobroInquilino || 'Sin acordar', col2, y);
        y += 40;
        field('Pago al propietario acordado', liqAny.contrato?.modalidadPagoPropietario || 'Sin acordar', col1, y);
        if (liqAny.contrato?.modalidadCobroInquilino === 'TRANSFERENCIA') {
            const account = liqAny.contrato?.cuentaCobroAcordada;
            field('Cuenta de cobro acordada', account ? `${account.banco} · ${account.nombre}` : 'No definida', col2, y);
        }
        y += 40;
        if (liqAny.contrato?.modalidadPagoPropietario === 'TRANSFERENCIA') {
            const ownerAlias = liqAny.contrato?.propietarios?.find((item: any) => item.esPrincipal)?.persona?.aliasBancario;
            field('Alias del propietario', ownerAlias || 'No definido', col1, y);
            y += 40;
        }
        y += 10;

        // Ingresos
        doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('INGRESOS', 50, y);
        doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
        y += 22;

        doc.rect(50, y, pageWidth, 20).fill(LIGHT_GRAY);
        doc.fillColor(GRAY).fontSize(8).font('Helvetica-Bold')
            .text('CONCEPTO', 58, y + 6)
            .text('MONTO', 50 + pageWidth - 80, y + 6, { width: 70, align: 'right' });
        y += 20;

        liqAny.movimientos.filter((m: any) => m.tipo === 'INGRESO').forEach((m: any) => {
            doc.fontSize(9).font('Helvetica');
            const rowHeight = Math.max(20, doc.heightOfString(m.concepto, { width: pageWidth - 145 }) + 10);
            y = ensurePdfSpace(doc, y, rowHeight + 10);
            doc.fillColor('#111827').text(m.concepto, 58, y + 5, { width: pageWidth - 145 });
            doc.text(moneyPdf(Number(m.monto), m.moneda), 50 + pageWidth - 125, y + 5, { width: 115, align: 'right' });
            doc.moveTo(50, y + rowHeight - 2).lineTo(50 + pageWidth, y + rowHeight - 2).strokeColor('#E5E7EB').lineWidth(0.5).stroke();
            y += rowHeight;
        });

        y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'SUBTOTAL INGRESOS',
            currencySummaries.map(summary => ({ moneda: summary.moneda, monto: summary.totalIngresos })),
            { background: '#ECFDF5', color: '#065F46' });

        // Descuentos
        const descuentos = liquidacion.movimientos.filter((m: any) => m.tipo === 'DESCUENTO');
        if (descuentos.length > 0) {
            y = ensurePdfSpace(doc, y, 80);
            doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('EGRESOS / DESCUENTOS', 50, y);
            doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
            y += 22;

            doc.rect(50, y, pageWidth, 20).fill(LIGHT_GRAY);
            doc.fillColor(GRAY).fontSize(8).font('Helvetica-Bold')
                .text('CONCEPTO', 58, y + 6)
                .text('MONTO', 50 + pageWidth - 80, y + 6, { width: 70, align: 'right' });
            y += 20;

            descuentos.forEach((m: any) => {
                doc.fontSize(9).font('Helvetica');
                const rowHeight = Math.max(20, doc.heightOfString(m.concepto, { width: pageWidth - 145 }) + 10);
                y = ensurePdfSpace(doc, y, rowHeight + 10);
                doc.fillColor('#111827').text(m.concepto, 58, y + 5, { width: pageWidth - 145 });
                doc.fillColor('#DC2626').text(`(${moneyPdf(Number(m.monto), m.moneda)})`, 50 + pageWidth - 125, y + 5, { width: 115, align: 'right' });
                doc.moveTo(50, y + rowHeight - 2).lineTo(50 + pageWidth, y + rowHeight - 2).strokeColor('#E5E7EB').lineWidth(0.5).stroke();
                y += rowHeight;
            });

            y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'SUBTOTAL DESCUENTOS',
                currencySummaries.map(summary => ({ moneda: summary.moneda, monto: summary.totalDescuentos })),
                { background: '#FEF2F2', color: '#991B1B', discount: true });
        }

        if (Number(liquidacion.montoAlquilerAnticipado) > 0) {
            y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'ALQUILER CUBIERTO POR ANTICIPO AL PROPIETARIO',
                currencySummaries.filter(s => s.alquilerAnticipado > 0).map(s => ({ moneda: s.moneda, monto: s.alquilerAnticipado })), { background: '#ECFDF5', color: '#065F46' });
            y = ensurePdfSpace(doc, y, 34);
            doc.fillColor('#475569').fontSize(9).font('Helvetica').text(`Recibido por el propietario${liquidacion.anticipoAlquiler ? ` el ${formatDatePdf(liquidacion.anticipoAlquiler.fechaPago)}` : ''}. Aplicación del anticipo sin un nuevo cobro.`, 58, y, { width: pageWidth - 16 });
            y += 30;
        }
        // Neto
        y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'NETO A PAGAR',
            currencySummaries.map(summary => ({ moneda: summary.moneda, monto: Math.max(0, summary.netoACobrar - summary.alquilerAnticipado) })),
            { background: INDIGO, color: 'white', prominent: true });

        y = drawVoucherCorrectionsPdf(doc, y, pageWidth, snapshot, moneyPdf, 'INQUILINO');
        y = drawLiquidationNotePdf(doc, y, pageWidth, liquidacion, 'INQUILINO');
        y = ensurePdfSpace(doc, y, 60);

        // Pagos
        if (liqAny.pagos && liqAny.pagos.length > 0) {
            doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('PAGOS REGISTRADOS', 50, y);
            doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
            y += 22;

            y = drawPaymentRowsPdf(doc, y, pageWidth, liqAny.pagos, moneyPdf);
        }

        const creditApplications = liqAny.aplicacionesCredito || [];
        if (creditApplications.length > 0) {
            y = ensurePdfSpace(doc, y, 52);
            doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('SALDOS A FAVOR APLICADOS', 50, y);
            doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
            y += 22;
            creditApplications.forEach((application: any) => {
                doc.fillColor('#111827').fontSize(9).font('Helvetica')
                    .text(`Crédito #${application.creditoInquilinoId} · ${application.creditoInquilino.ajusteLiquidacion.concepto}`, 58, y + 5)
                    .text(moneyPdf(Number(application.monto)), 50 + pageWidth - 80, y + 5, { width: 70, align: 'right' });
                y += 20;
            });
        }

        const creditNotes = (liqAny.ajustes || []).filter((adjustment: any) => adjustment.creditoInquilino);
        if (creditNotes.length > 0) {
            y = ensurePdfSpace(doc, y, 44);
            const lastCredit = creditNotes[creditNotes.length - 1];
            const credit = lastCredit.creditoInquilino;
            const destination = credit.estado === 'DEVUELTO' ? 'devuelto al inquilino' : credit.estado === 'APLICADO' ? 'compensado por completo' : `saldo a favor disponible: ${moneyPdf(Number(credit.saldoPendiente))}`;
            doc.fillColor('#065F46').fontSize(9).font('Helvetica-Bold')
                .text(`NOTA DE CRÉDITO #${lastCredit.id}: ${lastCredit.concepto}`, 58, y)
                .font('Helvetica').text(destination, 58, y + 13);
            y += 30;
        }

        // Cada cobro cancela sólo el saldo de su moneda.
        const pendingAmounts = currencySummaries.filter(summary => summary.saldoInquilino > 0)
            .map(summary => ({ moneda: summary.moneda, monto: summary.saldoInquilino }));
        if (pendingAmounts.length) {
            y = drawCurrencyTotalsPdf(doc, y + 10, pageWidth, 'SALDO PENDIENTE', pendingAmounts,
                { background: '#FEF2F2', color: '#991B1B' });
        }

        if (deudaAnterior.totalDeuda > 0) {
            y = drawDebtSummaryPdf(doc, y + 12, pageWidth, deudaAnterior, moneyPdf);
            const previousAmounts = deudaAnterior.detalle.length
                ? deudaAnterior.detalle.map(item => ({ moneda: item.moneda, monto: item.deuda }))
                : [{ moneda: deudaAnterior.moneda, monto: deudaAnterior.totalDeuda }];
            y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'TOTAL A REGULARIZAR',
                groupPdfAmountsByCurrency([...pendingAmounts, ...previousAmounts], liquidacion.moneda),
                { background: '#7F1D1D', color: 'white', prominent: true });
        }

        y = drawRentAccountPdf(doc, y, pageWidth, snapshot?.cuentaAlquiler);

        // Footer
        doc.fillColor(GRAY).fontSize(8).font('Helvetica')
            .text(snapshot
                ? `Comprobante V${snapshot.version} emitido el ${formatDatePdf(snapshot.emitidoEn)} · Información congelada a esa fecha`
                : `Documento generado el ${formatDatePdf(argentinaTodayAsDate())} · Sin fotografía histórica`, 50, doc.page.height - 60, {
                width: pageWidth, align: 'center'
            });

        doc.end();
    } catch (error) {
        console.error('Error generating PDF inquilino:', error);
        if (!res.headersSent) res.status(500).json({ message: 'Error al generar el PDF' });
    }
});

// ─── PDF Propietario (Liquidación con honorarios y datos del contrato) ────────
router.get('/:id/pdf-propietario', requirePermission('liquidaciones.ver'), async (req, res) => {
    const { inmobiliariaId } = (req as AuthRequest).user!;
    const { id } = req.params;

    try {
        const liquidacionViva = await prisma.liquidacion.findFirst({
            where: { id: Number(id), inmobiliariaId },
            include: {
                movimientos: true,
                contrato: {
                    include: {
                        propiedad: true,
                        cuentaCobroAcordada: { select: { banco: true, nombre: true } },
                        inquilinos: { include: { persona: true } },
                        propietarios: { include: { persona: true } }
                    }
                },
                propietarioPago: true,
                creditosInquilinoOrigen: issuedCreditAmounts,
                pagos: { where: { anuladoEn: null } },
                pagosPropietario: { where: { anuladoEn: null }, include: { movimientoCaja: { include: { cuentaBancaria: true } } } }
            }
        });

        if (!liquidacionViva) return res.status(404).json({ message: 'Liquidación no encontrada' });
        const versionComprobante = requestedVoucherVersion(req.query.version);
        const comprobante = await prisma.comprobanteLiquidacion.findFirst({
            where: { liquidacionId: liquidacionViva.id, version: versionComprobante },
            select: { version: true, fotografia: true, fechaEmision: true }
        });
        if (req.query.version !== undefined && !comprobante) {
            return res.status(404).json({ message: 'No existe esa versión del comprobante', code: 'VOUCHER_VERSION_NOT_FOUND' });
        }
        const storedSnapshot = readLiquidationVoucherSnapshot(comprobante?.fotografia);
        const snapshot = storedSnapshot ? await restoreVoucherSnapshotCurrencies(storedSnapshot, prisma) : null;
        const liquidacion: any = snapshot ? voucherSnapshotToPdfData(snapshot) : liquidacionViva;
        const moneyPdf = (amount: number, moneda = liquidacion.moneda) => formatCurrencyPdf(amount, moneda);
        const currencySummaries = getLiquidationCurrencySummaries(liquidacion);
        const deudaAnterior = snapshot?.deudaAnterior || await getContractDebtSummary(liquidacion.contratoId, inmobiliariaId, Number(id));

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="liquidacion-propietario-${id}.pdf"`);
        doc.pipe(res);

        const contrato = liquidacion.contrato as any;
        const TEAL = '#0F766E';
        const INDIGO = '#4F46E5';
        const GRAY = '#6B7280';
        const LIGHT_GRAY = '#F9FAFB';
        const pageWidth = doc.page.width - 100;

        // Header (color verde-teal para diferenciar del PDF del inquilino)
        doc.rect(50, 50, pageWidth, 80).fill(TEAL);
        doc.fillColor('white').fontSize(18).font('Helvetica-Bold')
            .text('LIQUIDACIÓN — COMPROBANTE PROPIETARIO', 70, 64, { width: pageWidth - 20 });
        doc.fontSize(12).font('Helvetica')
            .text(`Período: ${formatPeriodPdf(liquidacion.periodo).toUpperCase()}`, 70, 95);
        doc.fontSize(10)
            .text(`N° ${String(liquidacion.id).padStart(6, '0')}  |  ${snapshot ? `Comprobante V${snapshot.version}` : 'Sin versión histórica'}  |  Estado: ${liquidacion.estado}`, 70, 112);

        // Datos contrato (ampliados)
        doc.fillColor(TEAL).fontSize(11).font('Helvetica-Bold').text('DATOS DEL CONTRATO', 50, 150);
        doc.moveTo(50, 164).lineTo(50 + pageWidth, 164).strokeColor(TEAL).lineWidth(1).stroke();

        const col1 = 50, col2 = 310;
        let y = 172;

        const field = (label: string, value: string, x: number, yPos: number) => {
            doc.fillColor(GRAY).fontSize(8).font('Helvetica').text(label.toUpperCase(), x, yPos);
            doc.fillColor('#111827').fontSize(10).font('Helvetica-Bold').text(value, x, yPos + 12);
        };

        const liqAnyProp = liquidacion as any;
        field('Inmueble', formatVoucherProperty(liqAnyProp), col1, y);
        const pPrincipal = liqAnyProp.propietarioNombre
            || (liquidacion as any).propietarioPago?.nombreCompleto
            || contrato?.propietarios?.find((p: any) => p.esPrincipal)?.persona.nombreCompleto
            || '-';
        field('Propietario', pPrincipal, col2, y);
        y += 40;
        const iPrincipal = liqAnyProp.inquilinoNombre
            || contrato?.inquilinos?.find((i: any) => i.esPrincipal)?.persona.nombreCompleto
            || '-';
        field('Inquilino', iPrincipal, col1, y);
        field('Fecha de Emisión', formatDatePdf(snapshot?.emitidoEn || liquidacion.fechaCreacion), col2, y);
        y += 40;
        field('Vencimiento del Contrato', formatDatePdf(contrato?.fechaFin), col1, y);
        field(
            'Próxima Actualización',
            contrato?.requiereActualizacion ? formatDatePdf(contrato?.fechaProximaActualizacion) : 'No programada',
            col2,
            y
        );
        y += 40;

        field('Vencimiento de pago', formatDatePdf(liquidacion.fechaVencimiento), col1, y);
        field('Cobro acordado', contrato?.modalidadCobroInquilino || 'Sin acordar', col2, y);
        y += 40;
        field('Pago al propietario acordado', contrato?.modalidadPagoPropietario || 'Sin acordar', col1, y);
        y += 40;
        if (contrato?.modalidadCobroInquilino === 'TRANSFERENCIA' || contrato?.modalidadPagoPropietario === 'TRANSFERENCIA') {
            const account = contrato?.cuentaCobroAcordada;
            const ownerAlias = contrato?.propietarios?.find((item: any) => item.esPrincipal)?.persona?.aliasBancario;
            if (contrato?.modalidadCobroInquilino === 'TRANSFERENCIA') field('Cuenta de cobro acordada', account ? `${account.banco} · ${account.nombre}` : 'No definida', col1, y);
            if (contrato?.modalidadPagoPropietario === 'TRANSFERENCIA') field('Alias del propietario', ownerAlias || 'No definido', col2, y);
            y += 40;
        }

        // Tipo de ajuste y porcentaje
        const partsAjuste = [
            contrato?.tipoAjuste || null,
            contrato?.porcentajeActualizacion ? `${Number(contrato.porcentajeActualizacion)}%` : null
        ].filter(Boolean);
        field('Tipo / % de Ajuste', partsAjuste.length > 0 ? partsAjuste.join(' · ') : '-', col1, y);
        y += 50;

        // Ingresos
        const ingresosPropietario = liqAnyProp.movimientos.filter((m: any) => m.tipo === 'INGRESO' && !m.esParaInmobiliaria);
        const totalIngresosProp = groupPdfAmountsByCurrency(
            ingresosPropietario.map((m: any) => ({ monto: Number(m.monto), moneda: m.moneda })), liquidacion.moneda
        );

        doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('INGRESOS', 50, y);
        doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
        y += 22;

        doc.rect(50, y, pageWidth, 20).fill(LIGHT_GRAY);
        doc.fillColor(GRAY).fontSize(8).font('Helvetica-Bold')
            .text('CONCEPTO', 58, y + 6)
            .text('MONTO', 50 + pageWidth - 80, y + 6, { width: 70, align: 'right' });
        y += 20;

        ingresosPropietario.forEach((m: any) => {
            doc.fontSize(9).font('Helvetica');
            const rowHeight = Math.max(20, doc.heightOfString(m.concepto, { width: pageWidth - 145 }) + 10);
            y = ensurePdfSpace(doc, y, rowHeight + 10);
            doc.fillColor('#111827').text(m.concepto, 58, y + 5, { width: pageWidth - 145 });
            doc.text(moneyPdf(Number(m.monto), m.moneda), 50 + pageWidth - 125, y + 5, { width: 115, align: 'right' });
            doc.moveTo(50, y + rowHeight - 2).lineTo(50 + pageWidth, y + rowHeight - 2).strokeColor('#E5E7EB').lineWidth(0.5).stroke();
            y += rowHeight;
        });

        y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'SUBTOTAL INGRESOS',
            totalIngresosProp.length ? totalIngresosProp : [{ monto: 0, moneda: liquidacion.moneda }],
            { background: '#ECFDF5', color: '#065F46' });

        // Descuentos
        const descuentosPropietario = liquidacion.movimientos.filter((m: any) => m.tipo === 'DESCUENTO' && !m.esParaInmobiliaria);
        const totalDescuentosProp = groupPdfAmountsByCurrency(
            descuentosPropietario.map((m: any) => ({ monto: Number(m.monto), moneda: m.moneda })), liquidacion.moneda
        );

        if (descuentosPropietario.length > 0) {
            y = ensurePdfSpace(doc, y, 80);
            doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('EGRESOS / DESCUENTOS', 50, y);
            doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
            y += 22;

            doc.rect(50, y, pageWidth, 20).fill(LIGHT_GRAY);
            doc.fillColor(GRAY).fontSize(8).font('Helvetica-Bold')
                .text('CONCEPTO', 58, y + 6)
                .text('MONTO', 50 + pageWidth - 80, y + 6, { width: 70, align: 'right' });
            y += 20;

            descuentosPropietario.forEach((m: any) => {
                doc.fontSize(9).font('Helvetica');
                const rowHeight = Math.max(20, doc.heightOfString(m.concepto, { width: pageWidth - 145 }) + 10);
                y = ensurePdfSpace(doc, y, rowHeight + 10);
                doc.fillColor('#111827').text(m.concepto, 58, y + 5, { width: pageWidth - 145 });
                doc.fillColor('#DC2626').text(`(${moneyPdf(Number(m.monto), m.moneda)})`, 50 + pageWidth - 125, y + 5, { width: 115, align: 'right' });
                doc.moveTo(50, y + rowHeight - 2).lineTo(50 + pageWidth, y + rowHeight - 2).strokeColor('#E5E7EB').lineWidth(0.5).stroke();
                y += rowHeight;
            });

            y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'SUBTOTAL DESCUENTOS', totalDescuentosProp,
                { background: '#FEF2F2', color: '#991B1B', discount: true });
        }

        // Honorarios inmobiliaria
        y = ensurePdfSpace(doc, y, 80);
        const montoHonorarios = Number(liquidacion.montoHonorarios || 0);
        const porcentajeHonorarios = liquidacion.porcentajeHonorarios === null ? null : Number(liquidacion.porcentajeHonorarios);
        const pagaHonorarios: string = liquidacion.pagaHonorarios || contrato?.pagaHonorarios || 'INQUILINO';

        doc.fillColor(TEAL).fontSize(11).font('Helvetica-Bold').text('HONORARIOS INMOBILIARIA', 50, y);
        doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(TEAL).lineWidth(1).stroke();
        y += 22;

        doc.rect(50, y, pageWidth, 22).fill('#F0FDFA');
        const honorariosDescText = porcentajeHonorarios !== null ? `${porcentajeHonorarios}% sobre alquiler` : 'Monto fijo';
        doc.fillColor('#134E4A').fontSize(9).font('Helvetica')
            .text(`${honorariosDescText} — Abona: ${pagaHonorarios}`, 58, y + 7);
        doc.font('Helvetica-Bold')
            .text(moneyPdf(montoHonorarios), 50 + pageWidth - 80, y + 7, { width: 70, align: 'right' });
        y += 32;

        if (Number(liquidacion.montoAlquilerAnticipado) > 0) {
            y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'ALQUILER YA RECIBIDO POR ANTICIPADO',
                currencySummaries.filter(s => s.alquilerAnticipado > 0).map(s => ({ moneda: s.moneda, monto: s.alquilerAnticipado })), { background: '#ECFDF5', color: '#065F46' });
            y = ensurePdfSpace(doc, y, 34);
            doc.fillColor('#475569').fontSize(9).font('Helvetica').text(`El alquiler fue recibido por el propietario${liquidacion.anticipoAlquiler ? ` el ${formatDatePdf(liquidacion.anticipoAlquiler.fechaPago)}` : ''}. Los honorarios se abonan por separado.`, 58, y, { width: pageWidth - 16 }); y += 30;
        }
        y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'NETO A TRANSFERIR AL PROPIETARIO',
            currencySummaries.map(summary => ({ moneda: summary.moneda, monto: summary.importeAEntregarPropietario })),
            { background: TEAL, color: 'white', prominent: true });

        if (Number(liquidacion.montoAlquilerAnticipado) > 0) {
            y = drawCurrencyTotalsPdf(doc, y, pageWidth, 'ADMINISTRACIÓN Y GASTOS PENDIENTES DEL PROPIETARIO',
                currencySummaries.map(s => ({ moneda: s.moneda, monto: s.saldoACobrarPropietario })), { background: '#EEF2FF', color: '#312E81', prominent: true });
            if (liquidacion.cobrosPropietario?.length) {
                y = ensurePdfSpace(doc, y, 40);
                doc.fillColor('#312E81').fontSize(11).font('Helvetica-Bold').text('COBROS AL PROPIETARIO', 50, y); y += 22;
                y = drawPaymentRowsPdf(doc, y, pageWidth, liquidacion.cobrosPropietario, moneyPdf);
            }
        }
        y = drawVoucherCorrectionsPdf(doc, y, pageWidth, snapshot, moneyPdf, 'PROPIETARIO');
        y = drawLiquidationNotePdf(doc, y, pageWidth, liquidacion, 'PROPIETARIO');
        y = ensurePdfSpace(doc, y, 60);

        // Pagos recibidos
        if (liquidacion.pagos && liquidacion.pagos.length > 0) {
            doc.fillColor(INDIGO).fontSize(11).font('Helvetica-Bold').text('PAGOS RECIBIDOS', 50, y);
            doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(INDIGO).lineWidth(1).stroke();
            y += 22;

            y = drawPaymentRowsPdf(doc, y, pageWidth, liquidacion.pagos, moneyPdf);
        }

        const ownerPayments = (liquidacion as any).pagosPropietario || [];
        if (ownerPayments.length > 0) {
            y = ensurePdfSpace(doc, y + 16, 55);
            doc.fillColor(TEAL).fontSize(11).font('Helvetica-Bold').text('ENTREGAS AL PROPIETARIO', 50, y);
            doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor(TEAL).lineWidth(1).stroke();
            y = drawPaymentRowsPdf(doc, y + 22, pageWidth, ownerPayments, moneyPdf);
        }

        if (deudaAnterior.totalDeuda > 0) {
            y += 18;
            y = drawDebtSummaryPdf(
                doc,
                y,
                pageWidth,
                deudaAnterior,
                moneyPdf,
                'DEUDA ANTERIOR PENDIENTE DEL INQUILINO'
            );
        }

        // Footer
        doc.fillColor(GRAY).fontSize(8).font('Helvetica')
            .text(snapshot
                ? `Comprobante V${snapshot.version} emitido el ${formatDatePdf(snapshot.emitidoEn)} · Información congelada a esa fecha — USO INTERNO`
                : `Documento generado el ${formatDatePdf(argentinaTodayAsDate())} · Sin fotografía histórica — USO INTERNO`, 50, doc.page.height - 60, {
                width: pageWidth, align: 'center'
            });

        doc.end();
    } catch (error) {
        console.error('Error generating PDF propietario:', error);
        if (!res.headersSent) res.status(500).json({ message: 'Error al generar el PDF del propietario' });
    }
});

export default router;
