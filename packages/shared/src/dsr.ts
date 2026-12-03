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
  section: DsrSection;
  name: string;
  unit: string;
  detail?: string;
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
}

export interface DsrDetail {
  form: DsrForm;
  sequence: number;
  blockers: string[];
  corrections: DsrCorrection[];
  sourceReview: DsrBaseline | null;
  versions: { version: number; finalizedAt: string }[];
}

export interface DsrDate {
  businessDate: string;
  status: 'Not started' | 'Draft' | 'Finalized';
  version: number | null;
  closed: boolean;
}

export function dsrDisplay(value: string | null | undefined): string {
  return value ?? 'Unavailable';
}
