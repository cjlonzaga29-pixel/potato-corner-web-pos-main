import { Prisma, type DsrReportEvent } from '@prisma/client';
import { z } from 'zod';
import {
  DSR_DENOMINATIONS, DSR_SECTIONS, ROLES, compareDsrEvidence, dsrOverrideType, dsrSameCellValue, type DsrBaseline, type DsrCorrection, type DsrDetail,
  type DsrField, type DsrForm, type DsrRow, type DsrRowChange, type JwtPayload,
} from '@potato-corner/shared';
import { prisma } from '../../lib/prisma.js';
import { getAccessibleBranchIds } from '../../lib/branch-access.js';
import { manilaDateKey } from '../../lib/manila-time.js';
import { ReportError } from '../reports/reports.types.js';
import { dsrWindow, listDsrDates, readDsrSource } from './dsr-source.js';
import { deriveStock } from './dsr-stock.js';
import { policyTotals } from './dsr-totals.js';
import { randomUUID } from 'node:crypto';

const reason = z.string().trim().max(500).optional();
const sequence = z.number().int().positive();
const label = (length: number) => z.string().trim().min(1).max(length).refine((value) => !/\p{Cc}/u.test(value));
export const dsrAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('open') }),
  z.object({ action: z.literal('correct'), sequence, reason,
    fields: z.record(z.string().min(1).max(200), z.string().trim().max(120).nullable())
      .refine((fields) => Object.keys(fields).length > 0 && Object.keys(fields).length <= 500, 'Save up to 500 edited cells at a time.') }),
  z.object({ action: z.literal('revert'), sequence, reason, field: z.string().max(200) }),
  z.object({ action: z.literal('exclude'), sequence, reason, rowId: z.string().min(1).max(200) }),
  z.object({ action: z.literal('restore'), sequence, reason, rowId: z.string().min(1).max(200) }),
  z.object({ action: z.literal('manual'), sequence, reason, section: z.enum([...DSR_SECTIONS, 'EXPENSES']),
    name: label(100), unit: label(20), quantity: z.string().trim().optional() }),
  z.object({ action: z.literal('check'), sequence }),
  z.object({ action: z.literal('accept'), sequence }),
  z.object({ action: z.literal('finalize'), sequence }),
  z.object({ action: z.literal('revise'), sequence }),
]);

type Action = z.infer<typeof dsrAction>;
type Change = Pick<DsrCorrection, 'field' | 'label' | 'original' | 'previous' | 'value' | 'reason' | 'reverted' | 'override' | 'calculated'>;
type ActiveCorrection = Pick<Change, 'field' | 'label' | 'value' | 'override'>;
type RowChange = Pick<DsrRowChange, 'action' | 'row' | 'quantity' | 'reason' | 'before' | 'after'>;
type Finalization = { form: DsrForm; corrections: DsrCorrection[]; baselineSequence: number; rowChanges?: DsrRowChange[] };

async function authorizeBranch(tx: Prisma.TransactionClient, actor: JwtPayload, branchId: string, finalizedOnly = false) {
  if (finalizedOnly && actor.role === ROLES.SUPER_ADMIN) return;
  if (actor.role === ROLES.SUPERVISOR) {
    const branches = await getAccessibleBranchIds(actor, tx);
    if (branches.includes(branchId)) return;
  }
  throw new ReportError('BRANCH_ACCESS_DENIED', 'You do not have access to this branch’s DSR.', 403);
}

const keyFor = (branchId: string, businessDate: string) => ({ branchId, businessDate: new Date(`${businessDate}T00:00:00.000Z`) });

async function readReport(tx: Prisma.TransactionClient, branchId: string, businessDate: string) {
  return tx.dsrReport.findUnique({ where: { branchId_businessDate: keyFor(branchId, businessDate) },
    include: { events: { orderBy: { sequence: 'asc' } } } });
}

function reduceReport(events: DsrReportEvent[]) {
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last) throw new Error('DSR report has no baseline event');
  let baselineEvent = first;
  let sourceReview: DsrBaseline | null = null;
  const corrections: DsrCorrection[] = [];
  const active = new Map<string, ActiveCorrection>();
  const rowChanges: DsrRowChange[] = [];
  const manual = new Map<string, RowChange>();
  const excluded = new Set<string>();
  const finals = new Map<number, Finalization>();
  const knownRows = new Map<string, DsrRow>();
  const knownFields = new Map<string, DsrField>();
  for (const event of events) {
    if (event.kind === 'baseline' || event.kind === 'source-accepted' || (event.kind === 'revision' && event.payload && typeof event.payload === 'object' && 'baseline' in event.payload)) {
      const baseline = (event.kind === 'revision' ? (event.payload as { baseline: unknown }).baseline : event.payload) as unknown as DsrBaseline;
      baselineEvent = event;
      sourceReview = null;
      for (const row of baseline.rows) knownRows.set(row.id, row);
      for (const [key, field] of Object.entries(baseline.fields)) knownFields.set(key, field);
    }
    switch (event.kind) {
      case 'source-change':
        sourceReview = event.payload as unknown as DsrBaseline;
        break;
      case 'correction':
        for (const change of event.payload as unknown as Change[]) {
          const entry = { ...change, actorId: event.actorId, actorName: event.actorName, createdAt: event.createdAt.toISOString(), version: event.version, sequence: event.sequence };
          corrections.push(entry);
          if (entry.reverted) active.delete(entry.field);
          else active.set(entry.field, entry.override === undefined && dsrOverrideType(entry.field) ? { ...entry, override: true } : entry);
        }
        break;
      case 'row-change': {
        const change = event.payload as unknown as RowChange;
        rowChanges.push({ ...change, actorId: event.actorId, actorName: event.actorName,
          createdAt: event.createdAt.toISOString(), version: event.version, sequence: event.sequence });
        if (change.action === 'manual') manual.set(change.row.id, change);
        if (change.action === 'exclude') excluded.add(change.row.id);
        if (change.action === 'restore') excluded.delete(change.row.id);
        break;
      }
      case 'finalized':
        finals.set(event.version, event.payload as unknown as Finalization);
        break;
    }
  }
  const baseline = (baselineEvent.kind === 'revision' ? (baselineEvent.payload as { baseline: unknown }).baseline : baselineEvent.payload) as unknown as DsrBaseline;
  return { last, baselineEvent, baseline, sourceReview, corrections, active, finals, rowChanges, manual, excluded, knownRows, knownFields };
}

function money(parts: (string | null | undefined)[]) {
  if (!parts.length) return null;
  let total = new Prisma.Decimal(0);
  for (const part of parts) {
    if (part == null) return null;
    total = total.plus(part);
  }
  return total.toFixed(2);
}

function manualFields(change: RowChange): Record<string, DsrField> {
  const { row, quantity } = change;
  return row.section === 'EXPENSES' ? {
    [`${row.id}.amount`]: { label: `${row.name} amount`, value: quantity ?? null, edit: 'money' },
  } : {
    [`${row.id}.usage`]: { label: `${row.name} quantity`, value: quantity ?? null, edit: 'quantity' },
    [`${row.id}.price`]: { label: `${row.name} unit price`, value: null, edit: 'money' },
    [`${row.id}.amount`]: { label: `${row.name} amount`, value: null, edit: 'money' },
  };
}

function draftForm(state: ReturnType<typeof reduceReport>, preparedBy: string): DsrForm {
  const { baseline } = state;
  const fields = { ...baseline.fields };
  const crewIds = new Set(baseline.crewIds);
  const rows = new Map(baseline.rows.map((row) => [row.id, row]));
  for (const [id, change] of state.manual) {
    rows.set(id, change.row);
    Object.assign(fields, manualFields(change));
  }
  for (const key of state.active.keys()) {
    const id = key.slice(0, key.lastIndexOf('.'));
    const prior = state.knownRows.get(id);
    if (prior && !rows.has(id)) rows.set(id, { ...prior, sourcePresent: false, detail: 'Source row changed or removed' });
    if (key.startsWith('crew.')) crewIds.add(id.slice(5));
    const old = state.knownFields.get(key);
    if (!fields[key] && old) fields[key] = { label: old.label, value: null, edit: old.edit };
  }

  const included = [...rows.values()].filter((row) => !state.excluded.has(row.id));
  const excludedRows = [...state.excluded].flatMap((id) => {
    const row = rows.get(id) ?? state.knownRows.get(id) ?? state.rowChanges.filter((change) => change.row.id === id).at(-1)?.row;
    return row ? [row] : [];
  });
  const values = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
  const recordedTotals: DsrForm['values'] = {};
  const calculatedTotals: DsrForm['values'] = {};
  const knownAbsent = new Set(Object.keys(fields).filter((key) => fields[key]?.knownAbsent && !state.active.has(key)));
  for (const [key, entry] of state.active) if (!entry.override && fields[key]) values[key] = entry.value;

  const setTotal = (key: string, calculated: string | null, recorded = baseline.fields[key]?.value ?? null) => {
    calculatedTotals[key] = calculated;
    recordedTotals[key] = recorded;
    const entry = state.active.get(key);
    // Legacy Usage corrections predating the ledger mapping were direct inputs.
    values[key] = entry && (entry.override || key.startsWith('legacy.') && key.endsWith('.usage')) ? entry.value : calculated;
  };
  const fieldsByRow = new Map<string, string[]>();
  for (const key of Object.keys(fields)) {
    const id = key.slice(0, key.lastIndexOf('.'));
    if (rows.has(id)) {
      const group = fieldsByRow.get(id) ?? [];
      group.push(key);
      fieldsByRow.set(id, group);
    }
  }
  for (const row of included) {
    if (row.kind === 'stock') {
      const untouched = (metrics: string[]) => metrics.every((metric) => knownAbsent.has(`${row.id}.${metric}`));
      const blankPullout = untouched(['transferOut', 'otherPullouts']);
      const blankUsage = untouched(['salesUsage', 'supplyUsage']);
      knownAbsent.delete(row.id + '.pullout');
      knownAbsent.delete(row.id + '.usage');
      const overrides = Object.fromEntries([...state.active].filter(([, entry]) => entry.override).map(([key, entry]) => [key, entry.value]));
      deriveStock(values, row.id, knownAbsent, overrides);
      if (fields[row.id + '.ending']?.unreconciled) values[row.id + '.ending'] = null;
      for (const [metric, blank] of [['pullout', blankPullout], ['usage', blankUsage]] as const) {
        const key = `${row.id}.${metric}`;
        if (blank) {
          values[key] = null;
          knownAbsent.add(key);
        }
      }
      for (const metric of ['pullout', 'usage', 'total', 'ending']) {
        const key = `${row.id}.${metric}`;
        setTotal(key, values[key] ?? null);
      }
    }
    if (row.kind === 'sale' || row.kind === 'supply' || (row.kind === 'manual' && row.section !== 'EXPENSES')) {
      const quantity = `${row.id}.usage`;
      const price = `${row.id}.price`;
      const amount = `${row.id}.amount`;
      const calculated = state.active.has(quantity) || state.active.has(price)
        ? values[quantity] != null && values[price] != null ? new Prisma.Decimal(values[quantity]).times(values[price]).toFixed(2) : null
        : values[amount] ?? null;
      setTotal(amount, calculated);
    }
  }
  const tenders = ['cash', 'gcash', 'maya', 'other'] as const;
  const amounts = (source: DsrRow[], input: DsrForm['values']) => money(source.map((row) => input[`${row.id}.amount`]));
  const sourceValues = Object.fromEntries(Object.entries(baseline.fields).map(([key, field]) => [key, field.value]));
  const recordedSales = money(tenders.flatMap((key) => sourceValues[key] == null ? [] : [sourceValues[key]]));
  setTotal('totalSales', money(tenders.filter((key) => baseline.fields[key]?.value != null || state.active.has(key)).map((key) => values[key])), recordedSales);
  const populated = included.filter((row) => row.sourcePresent || fieldsByRow.get(row.id)?.some((key) => values[key] != null));
  const classified = (kind: DsrRow['kind'], reported = true) => (reported ? populated : baseline.rows)
    .filter((row) => (reported || row.sourcePresent !== false) && (row.kind === kind || (kind === 'expense' && row.section === 'EXPENSES')));
  const supplyPayments = classified('supply').filter((row) => row.supplyKind !== 'free');
  const recordedSupply = amounts(classified('supply', false).filter((row) => row.supplyKind === 'paid'), sourceValues);
  setTotal('storeExpenses', amounts(classified('expense'), values));
  setTotal('productGross', amounts(classified('sale'), values), amounts(classified('sale', false), sourceValues));
  setTotal('supplyCollections', amounts(supplyPayments, values), recordedSupply);
  const collectionInputs = [
    ...(tenders.some((key) => fields[key]?.value != null || state.active.has(key)) ? [calculatedTotals.totalSales] : []),
    ...(supplyPayments.length ? [calculatedTotals.supplyCollections] : []),
  ];
  setTotal('totalCollected', money(collectionInputs), money([recordedSales, recordedSupply].filter((value) => value != null)));
  for (const method of tenders) {
    values[`supplies.${method}`] = amounts(supplyPayments.filter((row) => row.tender === method), values);
  }

  const drawerParts = [values['cash.coins'] ?? (knownAbsent.has('cash.coins') ? '0' : null)];
  for (const denomination of DSR_DENOMINATIONS) {
    const key = `cash.${denomination}`;
    const count = values[key];
    const amount = count == null ? null : new Prisma.Decimal(count).times(denomination).toFixed(2);
    values[`cash.amount.${denomination}`] = amount;
    drawerParts.push(amount ?? (knownAbsent.has(key) ? '0' : null));
  }
  setTotal('cashOnHand', money(drawerParts), baseline.fields.drawerCounted?.value ?? null);
  for (const key of ['drawerExpected', 'drawerCounted', 'drawerVariance', 'discounts', 'voids', 'refunds']) {
    setTotal(key, values[key] ?? null);
  }
  const subtotals = policyTotals(populated, { ...values, ...calculatedTotals }, knownAbsent);
  for (const [key, field] of Object.entries(fields)) {
    if (/^(?:stock|sales|expense)Subtotal\./.test(key) || key === 'inventoryCost' || key.startsWith('supplyCost.')) {
      setTotal(key, subtotals[key]?.value ?? null, field.value);
    }
  }
  for (const [key, field] of Object.entries(subtotals)) {
    fields[key] ??= { ...field, value: null };
    setTotal(key, field.value);
  }
  const correctedFields = [...state.active.keys()].filter((key) => Object.hasOwn(values, key));
  return { baseline: { ...baseline, fields, crewIds: [...crewIds] }, values, rows: included, excludedRows, recordedTotals, calculatedTotals,
    correctedFields, preparedBy, version: state.last.version, finalizedAt: null };
}

function freezeForm(form: DsrForm) {
  const includedFields = new Set<string>();
  const corrected = new Set(form.correctedFields);
  const byId = new Map((form.rows ?? []).map((row) => [row.id, row]));
  const excluded = new Set(form.excludedRows?.map((row) => row.id));
  const includedRows = new Set((form.rows ?? []).filter((row) => row.sourcePresent).map((row) => row.id));
  for (const [key, value] of Object.entries(form.values)) {
    const id = key.slice(0, key.lastIndexOf('.'));
    if (excluded.has(id)) continue;
    if (value != null || form.baseline.fields[key]?.sourcePresent || (corrected.has(key) && form.baseline.fields[key]?.value != null)) {
      includedFields.add(key);
      if (byId.has(id)) includedRows.add(id);
    }
  }
  form.rows = form.rows?.filter((row) => includedRows.has(row.id));
  form.snapshot = { fields: [...includedFields] };
}

function blockersFor(form: DsrForm) {
  return form.baseline.businessDate >= manilaDateKey(new Date()) ? ['The Manila business date is still in progress.'] : [];
}

function detail(events: DsrReportEvent[]): DsrDetail {
  const state = reduceReport(events);
  const finalized = state.finals.get(state.last.version);
  const starter = [...events].reverse().find((event) => event.kind === 'revision') ?? events[0];
  const form = finalized?.form ?? draftForm(state, starter?.actorName ?? state.last.actorName);
  return {
    form, sequence: state.last.sequence, blockers: finalized ? [] : blockersFor(form), corrections: state.corrections,
    sourceReview: state.sourceReview, rowChanges: state.rowChanges,
    versions: [...state.finals.values()].reverse().flatMap(({ form }) => form.finalizedAt ? [{ version: form.version, finalizedAt: form.finalizedAt }] : []),
  };
}


function normalizeCorrection(field: string, metadata: DsrField, value: string): string {
  const invalid = () => new ReportError('INVALID_DSR_VALUE', `Enter a valid ${metadata.edit} for ${metadata.label}.`, 422);
  if (metadata.edit === 'text') {
    if (/\p{Cc}/u.test(value)) throw invalid();
    if (field.endsWith('.name')) return value;
    const match = /^(?:(\d{4}-\d{2}-\d{2}) )?(?:[01]\d|2[0-3]):[0-5]\d$/.exec(value);
    if (!match || (match[1] && !z.iso.date().safeParse(match[1]).success)) throw invalid();
    return value;
  }
  const stockUnitCost = /^(stock|legacy)\..+\.price$/.test(field);
  const valid = stockUnitCost ? /^\d{1,10}(\.\d{1,4})?$/ : metadata.edit === 'count' ? /^\d{1,8}$/
    : metadata.edit === 'money' ? /^-?\d{1,10}(\.\d{1,2})?$/ : /^-?\d{1,7}(\.\d{1,3})?$/;
  if (!valid.test(value)) throw invalid();
  return new Prisma.Decimal(value).toFixed(stockUnitCost ? 4 : metadata.edit === 'count' ? 0 : metadata.edit === 'money' ? 2 : 3);
}

function getChanges(action: Extract<Action, { action: 'correct' | 'revert' }>, state: ReturnType<typeof reduceReport>): Change[] {
  const form = draftForm(state, state.last.actorName);
  const reason = action.reason || 'Edited on the DSR form';
  if (action.action === 'revert') {
    const old = state.active.get(action.field);
    if (!old) return [];
    const original = form.baseline.fields[action.field]?.value ?? form.recordedTotals?.[action.field] ?? null;
    const active = new Map(state.active);
    active.delete(action.field);
    const restored = draftForm({ ...state, active }, state.last.actorName).values[action.field] ?? null;
    return [{ field: action.field, label: old.label, previous: old.value, original, value: restored, reason, reverted: true,
      ...(old.override ? { override: true, calculated: form.calculatedTotals?.[action.field] ?? null } : {}) }];
  }
  const changes: Change[] = Object.entries(action.fields).flatMap(([field, input]) => {
    const metadata = Object.hasOwn(form.baseline.fields, field) ? form.baseline.fields[field] : undefined;
    const overrideType = (!field.includes('.') || metadata) ? dsrOverrideType(field) : undefined;
    const edit = overrideType ?? metadata?.edit;
    if (!edit || form.excludedRows?.some((row) => field.startsWith(`${row.id}.`))) {
      throw new ReportError('DSR_FIELD_READ_ONLY', 'This cell is unavailable for editing. Refresh the report and check the row.', 422);
    }
    const label = metadata?.label ?? field.replace(/([a-z])([A-Z])/g, '$1 $2');
    const previous = form.values[field] ?? null;
    if (dsrSameCellValue(input ?? '', previous, edit)) return [];
    const value = input ? normalizeCorrection(field, { label, value: null, edit }, input) : null;
    if (value != null && /^(stock|legacy)\./.test(field) && !/\.(adjustments|reversals|other|ending|amount)$/.test(field) && new Prisma.Decimal(value).lt(0)) {
      throw new ReportError('INVALID_DSR_VALUE', `${label} cannot be negative.`, 422);
    }
    const original = overrideType ? form.recordedTotals?.[field] ?? null : state.baseline.fields[field]?.value ?? null;
    const reverted = value == null && (overrideType != null || metadata?.value == null);
    return [{ field, label, original, previous, value, reason, reverted,
      ...(overrideType ? { override: true } : {}) }];
  });
  if (changes.some((change) => change.override)) {
    const active = new Map(state.active);
    for (const entry of changes) {
      if (entry.reverted) active.delete(entry.field);
      else active.set(entry.field, entry);
    }
    const projected = draftForm({ ...state, active }, state.last.actorName);
    for (const entry of changes) if (entry.override) {
      entry.calculated = projected.calculatedTotals?.[entry.field] ?? null;
      if (entry.reverted) entry.value = projected.values[entry.field] ?? null;
    }
  }
  return changes;
}

async function serializable<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { isolationLevel: 'Serializable', timeout: 20_000 });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || !['P2034', 'P2002'].includes(error.code)) throw error;
      if (attempt >= 3) throw new ReportError('DSR_UPDATE_CONFLICT', 'The report changed while saving. Reload and try again.', 409);
    }
  }
}

export const dsrService = {
  list(branchId: string, actor: JwtPayload, before?: string, on?: string) {
    const today = manilaDateKey(new Date());
    const tomorrow = manilaDateKey(dsrWindow(today).lt);
    return prisma.$transaction(async (tx) => {
      await authorizeBranch(tx, actor, branchId);
      const rows = await listDsrDates(tx, branchId, today, before && before < tomorrow ? before : tomorrow, 31, on);
      const dates = rows.slice(0, 30);
      return { dates, nextBefore: rows.length > 30 ? dates.at(-1)?.businessDate ?? null : null };
    }, { isolationLevel: 'RepeatableRead' });
  },

  sourceStatus(branchId: string, businessDate: string, actor: JwtPayload) {
    return prisma.$transaction(async (tx) => {
      await authorizeBranch(tx, actor, branchId);
      const report = await readReport(tx, branchId, businessDate);
      if (!report) throw new ReportError('DSR_NOT_FOUND', 'Open the report first.', 404);
      const state = reduceReport(report.events);
      const current = await readDsrSource(tx, branchId, businessDate);
      return compareDsrEvidence(state.baseline, current);
    }, { isolationLevel: 'RepeatableRead', timeout: 20_000 });
  },

  published(branchId: string, actor: JwtPayload, filter: { before?: string; on?: string; version?: number }) {
    return prisma.$transaction(async (tx) => {
      await authorizeBranch(tx, actor, branchId, true);
      const dates = await tx.dsrReport.findMany({ where: {
        branchId,
        businessDate: { ...(filter.before ? { lt: keyFor(branchId, filter.before).businessDate } : {}),
          ...(filter.on ? { equals: keyFor(branchId, filter.on).businessDate } : {}) },
        events: { some: { kind: 'finalized', version: filter.version } },
      }, orderBy: { businessDate: 'desc' }, take: 31, select: { businessDate: true,
        events: { where: { kind: 'finalized' }, orderBy: { version: 'desc' }, select: { version: true, createdAt: true } },
      } });
      const page = dates.slice(0, 30).map((date) => ({ businessDate: date.businessDate.toISOString().slice(0, 10),
        versions: date.events.map(({ version, createdAt }) => ({ version, finalizedAt: createdAt.toISOString() })) }));
      return { dates: page, nextBefore: dates.length > 30 ? page.at(-1)?.businessDate ?? null : null };
    }, { isolationLevel: 'RepeatableRead' });
  },

  publishedBranches(actor: JwtPayload) {
    if (actor.role !== ROLES.SUPER_ADMIN) throw new ReportError('BRANCH_ACCESS_DENIED', 'Admin access is required.', 403);
    return prisma.branchRecord.findMany({ where: { dsrReports: { some: { events: { some: { kind: 'finalized' } } } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }], select: { id: true, name: true, code: true } });
  },

  readHistoricalFinalization(branchId: string, businessDate: string, actor: JwtPayload) {
    return prisma.$transaction(async (tx) => {
      await authorizeBranch(tx, actor, branchId);
      const report = await readReport(tx, branchId, businessDate);
      if (!report || report.events.at(-1)?.kind !== 'finalized') return null;
      const finalized = detail(report.events);
      return finalized.form.snapshot ? null : finalized;
    }, { isolationLevel: 'RepeatableRead' });
  },

  async mutate(branchId: string, businessDate: string, actor: JwtPayload, action: Action): Promise<DsrDetail> {
    return serializable(async (tx) => {
      await authorizeBranch(tx, actor, branchId);
      const report = await readReport(tx, branchId, businessDate);
      if (action.action === 'open' && report?.events.at(-1)?.kind === 'finalized') return detail(report.events);
      const person = await tx.person.findUniqueOrThrow({ where: { id: actor.user_id }, select: { firstName: true, lastName: true } });
      const actorName = `${person.firstName} ${person.lastName}`.trim();
      const author = { actorId: actor.user_id, actorName };
      if (action.action === 'open' && !report) {
        if (businessDate > manilaDateKey(new Date())) throw new ReportError('DSR_FUTURE_DATE', 'Select today or an earlier Manila date.', 422);
        const baseline = await readDsrSource(tx, branchId, businessDate);
        const created = await tx.dsrReport.create({ data: { ...keyFor(branchId, businessDate), events: { create: {
          ...author, kind: 'baseline', sequence: 1, version: 1, payload: baseline as unknown as Prisma.InputJsonValue,
        } } }, include: { events: true } });
        return detail(created.events);
      }
      if (!report) throw new ReportError('DSR_NOT_FOUND', 'Open the report before making changes.', 404);
      const state = reduceReport(report.events);
      const { last } = state;
      if (action.action === 'finalize') {
        const replayIndex = report.events.findIndex((event) => event.kind === 'finalized' && event.sequence === action.sequence + 1);
        if (replayIndex >= 0) return detail(report.events.slice(0, replayIndex + 1));
      }
      const conflict = (message = 'The report changed. Reload the draft before continuing.') =>
        new ReportError('DSR_UPDATE_CONFLICT', message, 409);
      if ('sequence' in action && action.sequence !== last.sequence) {
        const origin = report.events.find((event) => event.sequence === action.sequence);
        const sameDraft = origin?.version === last.version && last.kind !== 'finalized';
        const later = report.events.filter((event) => event.sequence > action.sequence);
        if (!sameDraft) throw conflict();
        if (action.action === 'correct' || action.action === 'revert') {
          const requested = action.action === 'correct' ? Object.keys(action.fields) : [action.field];
          if (later.some((event) => event.kind === 'row-change' && requested.some((key) => key.startsWith((event.payload as unknown as RowChange).row.id + '.')))) {
            throw conflict('A row you edited changed. Reload to review your edits.');
          }
          const changed = later.flatMap((event) => event.kind === 'correction' ? (event.payload as unknown as Change[]).map((entry) => entry.field) : []);
          const proposed = getChanges(action, state);
          const overlap = proposed.filter((entry) => changed.includes(entry.field));
          if (overlap.length) throw conflict('Another Supervisor edited ' + overlap.map((entry) => entry.label).join(', ') + '. Reload to review before saving your edits.');
        } else if (action.action === 'exclude' || action.action === 'restore') {
          const rowId = action.rowId;
          if (state.excluded.has(rowId) !== (action.action === 'exclude') && later.some((event) =>
            (event.kind === 'row-change' && (event.payload as unknown as RowChange).row.id === rowId) ||
            (event.kind === 'correction' && (event.payload as unknown as Change[]).some((entry) => entry.field.startsWith(rowId + '.'))))) {
            throw conflict('Another Supervisor changed this row. Reload to review it.');
          }
        } else if (!['open', 'check', 'accept', 'manual'].includes(action.action)) throw conflict();
      }
      let version = last.version;
      const append = async (kind: string, payload: unknown, createdAt?: Date) => {
        const event = await tx.dsrReportEvent.create({ data: { reportId: report.id, sequence: last.sequence + 1, version,
          kind, ...author, createdAt, payload: payload as Prisma.InputJsonValue } });
        return detail([...report.events, event]);
      };
      if (action.action === 'revise') {
        if (last.kind !== 'finalized') throw new ReportError('DSR_ALREADY_DRAFT', 'This report already has an editable draft.', 409);
        version++;
        const baseline = await readDsrSource(tx, branchId, businessDate);
        return append('revision', { fromVersion: last.version, baseline });
      }
      if (last.kind === 'finalized') throw new ReportError('DSR_FINALIZED', 'Start a new version to make changes.', 409);
      if (action.action === 'correct' || action.action === 'revert') {
        const changes = getChanges(action, state);
        return changes.length ? append('correction', changes) : detail(report.events);
      }
      if (action.action === 'manual') {
        const edit = action.section === 'EXPENSES' ? 'money' : 'quantity';
        if (action.section === 'EXPENSES' && action.unit.toUpperCase() !== 'PHP') throw new ReportError('INVALID_DSR_UNIT', 'Enter PHP as the unit for a manual expense.', 422);
        const quantity = action.quantity ? normalizeCorrection('manual', { label: action.name, value: null, edit }, action.quantity) : undefined;
        const change: RowChange = { action: 'manual', before: 'absent', after: 'included', reason: action.reason || 'Added on the DSR form',
          ...(quantity === undefined ? {} : { quantity }),
          row: { id: `manual.${randomUUID()}`, section: action.section, name: action.name, unit: action.unit, kind: 'manual', detail: 'Report-only' } };
        return append('row-change', change);
      }
      if (action.action === 'exclude' || action.action === 'restore') {
        const row = state.baseline.rows.find((item) => item.id === action.rowId) ?? state.manual.get(action.rowId)?.row
          ?? (action.action === 'restore' && state.excluded.has(action.rowId)
            ? state.rowChanges.filter((change) => change.row.id === action.rowId).at(-1)?.row : undefined);
        if (!row) throw new ReportError('DSR_ROW_MISSING', 'The report row is no longer available.', 409);
        if (state.excluded.has(row.id) === (action.action === 'exclude')) return detail(report.events);
        const change: RowChange = { action: action.action, reason: action.reason || 'Changed on the DSR form', row,
          before: action.action === 'exclude' ? 'included' : 'excluded', after: action.action === 'exclude' ? 'excluded' : 'included' };
        return append('row-change', change);
      }
      const current = await readDsrSource(tx, branchId, businessDate);
      if (current.fingerprint !== state.baseline.fingerprint || state.sourceReview) {
        const refreshed = await append('source-accepted', current);
        return action.action === 'finalize' ? { ...refreshed, notice: 'Source activity changed. Review the refreshed form and finalize again.' } : refreshed;
      }
      if (action.action !== 'finalize') return detail(report.events);
      const form = draftForm(state, actorName);
      const blockers = blockersFor(form);
      if (blockers[0]) throw new ReportError('DSR_INCOMPLETE', blockers[0], 409);
      freezeForm(form);
      const finalizedAt = new Date();
      form.finalizedAt = finalizedAt.toISOString();
      return append('finalized', { form, corrections: state.corrections, baselineSequence: state.baselineEvent.sequence, rowChanges: state.rowChanges }, finalizedAt);
    });
  },

  version(branchId: string, businessDate: string, version: number, actor: JwtPayload): Promise<DsrForm> {
    return prisma.$transaction(async (tx) => {
      await authorizeBranch(tx, actor, branchId, true);
      const event = await tx.dsrReportEvent.findFirst({ where: { version, kind: 'finalized', report: keyFor(branchId, businessDate) }, select: { payload: true } });
      if (!event) throw new ReportError('DSR_VERSION_NOT_FOUND', 'This finalized version does not exist.', 404);
      return (event.payload as unknown as Finalization).form;
    }, { isolationLevel: 'RepeatableRead' });
  },
};
