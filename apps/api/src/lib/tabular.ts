import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';

export type Table = { title: string; subtitle?: string; columns: { key: string; label: string }[]; rows: Record<string, unknown>[] };

/** Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR at the start of a cell). */
export function safeCell(value: unknown): string | number {
  if (value == null) return '';
  if (typeof value === 'number') return value;
  const s = value instanceof Date ? value.toISOString() : String(value);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export function toCsv(t: Table): string {
  const esc = (v: unknown) => {
    const s = String(safeCell(v));
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [t.columns.map((c) => esc(c.label)).join(','), ...t.rows.map((r) => t.columns.map((c) => esc(r[c.key])).join(','))];
  return `﻿${lines.join('\r\n')}\r\n`;
}

export async function toXlsx(t: Table): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'everThere CRM';
  const ws = wb.addWorksheet(t.title.slice(0, 31));
  ws.columns = t.columns.map((c) => ({ header: c.label, key: c.key, width: Math.min(40, Math.max(12, c.label.length + 2)) }));
  ws.getRow(1).font = { bold: true };
  for (const r of t.rows) ws.addRow(Object.fromEntries(t.columns.map((c) => [c.key, safeCell(r[c.key])])));
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function toPdf(t: Table): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', layout: t.columns.length > 6 ? 'landscape' : 'portrait', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.font('Helvetica-Bold').fontSize(14).text(t.title);
    if (t.subtitle) doc.font('Helvetica').fontSize(9).fillColor('#667085').text(t.subtitle).fillColor('#101828');
    doc.moveDown();
    const width = doc.page.width - 80;
    const colW = width / t.columns.length;
    const row = (cells: string[], bold = false) => {
      const y = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
      const heights = cells.map((c) => doc.heightOfString(c, { width: colW - 6 }));
      const h = Math.max(...heights, 10);
      if (y + h > doc.page.height - 50) doc.addPage();
      const top = doc.y;
      cells.forEach((c, i) => {
        doc.text(c, 40 + i * colW, top, { width: colW - 6 });
      });
      doc.y = top + h + 4;
      doc.moveTo(40, doc.y - 2).lineTo(40 + width, doc.y - 2).strokeColor('#E4E7EC').stroke();
    };
    row(t.columns.map((c) => c.label), true);
    for (const r of t.rows) row(t.columns.map((c) => String(r[c.key] ?? '')));
    if (!t.rows.length) doc.font('Helvetica').fontSize(9).text('No records for this period.', 40);
    doc.end();
  });
}
