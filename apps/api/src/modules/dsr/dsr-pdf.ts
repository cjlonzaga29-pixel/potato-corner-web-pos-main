import React from 'react';
import { Document, Page, Text, View, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { DSR_COLUMNS, DSR_DENOMINATIONS, DSR_SECTIONS, DSR_SALES_ACTIVITY, dsrFormValue, dsrPaperSummary, dsrRowDetail, dsrSectionLabel, dsrTransferKey, type DsrForm, type DsrRow } from '@potato-corner/shared';
import { estimateTextWidthPt } from '../../lib/reports/pdf.js';

const e = React.createElement;
const ink = '#253429';
const PAGE_MARGIN = 26;
const PAGE_WIDTH = 595.28 - 2 * PAGE_MARGIN;
const TABLE_GAP = 13;
const styles = StyleSheet.create({
  page: { paddingTop: 53, paddingHorizontal: PAGE_MARGIN, paddingBottom: 34, fontFamily: 'Helvetica', fontSize: 8, color: ink },
  policyPage: { paddingTop: 46, paddingBottom: 32, fontSize: 7.5 },
  title: { position: 'absolute', left: 26, right: 26, top: 22, textAlign: 'center', fontSize: 15, fontWeight: 700, letterSpacing: 1 },
  footer: { position: 'absolute', bottom: 16, left: 26, right: 26, textAlign: 'center', fontSize: 7 },
  heading: { fontSize: 10, fontWeight: 700 },
  table: { borderTop: `0.6pt solid ${ink}`, borderLeft: `0.6pt solid ${ink}` },
  line: { flexDirection: 'row' },
  cell: { paddingHorizontal: 3, paddingVertical: 2.5, borderBottom: `0.6pt solid ${ink}`, borderRight: `0.6pt solid ${ink}`, textAlign: 'right' },
  section: { backgroundColor: '#edf1ec', fontWeight: 700, textAlign: 'center', letterSpacing: 0.25 },
  left: { textAlign: 'left' },
  center: { textAlign: 'center' },
  compactSpace: { marginTop: 6 },
  compactHeader: { gap: 3, paddingTop: 2 },
  compactPair: { flexDirection: 'row', gap: TABLE_GAP, alignItems: 'flex-start' },
});

type Cell = { text: string; width: number; align?: 'left' | 'center'; bold?: boolean; fontSize?: number };

function line(cells: Cell[], heading = false) {
  return e(View, { style: styles.line, wrap: false, minPresenceAhead: heading ? 23 : 0, key: cells.map((cell) => cell.text).join('|') },
    cells.map((cell, index) => e(Text, { key: index, style: [styles.cell, { width: `${cell.width}%` },
      ...(cell.fontSize ? [{ fontSize: cell.fontSize }] : []),
      ...(cell.align === 'left' ? [styles.left] : cell.align === 'center' ? [styles.center] : []),
      ...(cell.bold ? [{ fontWeight: 700 }] : []), ...(heading ? [styles.section] : [])] }, cell.text)));
}

function band(label: string) {
  return line([{ text: label, width: 100 }], true);
}

function fitStockText(text: string, width: number) {
  const available = width - 6;
  if (text === 'Unavailable') return { text, fontSize: available < 42 ? 7 : 8 };
  const words = text.split(/\s+/);
  if (words.every((word) => estimateTextWidthPt(word, 8) <= available)) return { text };
  const fontSize = 7;
  return {
    fontSize,
    text: text.replace(/\S+/g, (word) => {
      if (estimateTextWidthPt(word, fontSize) <= available) return word;
      const lines: string[] = [];
      let part = '';
      for (const character of word) {
        if (part && estimateTextWidthPt(part + character, fontSize) > available) {
          lines.push(part);
          part = '';
        }
        part += character;
      }
      return [...lines, part].join('\n');
    }),
  };
}

function stockTable(form: DsrForm, section: DsrRow['section'], rows: DsrRow[]) {
  const total = DSR_COLUMNS.reduce<number>((sum, column) => sum + column.width, 0);
  const widthOf = (width: number) => width / total * 100;
  function paperRow(row: DsrRow) {
    const detail = dsrRowDetail(row, form.values, form.correctedFields);
    const transfer = dsrTransferKey(form, row);
    return e(React.Fragment, { key: row.id }, line(DSR_COLUMNS.map(({ key, width }) => {
      const field = row.id + '.' + key;
      const value = key === 'name' ? row.name + (detail ? ' (' + detail + ')' : '') : key === 'unit' ? row.unit : dsrFormValue(form, field);
      const text = key === 'delivery' && transfer && form.values[transfer] != null
        ? [form.values[field] == null ? '' : value, 'Transfer in', dsrFormValue(form, transfer)].filter(Boolean).join('\n') : value;
      return { ...fitStockText(text, PAGE_WIDTH * width / total), width: widthOf(width), align: key === 'name' ? 'left' : key === 'unit' ? 'center' : undefined };
    })));
  }
  return e(View, { style: styles.table },
    band(dsrSectionLabel(section)),
    line(DSR_COLUMNS.map(({ label, width }) => ({ text: label, width: widthOf(width) })), true),
    rows.map(paperRow));
}

function summaryLine(label: string, value: string, bold = false) {
  return line([{ text: label, width: 60, align: 'left', bold }, { text: value, width: 40, bold }]);
}

function compactDocument(form: DsrForm) {
  const { baseline } = form;
  const shown = new Set(form.snapshot?.fields ?? Object.keys(form.values).filter((key) => form.values[key] != null));
  const rows = form.rows ?? baseline.rows;
  const v = (key: string) => dsrFormValue(form, key);
  const group = (title: string, lines: readonly (readonly [string, string])[]) => {
    const visible = lines.filter(([key]) => shown.has(key));
    return visible.length
      ? e(View, { key: title, style: [styles.table, styles.compactSpace] }, band(title),
        ...visible.map(([key, label]) => e(React.Fragment, { key }, summaryLine(label, v(key)))))
      : null;
  };
  const stock = (sections: readonly DsrRow['section'][]) => sections.flatMap((section) => {
    const matching = rows.filter((row) => row.section === section);
    return matching.length ? [e(View, { key: section, style: styles.compactSpace }, stockTable(form, section, matching))] : [];
  });
  const denominations = DSR_DENOMINATIONS.filter((amount) => shown.has(`cash.${amount}`) || shown.has(`cash.amount.${amount}`));
  const expenses = rows.filter((row) => row.section === 'EXPENSES');
  const sales = group('SALES AND COLLECTIONS (PHP)', DSR_SALES_ACTIVITY);
  const summary = group('SALES AND EXPENSES', dsrPaperSummary(form));
  return e(Document, { title: `Daily Sales Report ${baseline.businessDate} v${form.version}` },
    e(Page, { size: 'A4', style: [styles.page, styles.policyPage] },
      e(Text, { style: styles.title, fixed: true }, 'DAILY SALES REPORT'),
      e(Text, { style: styles.footer, fixed: true, render: ({ pageNumber, totalPages }) =>
        `${baseline.businessDate}  |  Version ${form.version}  |  ${pageNumber} / ${totalPages}` }),
      e(View, { style: styles.compactHeader, wrap: false },
        e(Text, { style: styles.heading }, 'Potato Corner'),
        e(Text, null, `Branch  ${baseline.branch.name} (${baseline.branch.code})`),
        e(Text, null, `Date  ${baseline.businessDate} / Asia/Manila`),
        e(Text, null, `Finalized / Version ${form.version}`),
        e(Text, null, 'Prepared by  ' + form.preparedBy)),
      !rows.length && !shown.size && e(Text, { style: styles.compactSpace }, 'No reported activity'),
      baseline.crewIds.length > 0 && e(View, { style: [styles.table, styles.compactSpace] },
        line([{ text: 'Crew on Duty', width: 42 }, { text: 'Time In', width: 21 }, { text: 'Time Out', width: 21 }, { text: 'Day Hours', width: 16 }], true),
        ...baseline.crewIds.map((id) => e(React.Fragment, { key: id }, line([
          { text: v(`crew.${id}.name`), width: 42, align: 'left' },
          { text: v(`crew.${id}.in`), width: 21 },
          { text: v(`crew.${id}.out`), width: 21 }, { text: v(`crew.${id}.hours`), width: 16 },
        ])))),
      ...stock(DSR_SECTIONS.slice(0, 6)),
      sales && summary ? e(View, { style: styles.compactPair, wrap: false },
        e(View, { style: { flex: 1 } }, sales), e(View, { style: { flex: 1 } }, summary)) : sales ?? summary,
      ...stock([...DSR_SECTIONS.slice(6), 'UNMAPPED']),
      (denominations.length > 0 || shown.has('cash.coins') || shown.has('cashOnHand')) && e(View, { style: [styles.table, styles.compactSpace, { width: 168 }] },
        band('SALES BREAKDOWN'),
        ...denominations.map((amount) => e(React.Fragment, { key: amount }, line([
          { text: String(amount), width: 34, align: 'left' },
          { text: v(`cash.${amount}`), width: 23 }, { text: v(`cash.amount.${amount}`), width: 43 },
        ]))),
        shown.has('cash.coins') && summaryLine('Centavos', v('cash.coins')),
        shown.has('cashOnHand') && summaryLine('DENOMINATION TOTAL', v('cashOnHand'), true)),
      expenses.length > 0 && e(View, { style: [styles.table, styles.compactSpace] }, band('EXPENSE DETAIL'),
        ...expenses.map((row) => e(React.Fragment, { key: row.id },
          line([{ ...fitStockText(row.detail ? `${row.name} / ${row.detail}` : row.name, PAGE_WIDTH * 0.6), width: 60, align: 'left' },
            { text: v(row.id + '.amount'), width: 40 }]))))));
}

export async function renderDsrPdf(form: DsrForm): Promise<Buffer> {
  if (!form.finalizedAt || form.baseline.templateVersion !== 1) throw new Error('Unsupported finalized DSR snapshot');
  return renderToBuffer(compactDocument(form));
}
