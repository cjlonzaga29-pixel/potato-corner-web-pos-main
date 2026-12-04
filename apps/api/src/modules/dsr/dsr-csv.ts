import { DSR_COLUMNS, DSR_SALES_ACTIVITY, DSR_TOTAL_SUMMARY, dsrDisplay, dsrPaperValue, dsrPolicyRows, type DsrForm } from '@potato-corner/shared';
import { escapeCsvField } from '../../lib/reports/csv.js';

export function renderDsrCsv(form: DsrForm) {
  const rows = form.rows ?? form.baseline.rows;
  const byId = new Map([...rows, ...(form.excludedRows ?? [])].map((row) => [row.id, row]));
  const excluded = new Set(form.excludedRows?.map((row) => row.id));
  const shown = new Set(form.snapshot?.fields);
  const display = form.snapshot ? dsrPaperValue : dsrDisplay;
  const output = [['Branch', 'Date', 'Version', 'Policy', 'Section', 'Row ID', 'Particular', 'Unit', 'Metric', 'Recorded', 'Reported', 'Provenance']];
  const identity = [form.baseline.branch.name, form.baseline.businessDate, String(form.version), String(form.baseline.calculationPolicyVersion ?? 1)];
  const summaries = new Map<string, string>([...DSR_SALES_ACTIVITY, ...DSR_TOTAL_SUMMARY]);
  if (form.snapshot) {
    for (const group of dsrPolicyRows(form)) for (const { key, label } of group.lines) if (!summaries.has(key)) summaries.set(key, label);
    for (const [label, value] of [['Branch code', form.baseline.branch.code], ['Finalized at', form.finalizedAt ?? ''], ['Prepared by', form.preparedBy]]) {
      output.push([...identity, 'Report', '', '', '', label ?? '', '', value ?? '', 'Snapshot']);
    }
    if (!shown.size && !rows.length) output.push([...identity, 'Report', '', 'No reported activity', '', '', '', '', 'Snapshot']);
  }
  const representedRows = new Set<string>();
  for (const [key, value] of Object.entries(form.values)) {
    if (form.snapshot && !shown.has(key)) continue;
    const rowId = key.slice(0, key.lastIndexOf('.'));
    const row = byId.get(rowId);
    const field = form.baseline.fields[key];
    if (row) representedRows.add(rowId);
    const recorded = form.recordedTotals && Object.hasOwn(form.recordedTotals, key) ? form.recordedTotals[key] : field?.value;
    const state = excluded.has(rowId) ? 'Excluded' : row?.kind === 'manual' || form.correctedFields.includes(key) ? 'Report-only' : 'Recorded or calculated';
    const metric = row && DSR_COLUMNS.find((column) => column.key === key.slice(rowId.length + 1))?.label;
    const label = form.snapshot ? metric ?? summaries.get(key) ?? field?.label ?? key : field?.label ?? key;
    output.push([...identity,
      row?.section ?? 'Summary', row?.id ?? '', row?.name ?? '', row?.unit ?? '', label, display(recorded), display(value), state]);
  }
  if (form.snapshot) for (const row of rows) {
    if (!representedRows.has(row.id)) output.push([...identity, row.section, row.id, row.name, row.unit, '', '', '', 'Recorded']);
  }
  const csvField = (value: string) => /^-?\d+(\.\d+)?$/.test(value) ? value : escapeCsvField(value.replaceAll('\r', '\n').trim());
  return Buffer.from(output.map((row) => row.map(csvField).join(',')).join('\n'));
}
