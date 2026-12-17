import type PDFKit from 'pdfkit';
import { Decimal } from '@prisma/client/runtime/library';
import { formatCurrency } from '../utils/currency';
import type { LiquidationVoucherSnapshot } from './liquidation-voucher.service';

export function drawRentAccountPdf(doc: PDFKit.PDFDocument, initialY: number, pageWidth: number, account: LiquidationVoucherSnapshot['cuentaAlquiler']) {
    if (!account) return initialY;
    let y = ensurePdfSpace(doc, initialY + 12, 75);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#1E293B').text('CUENTA DE ALQUILER · OTROS CONCEPTOS SEPARADOS', 50, y, { width: pageWidth });
    y += 20;
    if (account.revisar) {
        doc.font('Helvetica').fontSize(9).text('Hay importes pendientes de discriminar. Consultar las imputaciones de alquiler.', 50, y, { width: pageWidth });
        return y + 28;
    }
    const lines = account.periodos.filter(p => (p.saldo || 0) > 0);
    for (const period of lines) {
        y = ensurePdfSpace(doc, y, 25);
        doc.font('Helvetica').fontSize(9).fillColor('#334155').text(`${formatPeriodPdf(period.periodo)} · vencimiento ${formatDatePdf(period.vencimiento)}`, 58, y, { width: pageWidth - 150 });
        doc.text(formatCurrencyPdf(period.saldo || 0, account.moneda), pageWidth - 75, y, { width: 115, align: 'right' });
        y += 23;
    }
    return drawCurrencyTotalsPdf(doc, y, pageWidth, 'TOTAL ALQUILER PENDIENTE', [{ moneda: account.moneda, monto: account.totalPendiente || 0 }], { background: '#E2E8F0', color: '#0F172A', prominent: true });
}

type DebtSummaryPdf = {
    totalDeuda: number;
    moneda: string;
    detalle: Array<{
        id: number;
        periodo: Date | string;
        neto: number;
        pagado: number;
        creditosAplicados: number;
        deuda: number;
        moneda: string;
        estado: string;
    }>;
};

export const formatCurrencyPdf = (amount: number, moneda = 'ARS') => formatCurrency(amount, moneda);

export const formatDatePdf = (date: Date | string | null | undefined) => {
    if (!date) return '-';
    const dateOnly = date instanceof Date ? date.toISOString().slice(0, 10) : String(date).slice(0, 10);
    const [year, month, day] = dateOnly.split('-');
    return `${day}/${month}/${year}`;
};

export const formatPeriodPdf = (date: Date | string) =>
    new Date(date).toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export const ensurePdfSpace = (doc: PDFKit.PDFDocument, y: number, requiredHeight = 100) => {
    if (y + requiredHeight < doc.page.height - 70) return y;
    doc.addPage();
    return 50;
};

export const groupPdfAmountsByCurrency = (rows: Array<{ monto: number; moneda?: string }>, fallbackCurrency: string) => {
    const totals = new Map<string, Decimal>();
    rows.forEach(row => {
        const currency = row.moneda || fallbackCurrency;
        totals.set(currency, (totals.get(currency) || new Decimal(0)).plus(row.monto));
    });
    return [...totals].map(([moneda, monto]) => ({ moneda, monto: monto.toNumber() }));
};

export const drawCurrencyTotalsPdf = (
    doc: PDFKit.PDFDocument,
    initialY: number,
    pageWidth: number,
    title: string,
    amounts: Array<{ monto: number; moneda: string }>,
    { background, color, prominent = false, discount = false }: {
        background: string; color: string; prominent?: boolean; discount?: boolean;
    }
) => {
    let y = initialY;
    amounts.forEach(amount => {
        const label = `${title}${amounts.length > 1 ? ` (${amount.moneda})` : ''}`;
        doc.font('Helvetica-Bold').fontSize(prominent ? 11 : 9);
        const height = Math.max(prominent ? 36 : 22, doc.heightOfString(label, { width: pageWidth - 145 }) + 16);
        y = ensurePdfSpace(doc, y, height + 10);
        doc.rect(50, y, pageWidth, height).fill(background);
        const formatted = formatCurrencyPdf(amount.monto, amount.moneda);
        doc.fillColor(color).text(label, 58, y + 8, { width: pageWidth - 145 })
            .text(discount ? `(${formatted})` : formatted, 50 + pageWidth - 125, y + 8, { width: 115, align: 'right' });
        y += height;
    });
    return y + (prominent ? 14 : 10);
};

export const getLiquidationNoteForRecipient = (liquidacion: {
    notaLiquidacion?: string | null;
    destinatarioNotaLiquidacion?: string | null;
}, recipient: 'INQUILINO' | 'PROPIETARIO') => {
    const audience = liquidacion.destinatarioNotaLiquidacion || 'AMBOS';
    return audience === 'AMBOS' || audience === recipient ? liquidacion.notaLiquidacion?.trim() || null : null;
};

export const drawLiquidationNotePdf = (
    doc: PDFKit.PDFDocument,
    initialY: number,
    pageWidth: number,
    liquidacion: { notaLiquidacion?: string | null; destinatarioNotaLiquidacion?: string | null },
    recipient: 'INQUILINO' | 'PROPIETARIO'
) => {
    const text = getLiquidationNoteForRecipient(liquidacion, recipient);
    if (!text) return initialY;
    doc.font('Helvetica').fontSize(10);
    const options = { width: pageWidth - 16, lineGap: 3 };
    const y = ensurePdfSpace(doc, initialY, Math.min(doc.heightOfString(text, options) + 40, 200));
    doc.fillColor('#4F46E5').font('Helvetica-Bold').fontSize(11).text('ACLARACIONES', 50, y);
    doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor('#C7D2FE').lineWidth(1).stroke();
    // PDFKit distribuye las notas extensas entre páginas, reservando el pie.
    const bottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 70;
    doc.fillColor('#374151').font('Helvetica').fontSize(10).text(text, 58, y + 24, options);
    doc.page.margins.bottom = bottomMargin;
    return doc.y + 24;
};

export const drawDebtSummaryPdf = (
    doc: PDFKit.PDFDocument,
    initialY: number,
    pageWidth: number,
    debtSummary: DebtSummaryPdf,
    moneyPdf: (amount: number, moneda?: string) => string,
    title = 'DEUDA ANTERIOR DEL CONTRATO'
) => {
    let y = initialY;
    if (debtSummary.totalDeuda <= 0) return y;
    y = ensurePdfSpace(doc, y, 120);
    doc.fillColor('#B45309').fontSize(11).font('Helvetica-Bold').text(title, 50, y);
    doc.moveTo(50, y + 14).lineTo(50 + pageWidth, y + 14).strokeColor('#F59E0B').lineWidth(1).stroke();
    y += 22;
    doc.rect(50, y, pageWidth, 20).fill('#FFFBEB');
    doc.fillColor('#92400E').fontSize(8).font('Helvetica-Bold')
        .text('PERÍODO', 58, y + 6)
        .text('NETO', 190, y + 6, { width: 70, align: 'right' })
        .text('PAGADO', 300, y + 6, { width: 70, align: 'right' })
        .text('DEUDA', 50 + pageWidth - 80, y + 6, { width: 70, align: 'right' });
    y += 20;
    debtSummary.detalle.forEach(item => {
        y = ensurePdfSpace(doc, y, 45);
        doc.fillColor('#111827').fontSize(9).font('Helvetica')
            .text(formatPeriodPdf(item.periodo), 58, y + 5)
            .text(moneyPdf(item.neto, item.moneda), 190, y + 5, { width: 70, align: 'right' })
            .text(moneyPdf(item.pagado, item.moneda), 300, y + 5, { width: 70, align: 'right' });
        doc.fillColor('#B91C1C').font('Helvetica-Bold').text(moneyPdf(item.deuda, item.moneda), 50 + pageWidth - 80, y + 5, { width: 70, align: 'right' });
        doc.moveTo(50, y + 18).lineTo(50 + pageWidth, y + 18).strokeColor('#FDE68A').lineWidth(0.5).stroke();
        y += 20;
    });
    const amounts = groupPdfAmountsByCurrency(
        debtSummary.detalle.length ? debtSummary.detalle.map(item => ({ monto: item.deuda, moneda: item.moneda }))
            : [{ monto: debtSummary.totalDeuda, moneda: debtSummary.moneda }], debtSummary.moneda
    );
    return drawCurrencyTotalsPdf(doc, y, pageWidth, 'TOTAL DEUDA ANTERIOR', amounts, { background: '#FEF3C7', color: '#92400E' });
};

export const drawPaymentRowsPdf = (
    doc: PDFKit.PDFDocument,
    initialY: number,
    pageWidth: number,
    payments: any[],
    moneyPdf: (amount: number, moneda?: string) => string
) => {
    let y = initialY;
    const dateX = 58;
    const methodX = 145;
    const detailX = 238;
    const amountWidth = 105;
    const amountX = 50 + pageWidth - amountWidth - 10;
    const detailWidth = amountX - detailX - 12;
    payments.forEach(payment => {
        const detailText = [payment.comprobante, payment.cuenta, payment.observaciones].filter(Boolean).join(' · ') || '-';
        const methodText = payment.metodoPago === 'TARJETA_CREDITO' ? 'Tarjeta de crédito' : payment.metodoPago || '-';
        doc.fontSize(9).font('Helvetica');
        const contentHeight = Math.max(
            doc.heightOfString(formatDatePdf(payment.fechaPago), { width: 70 }),
            doc.heightOfString(methodText, { width: 80 }),
            doc.heightOfString(detailText, { width: detailWidth })
        );
        const rowHeight = Math.max(20, contentHeight + 10);
        y = ensurePdfSpace(doc, y, rowHeight + 10);
        doc.fillColor('#111827').fontSize(9).font('Helvetica')
            .text(formatDatePdf(payment.fechaPago), dateX, y + 5, { width: 70 })
            .text(methodText, methodX, y + 5, { width: 80 })
            .text(detailText, detailX, y + 5, { width: detailWidth });
        doc.fillColor('#059669').font('Helvetica-Bold').text(moneyPdf(Number(payment.monto), payment.moneda), amountX, y + 5, { width: amountWidth, align: 'right' });
        doc.moveTo(50, y + rowHeight - 2).lineTo(50 + pageWidth, y + rowHeight - 2).strokeColor('#E5E7EB').lineWidth(0.5).stroke();
        y += rowHeight;
    });
    return y;
};
