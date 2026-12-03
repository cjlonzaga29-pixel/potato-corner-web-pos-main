import { dsrDisplay, type DsrForm } from '@potato-corner/shared';
import { escapeCsvField } from '../../lib/reports/csv.js';

export function renderDsrCsv(form: DsrForm) {
  const rows = form.rows ?? form.baseline.rows;
  const byId = new Map([...rows, ...(form.excludedRows ?? [])].map((row) => [row.id, row]));
  const excluded = new Set(form.excludedRows?.map((row) => row.id));
  const output = [['Branch', 'Date', 'Version', 'Policy', 'Section', 'Row ID', 'Particular', 'Unit', 'Metric', 'Recorded', 'Reported', 'Provenance']];
  for (const [key, value] of Object.entries(form.values)) {
    const rowId = key.slice(0, key.lastIndexOf('.'));
    const row = byId.get(rowId);
    const field = form.baseline.fields[key];
    const recorded = form.recordedTotals && Object.hasOwn(form.recordedTotals, key) ? form.recordedTotals[key] : field?.value;
    const state = excluded.has(rowId) ? 'Excluded' : row?.kind === 'manual' || form.correctedFields.includes(key) ? 'Report-only' : 'Recorded or calculated';
    output.push([form.baseline.branch.name, form.baseline.businessDate, String(form.version), String(form.baseline.calculationPolicyVersion ?? 1),
      row?.section ?? 'Summary', row?.id ?? '', row?.name ?? '', row?.unit ?? '', field?.label ?? key, dsrDisplay(recorded), dsrDisplay(value), state]);
  }
  const csvField = (value: string) => /^-?\d+(\.\d+)?$/.test(value) ? value : escapeCsvField(value.replaceAll('\r', '\n').trim());
  return Buffer.from(output.map((row) => row.map(csvField).join(',')).join('\n'));
}
