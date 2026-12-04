export const DSR_TEMPLATE_VERSION = 1;
export const DSR_CALCULATION_POLICY_VERSION = 3;

export const DSR_STOCK_METRICS = [
  ['begin', 'Beginning'], ['delivery', 'Delivery'], ['transferIn', 'Transfer In'],
  ['pullout', 'Pullout'], ['transferOut', 'Transfer Out within Pullout'], ['otherPullouts', 'Other Pullouts'],
  ['total', 'Total Before Usage'], ['salesUsage', 'Sales Usage'], ['supplyUsage', 'Extra Supplies Usage'],
  ['waste', 'Waste'], ['adjustments', 'Signed Adjustments'], ['reversals', 'Stock Reversals'],
  ['other', 'Other Ledger Changes'], ['ending', 'Ending'], ['inventoryCost', 'Recorded Movement Cost (PHP)'],
] as const;

export const DSR_CHANNELS = [['pos', 'Walk-in / POS'], ['foodpanda', 'Foodpanda'], ['grab', 'Grab'], ['other', 'Other recorded channel'], ['unknown', 'Unknown channel']] as const;
export const DSR_CASH_METRICS = [
  ['drawerOpening', 'Opening Cash'], ['drawerCollections', 'Recorded Cash Collections'], ['drawerCashIn', 'Recorded Cash In'],
  ['drawerRefunds', 'Recorded Cash Refunds'], ['drawerVoids', 'Cash Sale Voids'], ['drawerExpenses', 'Expenses Paid From Drawer'],
  ['drawerCashOut', 'Recorded Cash Out'], ['drawerExpected', 'Expected Cash on Hand'], ['drawerCounted', 'Counted Cash'],
  ['drawerVariance', 'Drawer Variance'], ['cashOnHand', 'Denomination Total'],
] as const;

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
  sourcePresent?: boolean;
  knownAbsent?: true;
  unreconciled?: true;
}

export interface DsrRow {
  id: string;
  section: DsrSection | 'EXPENSES' | 'UNMAPPED';
  name: string;
  unit: string;
  detail?: string;
  kind?: 'sale' | 'stock' | 'supply' | 'expense' | 'manual';
  tender?: 'cash' | 'gcash' | 'maya' | 'other';
  unitId?: string;
  expenseTypeId?: string;
  supplyKind?: 'free' | 'paid';
  sourcePresent?: boolean;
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
  calculationPolicyVersion?: number;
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
  paper?: true;
}

export interface DsrCorrection {
  field: string;
  label: string;
  original: string | null;
  previous: string | null;
  value: string | null;
  reason: string;
  reverted: boolean;
  override?: boolean;
  calculated?: string | null;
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
  calculatedTotals?: Record<string, string | null>;
  snapshot?: { fields: string[] };
}

export function dsrOverrideType(key: string): DsrField['edit'] {
  if (/^(?:stock|legacy)\..+\.(pullout|total|usage|ending)$/.test(key)) return 'quantity';
  if (/^(sale|supply|supply-catalog)\..+\.amount$/.test(key)) return 'money';
  if (['totalSales', 'productGross', 'totalCollected', 'supplyCollections', 'storeExpenses', 'cashOnHand',
    'drawerExpected', 'drawerCounted', 'drawerVariance', 'discounts', 'refunds', 'voids'].includes(key)) return 'money';
  return undefined;
}

export function dsrFormValue(form: DsrForm, key: string) {
  return form.baseline.paper ? dsrPaperValue(form.values[key]) : dsrDisplay(form.values[key]);
}

export function dsrPaperValue(value: string | null | undefined) {
  return value && /^-?0(?:\.0+)?$/.test(value) ? '0' : value ?? '';
}

export function dsrSameCellValue(input: string, current: string | null | undefined, edit: DsrField['edit']) {
  const value = input.trim();
  if (value === (current ?? '')) return true;
  const numeric = /^-?\d+(?:\.\d+)?$/;
  if (edit === 'text' || current == null || !numeric.test(value) || !numeric.test(current)) return false;
  const decimal = (text: string) => {
    const [whole = '', fraction = ''] = text.replace(/^-/, '').split('.');
    const digits = whole.replace(/^0+/, '') + '.' + fraction.replace(/0+$/, '');
    return text.startsWith('-') && digits !== '.' ? '-' + digits : digits;
  };
  return decimal(value) === decimal(current);
}

export function dsrTransferKey(form: DsrForm, row: DsrRow) {
  const key = row.id + '.transferIn';
  return Object.hasOwn(form.baseline.fields, key) && (!form.snapshot || form.snapshot.fields.includes(key))
    ? key : undefined;
}

export function dsrSectionLabel(section: DsrRow['section']) {
  if (section === 'OTHERS SUPPLIES') return 'OTHER SUPPLIES';
  if (section === 'UNMAPPED') return 'UNCLASSIFIED ITEMS';
  return section;
}

export const DSR_SALES_ACTIVITY = [
  ['cash', 'Cash'], ['gcash', 'GCash'], ['maya', 'Maya'], ['other', 'Other'],
  ['discounts', 'Discounts'], ['voids', 'Voids'], ['refunds', 'Refunds processed'],
  ['supplyCollections', 'Paid supplies'], ['totalCollected', 'Total collections'],
  ['supplies.cash', 'Supply tender · Cash'], ['supplies.gcash', 'Supply tender · GCash'],
  ['supplies.maya', 'Supply tender · Maya'], ['supplies.other', 'Supply tender · Other'],
] as const;

export const DSR_TOTAL_SUMMARY = [
  ['totalSales', 'Total Sales'], ...DSR_SUMMARY, ['drawerExpected', 'Expected Cash on Hand'],
  ['drawerCounted', 'Counted Cash'], ['drawerVariance', 'Drawer Variance'],
] as const;

export function dsrPaperSummary(form: DsrForm) {
  return form.baseline.calculationPolicyVersion ? DSR_TOTAL_SUMMARY
    : [['totalSales', 'Total Sales'], ...DSR_SUMMARY, ['cashOnHand', 'Cash On Hand']] as const;
}

export function dsrPolicyRows(form: DsrForm) {
  if (!form.baseline.calculationPolicyVersion) return [];
  const groups = [
    { name: 'Sales Channels (PHP)', lines: DSR_CHANNELS.map(([key, label]) => ({ label, key: `channel.${key}` })) },
    { name: 'Product Payment Methods (PHP)', lines: [
      { key: 'cash', label: 'Cash' }, { key: 'gcash', label: 'GCash' }, { key: 'maya', label: 'Maya' },
      { key: 'payment.card', label: 'Card' }, { key: 'other', label: 'Other / unspecified' },
    ] },
    { name: 'Cash Reconciliation (PHP)', lines: DSR_CASH_METRICS.map(([key, label]) => ({ label, key })) },
    { name: 'Costs and Amounts (PHP)', lines: [
      { label: 'Product sales after recorded discounts', key: 'totalSales' },
      { label: 'Gross product lines', key: 'productGross' },
      { label: 'Stock movement cost', key: 'inventoryCost' },
      { label: 'Free supply inventory cost', key: 'supplyCost.free' },
      { label: 'Paid supply inventory cost', key: 'supplyCost.paid' },
      { label: 'Paid supply collections', key: 'supplyCollections' },
      { label: 'Expenses', key: 'storeExpenses' },
    ] },
    { name: 'Section Quantity Subtotals', lines: Object.entries(form.baseline.fields)
      .filter(([key]) => key.startsWith('stockSubtotal.')).map(([key, field]) => ({ key, label: field.label })) },
    { name: 'Expense Type Subtotals (PHP)', lines: Object.entries(form.baseline.fields)
      .filter(([key]) => key.startsWith('expenseSubtotal.')).map(([key, field]) => ({ key, label: field.label })) },
    { name: 'Section Gross Sales (PHP)', lines: Object.entries(form.baseline.fields)
      .filter(([key]) => key.startsWith('salesSubtotal.')).map(([key, field]) => ({ key, label: field.label })) },
    ...(form.rows ?? form.baseline.rows).filter((row) => row.kind === 'stock').map((row) => ({
      name: `${row.name} (${row.unit})`, lines: DSR_STOCK_METRICS.map(([key, label]) => ({ key: `${row.id}.${key}`, label })),
    })),
  ];
  if (!form.snapshot) return groups;
  const shown = new Set(form.snapshot.fields);
  return groups.map((group) => ({ ...group, lines: group.lines.filter(({ key }) => shown.has(key)) }))
    .filter(({ lines }) => lines.length);
}

export interface DsrDetail {
  form: DsrForm;
  sequence: number;
  blockers: string[];
  notice?: string;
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
  if (row.kind === 'supply' && row.sourcePresent === undefined) {
    const price = values[`${row.id}.price`];
    const amount = values[`${row.id}.amount`];
    const costKey = `${row.id}.inventoryCost`;
    const cost = Object.hasOwn(values, costKey) ? `Inventory cost PHP ${dsrDisplay(values[costKey])}` : undefined;
    return [row.detail, price == null ? undefined : `PHP ${price} / unit`, cost, `Collected PHP ${dsrDisplay(amount)}${corrected.includes(`${row.id}.amount`) ? '*' : ''}`].filter(Boolean).join(' · ');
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
