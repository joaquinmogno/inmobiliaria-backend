import PDFDocument from 'pdfkit';

export type TablePdfReport = {
    title: string;
    filterLabel: string;
    headers: string[];
    weights: number[];
    rows: Array<{ id: number; values: string[]; muted?: boolean }>;
    summaryTitle: string;
    totals: string[];
    footer: string;
};

// Wrap before drawing so a cell cannot trigger PDFKit's automatic pagination
// independently of the other cells in its row. Long unbroken references and
// explicit newlines are supported without clipping or dropping text.
function wrapReportText(doc: PDFKit.PDFDocument, value: string, width: number): string[] {
    const lines: string[] = [];
    for (const paragraph of value.replace(/\r\n?/g, '\n').split('\n')) {
        let line = '';
        for (const word of paragraph.split(/\s+/).filter(Boolean)) {
            const candidate = line ? `${line} ${word}` : word;
            if (doc.widthOfString(candidate) <= width) { line = candidate; continue; }
            if (line) { lines.push(line); line = ''; }
            for (const character of word) {
                if (line && doc.widthOfString(line + character) > width) {
                    lines.push(line);
                    line = '';
                }
                line += character;
            }
        }
        lines.push(line);
    }
    return lines;
}

export function buildTablePdf({ title, filterLabel, headers, weights, rows, summaryTitle, totals, footer }: TablePdfReport): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 38, bufferPages: true });
        const chunks: Buffer[] = [];
        doc.on('data', chunk => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        const left = 38;
        const width = doc.page.width - 2 * left;
        // Column widths must add up to the printable width.
        const totalWeight = weights.reduce((sum, value) => sum + value, 0);
        const columns = weights.map(value => width * value / totalWeight);
        const contentBottom = doc.page.height - 60;
        const rowLineHeight = 10;
        const cellPadding = 4;
        let y = 0;
        let bodyTop = 0;
        const drawLines = (lines: string[], x: number, top: number, cellWidth: number, lineHeight: number, align: 'left' | 'right' = 'left') => {
            lines.forEach((line, index) => {
                doc.text(line, x, top + index * lineHeight, { width: cellWidth, height: lineHeight, align, lineBreak: false });
            });
        };
        const startPage = () => {
            doc.fillColor('#4338CA').font('Helvetica-Bold').fontSize(16);
            const heading = wrapReportText(doc, title.replace(/\s+/g, ' '), width);
            drawLines(heading, left, 34, width, 20);
            const filterY = 34 + heading.length * 20 + 7;
            doc.fillColor('#374151').font('Helvetica').fontSize(8);
            const filterLines = wrapReportText(doc, filterLabel.replace(/\s+/g, ' '), width);
            drawLines(filterLines, left, filterY, width, 10);
            y = Math.max(91, filterY + filterLines.length * 10 + 12);
            doc.font('Helvetica-Bold').fontSize(7);
            const headerLines = headers.map((header, index) => wrapReportText(doc, header, columns[index] - 2 * cellPadding));
            const headerHeight = Math.max(23, Math.max(...headerLines.map(lines => lines.length)) * 9 + 12);
            doc.rect(left, y, width, headerHeight).fill('#4338CA');
            let x = left;
            headerLines.forEach((lines, index) => {
                doc.fillColor('white');
                drawLines(lines, x + cellPadding, y + 6, columns[index] - 2 * cellPadding, 9, index === headers.indexOf('Importe') ? 'right' : 'left');
                x += columns[index];
            });
            y += headerHeight + 4;
            bodyTop = y;
        };
        const nextPage = () => { doc.addPage(); startPage(); };
        startPage();
        for (const row of rows) {
            const values = row.values;
            doc.font('Helvetica').fontSize(8);
            const cells = values.map((value, index) => wrapReportText(doc, value, columns[index] - 2 * cellPadding));
            const lineCount = Math.max(...cells.map(lines => lines.length));
            const fullHeight = Math.max(25, lineCount * rowLineHeight + 12);
            // Keep normal rows together; only rows taller than a whole page
            // are split, with an explicit continuation label on each new page.
            if (y + fullHeight > contentBottom && y > bodyTop) nextPage();
            let offset = 0;
            while (offset < lineCount) {
                const continuationHeight = offset > 0 ? 14 : 0;
                if (contentBottom - y < continuationHeight + 25) nextPage();
                const capacity = Math.floor((contentBottom - y - continuationHeight - 12) / rowLineHeight);
                const count = Math.min(lineCount - offset, capacity);
                const height = continuationHeight + Math.max(25, count * rowLineHeight + 12);
                doc.rect(left, y, width, height).fill(row.muted ? '#F3F4F6' : '#FAFAFF');
                if (offset > 0) {
                    doc.font('Helvetica-Bold').fontSize(7).fillColor('#4B5563');
                    drawLines([`Movimiento #${row.id} · continuación`], left + cellPadding, y + 4, width - 2 * cellPadding, 9);
                }
                doc.font('Helvetica').fontSize(8).fillColor(row.muted ? '#6B7280' : '#111827');
                let x = left;
                cells.forEach((lines, index) => {
                    drawLines(lines.slice(offset, offset + count), x + cellPadding, y + continuationHeight + 6, columns[index] - 2 * cellPadding, rowLineHeight, index === headers.indexOf('Importe') ? 'right' : 'left');
                    x += columns[index];
                });
                y += height + 3;
                offset += count;
                if (offset < lineCount) nextPage();
            }
        }
        if (!rows.length) {
            doc.fillColor('#4B5563').font('Helvetica').fontSize(10);
            drawLines(['No hay movimientos para los filtros seleccionados.'], left, y + 8, width, 12);
            y += 30;
        }
        doc.font('Helvetica').fontSize(10);
        const totalLines = totals.map(total => wrapReportText(doc, total, width));
        const totalsHeight = 12 + 18 + totalLines.reduce((height, lines) => height + lines.length * 12 + 6, 0);
        if (y + totalsHeight > contentBottom) nextPage();
        y += 12;
        doc.fillColor('#4338CA').font('Helvetica-Bold').fontSize(10);
        drawLines([summaryTitle], left, y, width, 12);
        y += 18;
        doc.fillColor('#111827').font('Helvetica').fontSize(10);
        totalLines.forEach(lines => {
            drawLines(lines, left, y, width, 12);
            y += lines.length * 12 + 6;
        });
        const pages = doc.bufferedPageRange();
        for (let index = pages.start; index < pages.start + pages.count; index++) {
            doc.switchToPage(index);
            // The footer is intentionally inside the bottom margin. Temporarily
            // relax it, as in movement receipts, to avoid an implicit new page.
            const bottomMargin = doc.page.margins.bottom;
            doc.page.margins.bottom = 0;
            doc.fillColor('#6B7280').font('Helvetica').fontSize(7).text(`${footer} · Página ${index + 1} de ${pages.count}`, left, doc.page.height - 35, { width, height: 10, align: 'center', lineBreak: false });
            doc.page.margins.bottom = bottomMargin;
        }
        doc.end();
    });
}
