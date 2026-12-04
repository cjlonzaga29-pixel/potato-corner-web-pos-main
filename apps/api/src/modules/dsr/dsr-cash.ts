import { Prisma } from '@prisma/client';
import { DSR_DENOMINATIONS, PESO_DENOMINATIONS, type DsrField } from '@potato-corner/shared';

const Decimal = Prisma.Decimal;
type Amount = { totalAmount: Prisma.Decimal; paymentMethod: string };
type Count = { count: number; denomination: Prisma.Decimal; totalValue: Prisma.Decimal; countType: string };
type Shift = { status: string; startedAt: Date; closedAt: Date | null; openingCashAmount: Prisma.Decimal; closingCashAmount: Prisma.Decimal | null; denominations: Count[] };
type Expense = { amount: Prisma.Decimal; funding: string | null; drawerCashEvent: { id: string } | null };
type CashEvent = { direction: string; amount: Prisma.Decimal; occurredAt: Date; expense: { branchId: string; funding: string | null; amount: Prisma.Decimal } | null; branchId: string };
const sum = <T>(rows: T[], value: (row: T) => Prisma.Decimal) => rows.reduce((total, row) => total.plus(value(row)), new Decimal(0));

function verifiedCount(shift: Shift | undefined, type: 'opening' | 'closing') {
  if (!shift) return null;
  const expected = type === 'opening' ? shift.openingCashAmount : shift.closingCashAmount;
  const rows = shift.denominations.filter((count) => count.countType === type);
  if (!expected || !rows.length || !sum(rows, (row) => row.totalValue).eq(expected)) return null;
  const valid = new Set(rows.map((row) => row.denomination.toString())).size === rows.length && rows.every((row) =>
    PESO_DENOMINATIONS.some((denomination) => row.denomination.eq(denomination)) && row.count >= 0 && row.denomination.times(row.count).eq(row.totalValue));
  return valid ? { rows, total: expected } : null;
}

export function compileDrawer(input: {
  range: { gte: Date; lt: Date }; shifts: Shift[]; sales: Amount[]; refunds: Amount[]; voids: Amount[];
  supplyCash: Prisma.Decimal | null; expenses: Expense[]; events: CashEvent[]; cashTimes: Date[];
}) {
  const { range, shifts, expenses, events } = input;
  const fields: Record<string, DsrField> = {};
  const blockers: string[] = [];
  const notes: string[] = [];
  const chronological = [...shifts].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  const first = chronological[0];
  const last = chronological.at(-1);
  const opening = first && first.startedAt >= range.gte ? verifiedCount(first, 'opening') : null;
  const endingShift = last?.closedAt && last.closedAt >= range.gte && last.closedAt < range.lt ? last : undefined;
  const closing = verifiedCount(endingShift, 'closing');
  const cashSales = input.sales.filter((row) => row.paymentMethod === 'cash');
  const cashRefunds = input.refunds.filter((row) => row.paymentMethod === 'cash');
  const cashVoids = input.voids.filter((row) => row.paymentMethod === 'cash');
  const cashIns = events.filter((row) => row.direction === 'cash_in');
  const cashOuts = events.filter((row) => row.direction === 'cash_out' && !row.expense);
  const drawerExpenses = expenses.filter((row) => row.funding === 'drawer' && !row.drawerCashEvent);
  const linkedExpenses = events.filter((row) => row.direction === 'cash_out' && row.expense);
  const sales = sum(cashSales, (row) => row.totalAmount);
  const refunds = sum(cashRefunds, (row) => row.totalAmount);
  const voids = sum(cashVoids, (row) => row.totalAmount);
  const cashIn = sum(cashIns, (row) => row.amount);
  const cashOut = sum(cashOuts, (row) => row.amount);
  const linkedCashOut = sum(linkedExpenses, (row) => row.amount);
  const expenseCash = sum(drawerExpenses, (row) => row.amount).plus(linkedCashOut);
  const unknown = expenses.some((row) => !row.funding && !row.drawerCashEvent);
  const invalidLink = events.some((row) => row.expense && (row.expense.branchId !== row.branchId ||
    (row.expense.funding != null && row.expense.funding !== 'drawer') || !row.expense.amount.eq(row.amount)));
  const collections = sales.plus(input.supplyCash ?? 0);
  const cashActivity = [collections, refunds, voids, cashIn, cashOut, expenseCash].some((amount) => !amount.isZero());
  const unresolved = chronological.some((shift) => !['closed', 'flagged'].includes(shift.status));
  const beforeOpening = first && input.cashTimes.some((time) => time < first.startedAt);
  const closingTime = last?.closedAt;
  const afterClosing = closingTime && input.cashTimes.some((time) => time > closingTime);
  const floatContinuous = chronological.slice(1).every((shift, index) => {
    const prior = chronological[index];
    const counted = verifiedCount(prior, 'closing');
    const next = verifiedCount(shift, 'opening');
    const boundary = prior?.closedAt;
    if (!boundary || boundary > shift.startedAt || !counted || !next) return false;
    const between = events.filter((row) => row.occurredAt >= boundary && row.occurredAt < shift.startedAt);
    const net = sum(between, (row) => row.direction === 'cash_out' ? row.amount.negated() : row.amount);
    return counted.total.plus(net).eq(next.total);
  });
  const expected = opening && !beforeOpening && !unknown && !invalidLink && !unresolved && floatContinuous
    ? opening.total.plus(collections).plus(cashIn).minus(refunds).minus(voids).minus(expenseCash).minus(cashOut) : null;
  const money = (key: string, label: string, value: Prisma.Decimal | null) => { fields[key] = { label, value: value?.toFixed(2) ?? null }; };
  money('drawerOpening', 'Opening Cash', opening?.total ?? null);
  money('drawerCollections', 'Recorded Cash Collections', cashSales.length || input.supplyCash != null ? collections : null);
  money('drawerCashIn', 'Recorded Cash In', cashIns.length ? cashIn : null);
  money('drawerRefunds', 'Recorded Cash Refunds', cashRefunds.length ? refunds : null);
  money('drawerVoids', 'Cash Sale Voids', cashVoids.length ? voids : null);
  money('drawerExpenses', 'Expenses Paid From Drawer', !unknown && (drawerExpenses.length || linkedExpenses.length) ? expenseCash : null);
  money('drawerCashOut', 'Recorded Cash Out', cashOuts.length ? cashOut : null);
  money('drawerExpected', 'Expected Cash on Hand', expected);
  money('drawerCounted', 'Counted Cash', closing?.total ?? null);
  money('drawerVariance', 'Drawer Variance', closing && expected && !afterClosing ? closing.total.minus(expected) : null);
  if (!expected && (cashActivity || shifts.length || expenses.length)) {
    if (!opening) notes.push('Cash reconciliation incomplete. No verified opening count at the Manila day boundary or first shift.');
    if (unknown) notes.push('Cash reconciliation incomplete. At least one expense has unknown funding.');
    if (unresolved || !floatContinuous) notes.push('Cash reconciliation incomplete. Shift closure or float handoff evidence is incomplete.');
  }
  if (beforeOpening) notes.push('Cash reconciliation incomplete. Cash activity occurred before the first verified opening count.');
  if (afterClosing) notes.push('Cash activity occurred after the displayed count. Variance is unavailable.');
  if (!closing && cashActivity) notes.push('Counted Cash is unavailable because no verified closing denomination count was recorded.');
  if (cashActivity && unresolved) blockers.push('Resolve the open or unsettled shifts that affect this day’s drawer activity.');
  if (cashActivity && endingShift?.closingCashAmount != null && !closing) blockers.push('The recorded closing drawer count conflicts with its denominations.');
  if (invalidLink) blockers.push('A recorded cash-out conflicts with the branch, funding or amount of its linked expense.');
  for (const denomination of DSR_DENOMINATIONS) {
    const count = closing?.rows.find((entry) => entry.denomination.eq(denomination))?.count;
    fields[`cash.${denomination}`] = { label: `${denomination} peso count`, value: count == null ? null : String(count),
      edit: 'count', ...(closing && count == null ? { knownAbsent: true as const } : {}) };
  }
  const centavos = closing?.rows.filter((count) => count.denomination.lt(1)) ?? [];
  fields['cash.coins'] = { label: 'Centavo subtotal (PHP)', value: centavos.length ? sum(centavos, (count) => count.totalValue).toFixed(2) : null,
    edit: 'money', ...(closing && !centavos.length ? { knownAbsent: true as const } : {}) };
  return { fields, blockers, notes };
}
