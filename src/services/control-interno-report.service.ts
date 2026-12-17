import ExcelJS from 'exceljs';
import { buildTablePdf } from './table-pdf.service';
import { argentinaDateOnly, formatArgentinaDateTime } from '../utils/argentina-date';
import { formatCurrency } from '../utils/currency';
import { formatDatePdf } from './liquidacion-pdf.service';
import { internalReportFilterLabel, internalReportMonthLabel, summarizeInternalMovements, type InternalMovementRow } from './control-interno.service';
import type { FiltroControlInterno } from '../validation/control-interno.schemas';

type InternalReport = { rows: InternalMovementRow[]; filters: FiltroControlInterno; agency: string; title?: string };
const state = (row: InternalMovementRow) => row.anuladoEn ? 'Anulado' : 'Vigente';

export async function buildInternalExcel({ rows, filters, agency, title = 'Finanzas Ricardo' }: InternalReport) {
    const book = new ExcelJS.Workbook();
    book.creator = 'PropControl';
    book.created = new Date();
    const sheet = book.addWorksheet('Movimientos', {
        views: [{ state: 'frozen', ySplit: 5 }],
        pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:5' }
    });
    sheet.columns = [
        { width: 9 }, { width: 14 }, { width: 13 }, { width: 44 }, { width: 23 }, { width: 23 },
        { width: 12 }, { width: 20 }, { width: 30 }, { width: 16 }, { width: 44 }, { width: 55 }, { width: 28 }, { width: 23 }, { width: 36 }
    ];
    sheet.mergeCells('A1:O1');
    sheet.getCell('A1').value = `${agency} · ${title}`;
    sheet.getCell('A1').font = { size: 17, bold: true, color: { argb: 'FF4338CA' } };
    sheet.mergeCells('A2:O2');
    sheet.getCell('A2').value = internalReportFilterLabel(filters);
    sheet.getCell('A2').alignment = { wrapText: true };
    sheet.getRow(2).height = 35;
    sheet.mergeCells('A3:O3');
    sheet.getCell('A3').value = `Emitido: ${formatArgentinaDateTime(book.created)} (hora de Buenos Aires, 24 h). Los anulados se excluyen de los totales. Importes separados por moneda.`;
    sheet.getCell('A3').alignment = { wrapText: true };
    sheet.getRow(3).height = 30;
    const header = sheet.getRow(5);
    header.values = ['ID', 'Fecha', 'Tipo', 'Detalle', 'Categoría', 'Medio de pago', 'Moneda', 'Importe', 'Cargado por', 'Estado', 'Motivo de anulación', 'Observaciones', 'Comprobantes', 'Fecha de carga', 'Cuenta de origen / destino'];
    header.eachCell(cell => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4338CA' } };
    });
    for (const row of rows) {
        const added = sheet.addRow([
            row.id, row.fecha, row.tipo === 'GASTO' ? 'Gasto' : 'Ingreso', row.detalle, row.categoria || '', [row.metodoPago, row.tarjetaDescripcion].filter(Boolean).join(' · '), row.moneda,
            Number(row.monto), row.creadoPor.nombreCompleto, state(row), row.motivoAnulacion || '', row.observaciones || '',
            row.adjuntos.map(file => file.nombreArchivo).join('\n'), row.fechaCreacion, row.cuentaPago || ''
        ]);
        added.getCell(2).numFmt = 'dd/mm/yyyy';
        added.getCell(8).numFmt = '#,##0.00';
        added.getCell(14).value = formatArgentinaDateTime(row.fechaCreacion, true);
        added.alignment = { vertical: 'top', wrapText: true };
        if (row.anuladoEn) added.font = { color: { argb: 'FF6B7280' } };
    }
    sheet.autoFilter = { from: 'A5', to: `O${Math.max(sheet.rowCount, 5)}` };
    sheet.pageSetup.printArea = `A1:O${Math.max(sheet.rowCount, 5)}`;
    const summary = book.addWorksheet('Resumen', { pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 1 } });
    summary.columns = [{ width: 18 }, { width: 23 }, { width: 23 }, { width: 23 }];
    summary.addRow([title, internalReportMonthLabel(filters.periodo)]);
    summary.addRow(['Moneda', 'Ingresos', 'Gastos', 'Diferencia']);
    summarizeInternalMovements(rows).forEach(total => summary.addRow([total.moneda, total.ingresos, total.gastos, total.diferencia]));
    summary.getRow(2).font = { bold: true };
    for (const column of [2, 3, 4]) summary.getColumn(column).numFmt = '#,##0.00';
    summary.addRow([]);
    summary.addRow(['Los anulados no suman.']);
    return Buffer.from(await book.xlsx.writeBuffer());
}

export function buildInternalPdf({ rows, filters, agency, title = 'Finanzas Ricardo' }: InternalReport): Promise<Buffer> {
    return buildTablePdf({
        title: `${agency} · ${title}`,
        filterLabel: internalReportFilterLabel(filters),
        headers: ['Fecha', 'Tipo', 'Detalle', 'Categoría', 'Medio / cuenta', 'Moneda', 'Importe', 'Cargado por', 'Estado', 'Adj.'],
        weights: [56, 42, 151, 65, 120, 42, 101, 98, 57, 33],
        rows: rows.map(row => ({
            id: row.id, muted: Boolean(row.anuladoEn),
            values: [formatDatePdf(row.fecha), row.tipo === 'GASTO' ? 'Gasto' : 'Ingreso', row.detalle, row.categoria || '—',
                [row.metodoPago || 'Medio sin especificar', row.tarjetaDescripcion, row.cuentaPago ? `Cuenta: ${row.cuentaPago}` : null].filter(Boolean).join('\n'),
                row.moneda, formatCurrency(Number(row.monto), row.moneda), row.creadoPor.nombreCompleto, state(row), String(row.adjuntos.length)]
        })),
        summaryTitle: 'TOTALES DE MOVIMIENTOS VIGENTES',
        totals: summarizeInternalMovements(rows).map(total =>
            `${total.moneda}     Ingresos: ${formatCurrency(total.ingresos, total.moneda)}     Gastos: ${formatCurrency(total.gastos, total.moneda)}     Diferencia: ${formatCurrency(total.diferencia, total.moneda)}`),
        footer: `${title} · Anulados excluidos de totales · ${formatDatePdf(argentinaDateOnly())}`
    });
}
