import React from 'react';
import { Document, Page, Text, View, StyleSheet, renderToBuffer } from '@react-pdf/renderer';
import { DSR_COLUMNS, DSR_DENOMINATIONS, DSR_SECTIONS, DSR_SUMMARY, dsrComparison, dsrDisplay, dsrPolicyRows, dsrRowDetail, type DsrForm, type DsrRow } from '@potato-corner/shared';
import { estimateTextWidthPt } from '../../lib/reports/pdf.js';

const e = React.createElement;
const ink = '#253429';
const PAGE_MARGIN = 26;
const PAGE_WIDTH = 595.28 - 2 * PAGE_MARGIN;
const TABLE_GAP = 13;
const DRAWER_WIDTH = 142;
const styles = StyleSheet.create({
  page: { paddingTop: 53, paddingHorizontal: PAGE_MARGIN, paddingBottom: 34, fontFamily: 'Helvetica', fontSize: 8, color: ink },
  policyPage: { paddingTop: 46, paddingBottom: 32, fontSize: 7.5 },
  title: { position: 'absolute', left: 26, right: 26, top: 22, textAlign: 'center', fontSize: 15, fontWeight: 700, letterSpacing: 1 },
  footer: { position: 'absolute', bottom: 16, left: 26, right: 26, textAlign: 'center', fontSize: 7 },
  split: { flexDirection: 'row', alignItems: 'flex-start', gap: TABLE_GAP, marginBottom: 10 },
  branch: { flexGrow: 1, gap: 4, paddingTop: 4 },
  heading: { fontSize: 10, fontWeight: 700 },
  table: { borderTop: `0.6pt solid ${ink}`, borderLeft: `0.6pt solid ${ink}` },
  line: { flexDirection: 'row' },
  cell: { paddingHorizontal: 3, paddingVertical: 2.5, borderBottom: `0.6pt solid ${ink}`, borderRight: `0.6pt solid ${ink}`, textAlign: 'right' },
  section: { backgroundColor: '#edf1ec', fontWeight: 700, textAlign: 'center', letterSpacing: 0.25 },
  label: { fontWeight: 700, color: ink, textAlign: 'left' },
  left: { textAlign: 'left' },
  center: { textAlign: 'center' },
  muted: { color: '#526259', fontSize: 7 },
  space: { marginTop: 10 },
});

type Cell = { text: string; width: number; align?: 'left' | 'center'; bold?: boolean; fontSize?: number };

function line(cells: Cell[], heading = false) {
  return e(View, { style: styles.line, wrap: false, minPresenceAhead: heading ? 15 : 0, key: cells.map((cell) => cell.text).join('|') },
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

function stockTable(form: DsrForm, sections: readonly string[], lower = false, rows = form.baseline.rows) {
  const columns: readonly (typeof DSR_COLUMNS)[number][] = lower ? DSR_COLUMNS.slice(0, 8) : DSR_COLUMNS;
  const total = columns.reduce<number>((sum, column) => sum + column.width, 0);
  const widthOf = (width: number) => width / total * 100;
  const usableWidth = lower ? PAGE_WIDTH - DRAWER_WIDTH - TABLE_GAP : PAGE_WIDTH;
  function paperRow(row: DsrRow) {
    return e(React.Fragment, { key: row.id }, line(columns.map(({ key, width }) => {
      const detail = dsrRowDetail(row, form.values, form.correctedFields);
      const field = `${row.id}.${key}`;
      const value = key === 'name' ? `${row.name}${detail ? ` (${detail})` : ''}` : key === 'unit' ? row.unit
        : `${dsrDisplay(form.values[field])}${form.baseline.evidence && form.correctedFields.includes(field) ? '*' : ''}`;
      return { ...fitStockText(value, usableWidth * width / total), width: widthOf(width), align: key === 'name' ? 'left' : key === 'unit' ? 'center' : undefined };
    })));
  }
  return e(View, { style: styles.table },
    line(columns.map(({ label, width }) => ({ text: label, width: widthOf(width) })), true),
    sections.map((section) => {
      const sectionRows = rows.filter((row) => row.section === section);
      return e(React.Fragment, { key: section }, band(section), ...(sectionRows.length ? sectionRows.map(paperRow) : [line([{ text: 'No mapped rows for this date', width: 100, align: 'left' }])]));
    }));
}

function summaryLine(label: string, value: string, bold = false) {
  return line([{ text: label, width: 60, align: 'left', bold }, { text: value, width: 40, bold }]);
}

function stockBlocks(form: DsrForm, sections: readonly DsrRow['section'][], limit: number, lower = false) {
  const entries = sections.flatMap<{ section: DsrRow['section']; row: DsrRow | null }>((section) => {
    const rows = (form.rows ?? form.baseline.rows).filter((row) => row.section === section);
    return rows.length ? rows.map((row) => ({ section, row })) : [{ section, row: null }];
  });
  const blocks = [];
  for (let offset = 0; offset < entries.length; offset += limit) {
    const part = entries.slice(offset, offset + limit);
    blocks.push(e(View, { key: `${sections[0]}.${offset}`, style: offset ? styles.space : undefined, wrap: false }, stockTable(form,
      [...new Set(part.map(({ section }) => section))], lower, part.flatMap(({ row }) => row ? [row] : []))));
  }
  return blocks;
}

export async function renderDsrPdf(form: DsrForm): Promise<Buffer> {
  if (!form.finalizedAt || form.baseline.templateVersion !== 1) throw new Error('Unsupported finalized DSR snapshot');
  const { baseline, values } = form;
  const policy = baseline.calculationPolicyVersion;
  const v = (key: string) => `${dsrDisplay(values[key])}${baseline.evidence && form.correctedFields.includes(key) ? '*' : ''}`;
  const crew = baseline.crewIds.map((id) => e(React.Fragment, { key: id }, line([
    { text: v(`crew.${id}.name`), width: 42, align: 'left' },
    { text: v(`crew.${id}.in`), width: policy ? 21 : 29, align: 'center' },
    { text: v(`crew.${id}.out`), width: policy ? 21 : 29, align: 'center' },
    ...(policy ? [{ text: v(`crew.${id}.hours`), width: 16, align: 'center' as const }] : []),
  ])));
  const denoms = e(View, { style: [styles.table, { width: DRAWER_WIDTH }], wrap: false },
    band('SALES BREAKDOWN'),
    ...DSR_DENOMINATIONS.map((amount) => {
      const count = `cash.${amount}`;
      const value = `cash.amount.${amount}`;
      const label = { text: `${amount} ×`, width: 34, align: 'left' as const };
      return policy && values[count] == null && values[value] == null
        ? line([label, { text: 'Unavailable', width: 66 }])
        : line([label, { text: v(count), width: 23 }, { text: v(value), width: 43 }]);
    }),
    ...(values['cash.coins'] !== '0.00' ? [summaryLine('Centavos', v('cash.coins'))] : []),
    summaryLine(policy ? 'DENOMINATION TOTAL' : 'TOTAL', v('cashOnHand'), true));
  const [lowerFirst, ...lowerRest] = stockBlocks(form, DSR_SECTIONS.slice(6), 12, true);
  const shownRows = form.rows ?? baseline.rows;
  const expenses = shownRows.filter((row) => row.section === 'EXPENSES');
  const expenseBlocks = [];
  for (let index = 0; index < expenses.length; index += 18) {
    expenseBlocks.push(e(View, { key: `expenses.${index}`, style: [styles.table, styles.space], wrap: false },
      band('EXPENSE DETAIL'), ...expenses.slice(index, index + 18).map((row) => e(React.Fragment, { key: row.id },
        line([{ ...fitStockText(row.detail ? `${row.name} · ${row.detail}` : row.name, PAGE_WIDTH * 0.6), width: 60, align: 'left' }, { text: v(`${row.id}.amount`), width: 40 }])))));
  }

  const signature = e(View, { key: 'signature', style: styles.space, wrap: false }, e(Text, null, `Prepared by  ${form.preparedBy}`),
    ...(baseline.evidence && form.correctedFields.length ? [e(Text, { style: styles.muted }, '* Report-only correction')] : []));
  const page = (key: string, ...body: (React.ReactNode | undefined)[]) =>
    e(Page, { key, size: 'A4', style: policy ? [styles.page, styles.policyPage] : styles.page },
      e(Text, { style: styles.title, fixed: true }, 'DAILY SALES REPORT'),
      e(Text, { style: styles.footer, fixed: true, render: ({ pageNumber, totalPages }) => `${baseline.businessDate}  |  Version ${form.version}  |  ${pageNumber} / ${totalPages}` }),
      ...body);
  const unmapped = shownRows.some((row) => row.section === 'UNMAPPED') ? stockBlocks(form, ['UNMAPPED'], 12) : [];
  const separateExpenses = expenseBlocks.length > 1;
  const mainEnd = policy && expenseBlocks.length === 1 && !unmapped.length
    ? [e(View, { key: 'prepared-expenses', wrap: false }, expenseBlocks[0], signature)]
    : [...expenseBlocks, ...unmapped, signature];
  const appendix: React.ReactNode[][] = [];
  let remaining = 33;
  for (const { name, lines } of dsrPolicyRows(form)) {
    for (let offset = 0; offset < lines.length; offset += 20) {
      const segment = lines.slice(offset, offset + 20);
      if (!appendix.length || segment.length + 3 > remaining) {
        appendix.push([]);
        remaining = 33;
      }
      remaining -= segment.length + 3;
      appendix.at(-1)?.push(e(View, { key: `${name}.${segment[0]?.key}`, style: [styles.table, styles.space], wrap: false }, band(name),
        ...segment.map(({ key, label }) => {
          const recorded = form.recordedTotals && Object.hasOwn(form.recordedTotals, key) ? form.recordedTotals[key] : baseline.fields[key]?.value;
          const shown = recorded !== undefined && recorded !== values[key] ? `${v(key)} · Recorded ${dsrDisplay(recorded)}` : v(key);
          return summaryLine(label, shown);
        })));
    }
  }
  const document = e(Document, { title: `Daily Sales Report ${baseline.businessDate} v${form.version}` },
    page('main',
      e(View, { style: styles.split },
        e(View, { style: styles.branch },
          e(Text, { style: styles.heading }, 'Potato Corner'),
          e(Text, null, `Branch  ${baseline.branch.name} (${baseline.branch.code})`),
          e(Text, null, `Date  ${baseline.businessDate} · Asia/Manila`),
          e(Text, null, `Finalized · Version ${form.version}`),
          ...(policy ? [e(Text, { key: 'policy' }, `Calculation policy ${policy}`)] : [])),
        e(View, { style: [styles.table, { width: '48%' }] },
          line([{ text: 'Crew on Duty', width: 42 }, { text: 'Time In', width: policy ? 21 : 29 }, { text: 'Time Out', width: policy ? 21 : 29 },
            ...(policy ? [{ text: 'Day Hours', width: 16 }] : [])], true),
          ...(crew.length ? crew : [line([{ text: 'Unavailable · no effective attendance records', width: 100, align: 'left' }])]))),
      ...stockBlocks(form, DSR_SECTIONS.slice(0, 6), 12),
      e(View, { style: [styles.split, styles.space], wrap: false },
        e(View, { style: [styles.branch, { flexBasis: '58%', flexShrink: 1 }] },
          e(Text, { style: styles.label }, values.supplyCollections == null ? 'Recorded sales and collections (PHP)' : 'Sales and collections (PHP)'),
          e(Text, null, `Cash ${v('cash')}   |   Maya ${v('maya')}   |   Other ${v('other')}`),
          e(Text, null, `Discounts ${v('discounts')}   |   Voids ${v('voids')}   |   Refunds processed ${v('refunds')}`),
          ...(values.supplyCollections == null ? [] : [
            e(Text, { key: 'collections' }, `Paid supplies ${v('supplyCollections')}   |   Total collections ${v('totalCollected')}`),
            e(Text, { key: 'supply-tender' }, `Supply tender: Cash ${v('supplies.cash')} · GCash ${v('supplies.gcash')} · Maya ${v('supplies.maya')} · Other ${v('supplies.other')}`),
          ]),
          ...dsrComparison(form).map(({ key, label, recorded, reported }) => e(Text, { key }, `${label} · Recorded ${dsrDisplay(recorded)} · Reported ${dsrDisplay(reported)}`)),
          ...baseline.notes.map((note) => e(Text, { key: note, style: styles.muted }, note))),
        e(View, { style: [styles.table, { width: 186 }] },
          summaryLine('Total Sales', v('totalSales'), true), band('Less Expenses'),
          ...DSR_SUMMARY.map(([key, label]) => summaryLine(label, v(key))),
          ...(policy ? [summaryLine('Expected Cash on Hand', v('drawerExpected'), true), summaryLine('Counted Cash', v('drawerCounted'), true),
            summaryLine('Drawer Variance', v('drawerVariance'))] : [summaryLine('Cash On Hand', v('cashOnHand'), true)]))),
      e(View, { style: styles.split, wrap: false },
        e(View, { style: { flex: 1 } }, lowerFirst), denoms),
      ...lowerRest,
      ...(separateExpenses ? [] : mainEnd)),
    ...(separateExpenses ? expenseBlocks.map((block, index) => page(`expense-page.${index}`, block,
      ...(index === expenseBlocks.length - 1 ? [...unmapped, signature] : []))) : []),
    ...appendix.map((blocks, index) => page(`policy.${index}`, ...blocks)));
  return renderToBuffer(document);
}
