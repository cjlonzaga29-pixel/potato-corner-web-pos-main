export const DSR_TEMPLATE_VERSION = 1;

export const DSR_SECTIONS = [
  'RAW MATERIALS', 'FLAVORED FRIES', 'CRUNCHY CHICKEN POPS', 'LOOPYS',
  'MIX & MAX', 'BEVERAGES', 'FLAVORINGS', 'OTHERS SUPPLIES',
] as const;

export const DSR_COLUMNS = [
  { key: 'name', label: 'Particulars', width: 23 },
  { key: 'unit', label: 'Unit', width: 5 },
  { key: 'begin', label: 'Beg.', width: 9 },
  { key: 'delivery', label: 'Del.', width: 9 },
  { key: 'pullout', label: 'Pull out', width: 9 },
  { key: 'total', label: 'Total', width: 9 },
  { key: 'ending', label: 'Ending', width: 9 },
  { key: 'usage', label: 'Usage', width: 9 },
  { key: 'price', label: 'U. Price', width: 9 },
  { key: 'amount', label: 'Amount', width: 9 },
] as const;

export const DSR_DENOMINATIONS = [1000, 500, 200, 100, 50, 20, 10, 5, 1] as const;
export const DSR_SUMMARY = [
  ['gcash', 'GCash'], ['foodPanda', 'Food Panda'], ['grab', 'Grab'],
  ['deliveryFee', 'Delivery Fee'], ['storeExpenses', 'Store Expenses'],
  ['cashAdvance', 'Cash Advance'], ['salary', 'Salary'],
] as const;

export type DsrSection = (typeof DSR_SECTIONS)[number];

export interface DsrField {
  label: string;
  value: string | null;
  note?: string;
  edit?: 'money' | 'quantity' | 'count' | 'text';
  required?: boolean;
}

export interface DsrRow {
  id: string;
  section: DsrSection | 'EXPENSES' | 'UNMAPPED';
  name: string;
  unit: string;
  detail?: string;
  kind?: 'sale' | 'stock' | 'supply' | 'expense' | 'manual';
  tender?: 'cash' | 'gcash' | 'maya' | 'other';
}

export interface DsrEvidence {
  id: string;
  label: string;
  source: string;
  at: string;
  actor?: { id: string; name: string | null };
  fingerprint: string;
  facts?: Record<string, string | null>;
}

export interface DsrRowChange {
  action: 'manual' | 'exclude' | 'restore';
  row: DsrRow;
  quantity?: string;
  before: 'absent' | 'included' | 'excluded';
  after: 'included' | 'excluded';
  reason: string;
  actorId: string;
  actorName: string;
  createdAt: string;
  version: number;
  sequence: number;
}

export interface DsrBaseline {
  templateVersion: number;
  businessDate: string;
  branch: { id: string; name: string; code: string };
  generatedAt: string;
  fingerprint: string;
  sources: { start: string; end: string; records: Record<string, string[]> };
  crewIds: string[];
  rows: DsrRow[];
  fields: Record<string, DsrField>;
  notes: string[];
  blockers: string[];
  evidence?: DsrEvidence[];
  hasActivity?: boolean;
}

export interface DsrCorrection {
  field: string;
  label: string;
  original: string | null;
  previous: string | null;
  value: string | null;
  reason: string;
  reverted: boolean;
  actorId: string;
  actorName: string;
  createdAt: string;
  version: number;
  sequence: number;
}

export interface DsrForm {
  baseline: DsrBaseline;
  values: Record<string, string | null>;
  correctedFields: string[];
  preparedBy: string;
  version: number;
  finalizedAt: string | null;
  rows?: DsrRow[];
  excludedRows?: DsrRow[];
  recordedTotals?: Record<string, string | null>;
}

export interface DsrDetail {
  form: DsrForm;
  sequence: number;
  blockers: string[];
  corrections: DsrCorrection[];
  sourceReview: DsrBaseline | null;
  rowChanges?: DsrRowChange[];
  versions: { version: number; finalizedAt: string }[];
}

export interface DsrDate {
  businessDate: string;
  status: 'In Progress' | 'Needs Review' | 'No Activity' | 'Finalized';
  version: number | null;
  hasActivity: boolean;
}

export interface DsrSourceStatus {
  changed: boolean;
  checkedAt: string;
  changes: { added: DsrEvidence[]; removed: DsrEvidence[]; edited: DsrEvidence[] };
}

export function dsrDisplay(value: string | null | undefined): string {
  return value ?? 'Unavailable';
}

export function compareDsrEvidence(before: DsrBaseline, after: DsrBaseline): DsrSourceStatus {
  const key = (item: DsrEvidence) => `${item.source}.${item.id}`;
  const previous = new Map((before.evidence ?? []).map((item) => [key(item), item]));
  const latest = new Map((after.evidence ?? []).map((item) => [key(item), item]));
  return { changed: after.fingerprint !== before.fingerprint, checkedAt: after.generatedAt, changes: {
    added: [...latest].filter(([id]) => !previous.has(id)).map(([, item]) => item),
    removed: [...previous].filter(([id]) => !latest.has(id)).map(([, item]) => item),
    edited: [...latest].filter(([id, item]) => previous.has(id) && previous.get(id)?.fingerprint !== item.fingerprint).map(([, item]) => item),
  } };
}

export function dsrRowDetail(row: DsrRow, values: DsrForm['values'], corrected: readonly string[]): string | undefined {
  if (row.kind === 'supply') {
    const price = values[`${row.id}.price`];
    const amount = values[`${row.id}.amount`];
    return [row.detail, price == null ? undefined : `PHP ${price} / unit`, `Collected PHP ${dsrDisplay(amount)}${corrected.includes(`${row.id}.amount`) ? '*' : ''}`].filter(Boolean).join(' · ');
  }
  return row.detail;
}

export function dsrComparison(form: DsrForm) {
  const labels = [['totalSales', 'Total Sales'], ['productGross', 'Gross product lines'],
    ['supplyCollections', 'Paid supplies'], ['totalCollected', 'Total collections'],
    ['storeExpenses', 'Store Expenses'], ['cashOnHand', 'Cash On Hand']] as const;
  return labels.flatMap(([key, label]) => {
    const recorded = form.recordedTotals?.[key];
    const reported = form.values[key];
    return recorded !== undefined && recorded !== reported ? [{ key, label, recorded, reported }] : [];
  });
}
