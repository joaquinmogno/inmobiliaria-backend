import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { calculateCashLedger, type ReportPeriod } from './financial-reporting.service';
import { buildTablePdf } from './table-pdf.service';
import { formatDatePdf } from './liquidacion-pdf.service';
import { formatArgentinaDateTime } from '../utils/argentina-date';
import { formatCurrency } from '../utils/currency';

export const cashReportInclude = {
    cuentaBancaria: { select: { banco: true, nombre: true } },
    creadoPor: { select: { nombreCompleto: true } },
    adjuntos: { select: { nombreArchivo: true } },
    reversion: { select: { id: true } },
    reversionDe: { select: { pagoId: true, esPagoPropietario: true, anuladoEn: true } }
} satisfies Prisma.MovimientoCajaInclude;

export type CashReportRow = Prisma.MovimientoCajaGetPayload<{ include: typeof cashReportInclude }>;
type CashReport = { rows: CashReportRow[]; period: ReportPeriod; agency: string; filterLabel: string };

const accountLabel = (row: CashReportRow) => row.cuenta === 'TARJETA' ? row.tarjetaDescripcion || 'Tarjeta'
    : row.cuenta === 'BANCO' ? row.cuentaBancaria ? `${row.cuentaBancaria.banco} · ${row.cuentaBancaria.nombre}` : 'Banco (histórico)' : 'Caja';
const typeLabel = (row: CashReportRow) => row.tipo === 'INGRESO' ? 'Ingreso' : row.tipo === 'EGRESO' ? 'Egreso' : 'Descuento';
const stateLabel = (row: CashReportRow) => row.anuladoEn ? 'Anulado' : row.reversionDe?.anuladoEn ? 'Reversión sin efecto'
    : row.reversionDeId ? 'Reversión' : row.reversion ? 'Corregido' : 'Vigente';
const reference = (row: CashReportRow) => [
    row.reversionDeId && `Reversión de #${row.reversionDeId}`, row.reversion && `Reversión #${row.reversion.id}`,
    row.transferenciaInternaId && `Transferencia interna #${row.transferenciaInternaId}`,
    row.liquidacionId && `Liquidación #${row.liquidacionId}`
].filter(Boolean).join(' · ');
const signedAmount = (row: CashReportRow) => (row.tipo === 'INGRESO' ? 1 : -1) * Math.abs(Number(row.monto));
const totalsNote = 'Anulados y reversiones sin efecto excluidos de totales. Los gastos con tarjeta se informan por separado.';

export function cashReportFilterLabel(query: Record<string, unknown>, period: ReportPeriod) {
    return [
        period.etiqueta.length === 10 ? `Día: ${formatDatePdf(period.inicio)}` : `Período: ${period.etiqueta.slice(5)}/${period.etiqueta.slice(0, 4)}`,
        query.estado === 'REVERSIONES' ? 'Reversiones y anulados (pares completos)' : 'Todos los estados',
        query.tipo && `Tipo: ${query.tipo === 'INGRESO' ? 'Ingresos' : query.tipo === 'EGRESO' ? 'Egresos' : 'Descuentos'}`,
        query.cuenta && `Cuenta: ${query.cuenta === 'CAJA' ? 'Caja' : query.cuenta === 'BANCO' ? 'Bancos' : 'Tarjetas'}`,
        query.cuentaBancariaId && `Cuenta bancaria: #${query.cuentaBancariaId}`,
        query.tarjetaId && `Tarjeta: #${query.tarjetaId}`,
        query.search && `Búsqueda: ${query.search}`
    ].filter(Boolean).join(' · ');
}

export function cashReportTotals(rows: CashReportRow[], period: ReportPeriod) {
    return calculateCashLedger(rows, period).movimientosDelPeriodo;
}

export async function buildCashExcel({ rows, period, agency, filterLabel }: CashReport) {
    const book = new ExcelJS.Workbook();
    book.creator = 'PropControl';
    book.created = new Date();
    const sheet = book.addWorksheet('Movimientos', {
        views: [{ state: 'frozen', ySplit: 5 }],
        pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:5' }
    });
    sheet.columns = [9, 14, 14, 55, 36, 22, 12, 22, 28, 25, 38, 55, 44, 24, 40].map(width => ({ width }));
    sheet.mergeCells('A1:O1');
    sheet.getCell('A1').value = `${agency} · Gestión financiera`;
    sheet.getCell('A1').font = { size: 17, bold: true, color: { argb: 'FF4338CA' } };
    sheet.mergeCells('A2:O2');
    sheet.getCell('A2').value = filterLabel;
    sheet.getCell('A2').alignment = { wrapText: true };
    sheet.getRow(2).height = 35;
    sheet.mergeCells('A3:O3');
    sheet.getCell('A3').value = `Emitido: ${formatArgentinaDateTime(book.created)} · ${rows.length} movimientos. ${totalsNote}`;
    sheet.getCell('A3').alignment = { wrapText: true };
    sheet.getRow(3).height = 30;
    const header = sheet.getRow(5);
    header.values = ['ID', 'Fecha', 'Tipo', 'Concepto', 'Cuenta / tarjeta', 'Medio de pago', 'Moneda', 'Importe', 'Cargado por', 'Estado', 'Referencia', 'Observaciones', 'Comprobantes', 'Fecha de carga', 'Motivo de anulación'];
    header.eachCell(cell => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4338CA' } };
    });
    for (const row of rows) {
        const added = sheet.addRow([row.id, row.fecha, typeLabel(row), row.concepto, accountLabel(row), row.metodoPago,
            row.moneda, signedAmount(row), row.creadoPor?.nombreCompleto || 'Sistema', stateLabel(row), reference(row),
            row.observaciones || '', row.adjuntos.map(file => file.nombreArchivo).join('\n'), formatArgentinaDateTime(row.fechaCreacion, true), row.motivoAnulacion || '']);
        added.getCell(2).numFmt = 'dd/mm/yyyy';
        added.getCell(8).numFmt = '#,##0.00';
        added.alignment = { vertical: 'top', wrapText: true };
        if (row.anuladoEn || row.reversionDe?.anuladoEn) added.font = { color: { argb: 'FF6B7280' } };
    }
    sheet.autoFilter = { from: 'A5', to: `O${Math.max(sheet.rowCount, 5)}` };
    sheet.pageSetup.printArea = `A1:O${Math.max(sheet.rowCount, 5)}`;
    const summary = book.addWorksheet('Resumen', { pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 1 } });
    summary.columns = [18, 25, 25, 25, 28].map(width => ({ width }));
    summary.mergeCells('A1:E1'); summary.getCell('A1').value = `${agency} · Gestión financiera`;
    summary.mergeCells('A2:E2'); summary.getCell('A2').value = filterLabel; summary.getCell('A2').alignment = { wrapText: true }; summary.getRow(2).height = 45;
    summary.addRow(['Moneda', 'Ingresos caja / bancos', 'Egresos caja / bancos', 'Diferencia caja / bancos', 'Gastos con tarjeta']);
    Object.entries(cashReportTotals(rows, period)).forEach(([currency, total]) => summary.addRow([currency, total.ingresos, total.egresos, total.saldo, total.gastosTarjeta]));
    summary.getRow(3).font = { bold: true };
    summary.getRow(3).alignment = { wrapText: true }; summary.getRow(3).height = 30;
    for (const column of [2, 3, 4, 5]) summary.getColumn(column).numFmt = '#,##0.00';
    summary.mergeCells('A7:E7'); summary.getCell('A7').value = totalsNote; summary.getCell('A7').alignment = { wrapText: true }; summary.getRow(7).height = 30;
    summary.mergeCells('A8:E8'); summary.getCell('A8').value = 'Totales de la selección por fecha. Las correcciones incluyen el par completo; sólo suman los asientos con efecto dentro de la fecha seleccionada.';
    summary.getCell('A8').alignment = { wrapText: true }; summary.getRow(8).height = 35;
    return Buffer.from(await book.xlsx.writeBuffer());
}

export function buildCashPdf({ rows, period, agency, filterLabel }: CashReport) {
    const totals = cashReportTotals(rows, period);
    return buildTablePdf({
        title: `${agency} · Gestión financiera`, filterLabel: `${filterLabel} · ${rows.length} movimientos`,
        headers: ['ID', 'Fecha', 'Tipo', 'Concepto', 'Medio / cuenta', 'Moneda', 'Importe', 'Cargado por', 'Estado'],
        weights: [35, 60, 48, 205, 125, 42, 100, 90, 76],
        rows: rows.map(row => ({ id: row.id, muted: Boolean(row.anuladoEn || row.reversionDe?.anuladoEn), values: [
            String(row.id), formatDatePdf(row.fecha), typeLabel(row), [row.concepto, row.observaciones, reference(row), row.motivoAnulacion && `Motivo: ${row.motivoAnulacion}`].filter(Boolean).join('\n'),
            `${row.metodoPago}\n${accountLabel(row)}`, row.moneda, formatCurrency(signedAmount(row), row.moneda), row.creadoPor?.nombreCompleto || 'Sistema', stateLabel(row)
        ] })),
        summaryTitle: 'TOTALES DE MOVIMIENTOS FILTRADOS',
        totals: [...Object.entries(totals).map(([currency, total]) =>
            `${currency} · Caja / bancos: ingresos ${formatCurrency(total.ingresos, currency)}, egresos ${formatCurrency(total.egresos, currency)}, diferencia ${formatCurrency(total.saldo, currency)} · Gastos con tarjeta: ${formatCurrency(total.gastosTarjeta, currency)}`),
            totalsNote,
            'Las correcciones incluyen el par completo; sólo suman los asientos con efecto dentro de la fecha seleccionada.'],
        footer: `Gestión financiera · Emitido: ${formatArgentinaDateTime(new Date())}`
    });
}
