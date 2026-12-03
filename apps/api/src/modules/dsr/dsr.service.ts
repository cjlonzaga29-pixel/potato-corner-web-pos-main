import { Prisma, type DsrReportEvent } from '@prisma/client';
import { z } from 'zod';
import {
  DSR_DENOMINATIONS, DSR_SECTIONS, ROLES, compareDsrEvidence, type DsrBaseline, type DsrCorrection, type DsrDetail,
  type DsrField, type DsrForm, type DsrRowChange, type JwtPayload,
} from '@potato-corner/shared';
import { prisma } from '../../lib/prisma.js';
import { getAccessibleBranchIds } from '../../lib/branch-access.js';
import { manilaDateKey } from '../../lib/manila-time.js';
import { ReportError } from '../reports/reports.types.js';
import { dsrWindow, listDsrDates, readDsrSource } from './dsr-source.js';
import { deriveStock } from './dsr-stock.js';
import { policyTotals } from './dsr-totals.js';
import { randomUUID } from 'node:crypto';

const reason = z.string().trim().min(1, 'A correction reason is required.').max(500);
const sequence = z.number().int().positive();
const label = (length: number) => z.string().trim().min(1).max(length).refine((value) => !/\p{Cc}/u.test(value));
export const dsrAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('open') }),
  z.object({ action: z.literal('correct'), sequence, reason, fields: z.record(z.string().max(200), z.string().trim().min(1).max(120)).refine((fields) => Object.keys(fields).length > 0 && Object.keys(fields).length <= 20) }),
  z.object({ action: z.literal('revert'), sequence, reason, field: z.string().max(200) }),
  z.object({ action: z.literal('exclude'), sequence, reason, rowId: z.string().min(1).max(200) }),
  z.object({ action: z.literal('restore'), sequence, reason, rowId: z.string().min(1).max(200) }),
  z.object({ action: z.literal('manual'), sequence, reason, section: z.enum(DSR_SECTIONS),
    name: label(100), unit: label(20), quantity: z.string().regex(/^\d{1,7}(\.\d{1,3})?$/) }),
  z.object({ action: z.literal('check'), sequence }),
  z.object({ action: z.literal('accept'), sequence }),
  z.object({ action: z.literal('finalize'), sequence }),
  z.object({ action: z.literal('revise'), sequence }),
]);

type Action = z.infer<typeof dsrAction>;
type Change = Pick<DsrCorrection, 'field' | 'label' | 'original' | 'previous' | 'value' | 'reason' | 'reverted'>;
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
  const active = new Map<string, DsrCorrection>();
  const rowChanges: DsrRowChange[] = [];
  const manual = new Map<string, RowChange>();
  const excluded = new Set<string>();
  const finals = new Map<number, Finalization>();
  for (const event of events) {
    switch (event.kind) {
      case 'source-change':
        sourceReview = event.payload as unknown as DsrBaseline;
        break;
      case 'source-accepted':
        baselineEvent = event;
        sourceReview = null;
        break;
      case 'correction':
        for (const change of event.payload as unknown as Change[]) {
          const entry = { ...change, actorId: event.actorId, actorName: event.actorName, createdAt: event.createdAt.toISOString(), version: event.version, sequence: event.sequence };
          corrections.push(entry);
          if (entry.reverted) active.delete(entry.field);
          else active.set(entry.field, entry);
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
  return { last, baselineEvent, baseline: baselineEvent.payload as unknown as DsrBaseline, sourceReview, corrections, active, finals, rowChanges, manual, excluded };
}

function draftForm(state: ReturnType<typeof reduceReport>, preparedBy: string): DsrForm {
  const values = Object.fromEntries(Object.entries(state.baseline.fields).map(([key, field]) => [key, state.active.get(key)?.value ?? field.value]));
  const rows = [...state.baseline.rows, ...[...state.manual.values()].map((change) => change.row)];
  const included = rows.filter((row) => !state.excluded.has(row.id));
  const excludedRows = rows.filter((row) => state.excluded.has(row.id));
  for (const id of state.excluded) {
    if (excludedRows.some((row) => row.id === id)) continue;
    const remembered = state.rowChanges.filter((change) => change.row.id === id).at(-1)?.row;
    if (remembered) excludedRows.push({ ...remembered, detail: 'Source removed' });
  }
  for (const [id, change] of state.manual) values[`${id}.usage`] = change.quantity ?? null;
  const money = (parts: (string | null | undefined)[]) => parts.reduce<Prisma.Decimal>((total, part) => total.plus(part ?? 0), new Prisma.Decimal(0)).toFixed(2);
  const tenders = ['cash', 'gcash', 'maya', 'other'] as const;
  values.totalSales = money(tenders.map((method) => values[method]));
  const recordedTotals: Record<string, string | null> = {
    totalSales: money(tenders.map((method) => state.baseline.fields[method]?.value)),
    storeExpenses: state.baseline.fields.storeExpenses?.value ?? null,
  };
  if (state.baseline.evidence) {
    const rowAmounts = (kind: 'expense' | 'sale' | 'supply', recorded: boolean) =>
      money((recorded ? state.baseline.rows : included).filter((row) => row.kind === kind)
        .map((row) => recorded ? state.baseline.fields[`${row.id}.amount`]?.value : values[`${row.id}.amount`]));
    values.storeExpenses = rowAmounts('expense', false);
    values.productGross = rowAmounts('sale', false);
    values.supplyCollections = rowAmounts('supply', false);
    values.totalCollected = money([values.totalSales, values.supplyCollections]);
    recordedTotals.productGross = rowAmounts('sale', true);
    recordedTotals.supplyCollections = money(tenders.map((method) => state.baseline.fields[`supplies.${method}`]?.value));
    recordedTotals.totalCollected = money([recordedTotals.totalSales, recordedTotals.supplyCollections]);
    for (const method of tenders) {
      values[`supplies.${method}`] = money(included.filter((row) => row.kind === 'supply' && row.tender === method)
        .map((row) => values[`${row.id}.amount`]));
    }
  }
  let cash: Prisma.Decimal | null = values['cash.coins'] == null ? null : new Prisma.Decimal(values['cash.coins']);
  for (const denomination of DSR_DENOMINATIONS) {
    const count = values[`cash.${denomination}`];
    const amount = count == null ? null : new Prisma.Decimal(count).times(denomination);
    values[`cash.amount.${denomination}`] = amount?.toFixed(2) ?? null;
    cash = cash === null || amount === null ? null : cash.plus(amount);
  }
  values.cashOnHand = cash?.toFixed(2) ?? null;
  const recordedDrawer = [state.baseline.fields['cash.coins']?.value, ...DSR_DENOMINATIONS.map((denomination) => {
    const count = state.baseline.fields[`cash.${denomination}`]?.value;
    return count == null ? null : new Prisma.Decimal(count).times(denomination).toFixed(2);
  })];
  recordedTotals.cashOnHand = recordedDrawer.some((value) => value == null) ? null : money(recordedDrawer);
  if (state.baseline.calculationPolicyVersion) {
    for (const row of included) if (row.kind === 'stock') deriveStock(values, row.id);
    const summaries = policyTotals(included, values);
    for (const [key, field] of Object.entries(state.baseline.fields)) {
      if (key in summaries || /^(?:stock|sales|expense)Subtotal\./.test(key)) {
        recordedTotals[key] = field.value;
        values[key] = summaries[key]?.value ?? (key in summaries ? null : key.startsWith('stockSubtotal.') ? '0.000' : '0.00');
      }
    }
  }
  return { baseline: state.baseline, values, rows: included, excludedRows, recordedTotals,
    correctedFields: [...state.active.keys()].filter((field) => Object.hasOwn(values, field)), preparedBy, version: state.last.version, finalizedAt: null };
}

function blockersFor(state: ReturnType<typeof reduceReport>, form: DsrForm) {
  const blockers = [...state.baseline.blockers];
  if (state.sourceReview) blockers.push('Review and accept the detected source changes before finalizing.');
  const missing = Object.entries(state.baseline.fields).filter(([, entry]) => entry.required && entry.value == null);
  const nonCash = missing.filter(([field]) => !field.startsWith('cash.'));
  if (missing.length > nonCash.length && !blockers.some((message) => message.includes('drawer count'))) blockers.push('A recorded closing count is required.');
  for (const [, entry] of nonCash) blockers.push(`Source evidence is required for ${entry.label}.`);
  for (const [field, correction] of state.active) {
    if (!state.baseline.fields[field]?.edit) blockers.push(`Revert the correction for ${correction.label}, which is absent or now calculated from the accepted source.`);
  }
  if (state.baseline.calculationPolicyVersion) {
    for (const row of form.rows ?? []) {
      const ending = form.values[`${row.id}.ending`];
      if (row.kind === 'stock' && ending != null && new Prisma.Decimal(ending).lt(0)) blockers.push(`The reported ending balance for ${row.name} cannot be negative.`);
    }
  }
  return blockers;
}

function detail(events: DsrReportEvent[]): DsrDetail {
  const state = reduceReport(events);
  const finalized = state.finals.get(state.last.version);
  const starter = [...events].reverse().find((event) => event.kind === 'revision') ?? events[0];
  const form = finalized?.form ?? draftForm(state, starter?.actorName ?? state.last.actorName);
  return {
    form, sequence: state.last.sequence, blockers: finalized ? [] : blockersFor(state, form), corrections: state.corrections,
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
  const valid = metadata.edit === 'count' ? /^\d{1,8}$/ : metadata.edit === 'money' ? /^\d{1,10}(\.\d{1,2})?$/ : /^-?\d{1,7}(\.\d{1,3})?$/;
  if (!valid.test(value)) throw invalid();
  return new Prisma.Decimal(value).toFixed(metadata.edit === 'count' ? 0 : metadata.edit === 'money' ? 2 : 3);
}

function getChanges(action: Extract<Action, { action: 'correct' | 'revert' }>, state: ReturnType<typeof reduceReport>): Change[] {
  if (action.action === 'revert') {
    const old = state.active.get(action.field);
    if (!old) throw new ReportError('DSR_CORRECTION_MISSING', 'There is no active correction for this field.', 409);
    const original = state.baseline.fields[action.field]?.value ?? null;
    return [{ field: action.field, label: old.label, previous: old.value, original, value: original, reason: action.reason, reverted: true }];
  }
  return Object.entries(action.fields).map(([field, input]) => {
    const metadata = Object.hasOwn(state.baseline.fields, field) ? state.baseline.fields[field] : undefined;
    if (!metadata?.edit) throw new ReportError('DSR_FIELD_READ_ONLY', 'Only report input fields can be corrected.', 422);
    const value = normalizeCorrection(field, metadata, input);
    if (state.baseline.calculationPolicyVersion && field.startsWith('stock.') && !/\.(adjustments|other)$/.test(field) && new Prisma.Decimal(value).lt(0)) {
      throw new ReportError('INVALID_DSR_VALUE', `${metadata.label} cannot be negative.`, 422);
    }
    return { field, label: metadata.label, original: metadata.value, previous: state.active.get(field)?.value ?? metadata.value,
      value, reason: action.reason, reverted: false };
  }).filter((change) => change.value !== change.previous);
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

  async mutate(branchId: string, businessDate: string, actor: JwtPayload, action: Action): Promise<DsrDetail> {
    return serializable(async (tx) => {
      await authorizeBranch(tx, actor, branchId);
      const report = await readReport(tx, branchId, businessDate);
      if (action.action === 'open' && report) return detail(report.events);
      const person = await tx.person.findUniqueOrThrow({ where: { id: actor.user_id }, select: { firstName: true, lastName: true } });
      const actorName = `${person.firstName} ${person.lastName}`.trim();
      const author = { actorId: actor.user_id, actorName };
      if (action.action === 'open') {
        const baseline = await readDsrSource(tx, branchId, businessDate);
        if (!baseline.hasActivity) throw new ReportError('DSR_NO_ACTIVITY', 'There is no supported source activity on this Manila date.', 409);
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
      if (action.sequence !== last.sequence) throw new ReportError('DSR_UPDATE_CONFLICT', 'Another change was saved. Reload and review the new report.', 409);
      let version = last.version;
      const append = async (kind: string, payload: unknown, createdAt?: Date) => {
        const event = await tx.dsrReportEvent.create({ data: { reportId: report.id, sequence: last.sequence + 1, version,
          kind, ...author, createdAt, payload: payload as Prisma.InputJsonValue } });
        return detail([...report.events, event]);
      };
      if (action.action === 'revise') {
        if (last.kind !== 'finalized') throw new ReportError('DSR_ALREADY_DRAFT', 'This report already has an editable draft.', 409);
        version++;
        return append('revision', { fromVersion: last.version });
      }
      if (last.kind === 'finalized') throw new ReportError('DSR_FINALIZED', 'Start a new version to make changes.', 409);
      if (action.action === 'correct' || action.action === 'revert') {
        const changes = getChanges(action, state);
        return changes.length ? append('correction', changes) : detail(report.events);
      }
      if (action.action === 'manual') {
        const change: RowChange = { action: 'manual', before: 'absent', after: 'included', reason: action.reason, quantity: action.quantity,
          row: { id: `manual.${randomUUID()}`, section: action.section, name: action.name, unit: action.unit, kind: 'manual', detail: 'Report-only' } };
        return append('row-change', change);
      }
      if (action.action === 'exclude' || action.action === 'restore') {
        const row = state.baseline.rows.find((item) => item.id === action.rowId) ?? state.manual.get(action.rowId)?.row
          ?? (action.action === 'restore' && state.excluded.has(action.rowId)
            ? state.rowChanges.filter((change) => change.row.id === action.rowId).at(-1)?.row : undefined);
        if (!row) throw new ReportError('DSR_ROW_MISSING', 'The report row is no longer available.', 409);
        if (state.excluded.has(row.id) === (action.action === 'exclude')) return detail(report.events);
        const change: RowChange = { action: action.action, reason: action.reason, row,
          before: action.action === 'exclude' ? 'included' : 'excluded', after: action.action === 'exclude' ? 'excluded' : 'included' };
        return append('row-change', change);
      }
      const current = await readDsrSource(tx, branchId, businessDate);
      if (action.action === 'accept' && state.sourceReview?.fingerprint === current.fingerprint) {
        return append('source-accepted', state.sourceReview);
      }
      if (current.fingerprint !== (state.sourceReview ?? state.baseline).fingerprint) return append('source-change', current);
      if (action.action !== 'finalize' || state.sourceReview) return detail(report.events);
      const form = draftForm(state, actorName);
      const blockers = blockersFor(state, form);
      if (!current.hasActivity) blockers.unshift('This Manila date has no supported source activity.');
      if (blockers[0]) throw new ReportError('DSR_INCOMPLETE', blockers[0], 409);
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
