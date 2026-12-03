import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  DSR_DENOMINATIONS, DSR_SUMMARY, DSR_TEMPLATE_VERSION, PESO_DENOMINATIONS,
  type DsrBaseline, type DsrDate, type DsrField, type DsrRow, type DsrSection,
} from '@potato-corner/shared';
import { manilaDateKey, resolveDateRangeBoundary } from '../../lib/manila-time.js';

const CLOSED = ['closed', 'flagged'] as const;
const DAY_MS = 86_400_000;
const Decimal = Prisma.Decimal;

const productSections = new Map<string, DsrSection>([
  ['flavored fries', 'FLAVORED FRIES'], ['crunchy chicken pops', 'CRUNCHY CHICKEN POPS'],
  ['loopys', 'LOOPYS'], ['mix & max', 'MIX & MAX'], ['drinks', 'BEVERAGES'],
]);
const inventorySections = new Map<string, DsrSection>([
  ['RAW_MATERIAL', 'RAW MATERIALS'], ['FLAVORING', 'FLAVORINGS'], ['BEVERAGE', 'BEVERAGES'],
  ...(['PACKAGING', 'CONSUMABLE', 'CLEANING_SUPPLY', 'EQUIPMENT', 'OTHER'] as const)
    .map((code) => [code, 'OTHERS SUPPLIES'] as const),
]);

export function dsrWindow(businessDate: string) {
  const start = resolveDateRangeBoundary(businessDate, 'start');
  return { gte: start, lt: new Date(start.getTime() + DAY_MS) };
}

// Date casting below is explicit because Prisma stores these instants in UTC
// timestamp columns without a PostgreSQL timezone annotation.
export async function listDsrDates(
  tx: Prisma.TransactionClient, branchId: string, before: string, limit: number,
): Promise<DsrDate[]> {
  const rows = await tx.$queryRaw<{
    businessDate: string; version: number | null; closed: boolean; kind: string | null;
  }[]>`
    WITH closing_dates AS (
      SELECT DISTINCT ((closed_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::date AS day
      FROM shifts
      WHERE branch_id = ${branchId} AND status IN ('closed', 'flagged')
        AND closed_at < ((${before}::date::timestamp AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'UTC')
    ), closed_dates AS (
      SELECT day FROM closing_dates
      WHERE NOT EXISTS (
        SELECT 1 FROM shifts s
        WHERE s.branch_id = ${branchId}
          AND s.started_at < (((day + 1)::timestamp AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'UTC')
          AND (COALESCE(s.closed_at, s.terminated_at) IS NULL
               OR COALESCE(s.closed_at, s.terminated_at) > ((day::timestamp AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'UTC'))
          AND (s.status NOT IN ('closed', 'flagged') OR s.closed_at IS NULL)
      )
    ), dates AS (
      SELECT day FROM closed_dates
      UNION
      SELECT business_date FROM dsr_reports WHERE branch_id = ${branchId} AND business_date < ${before}::date
    )
    SELECT to_char(dates.day, 'YYYY-MM-DD') AS "businessDate", event.version, event.kind,
           closed_dates.day IS NOT NULL AS closed
    FROM dates
    LEFT JOIN closed_dates USING (day)
    LEFT JOIN dsr_reports r ON r.branch_id = ${branchId} AND r.business_date = dates.day
    LEFT JOIN LATERAL (
      SELECT version, kind FROM dsr_report_events WHERE report_id = r.id ORDER BY sequence DESC LIMIT 1
    ) event ON true
    ORDER BY dates.day DESC LIMIT ${limit}
  `;
  return rows.map(({ kind, ...row }) => ({
    ...row, status: kind === 'finalized' ? 'Finalized' : kind ? 'Draft' : 'Not started',
  }));
}

const inventoryItem = {
  select: { id: true, name: true, deletedAt: true, baseUnit: { select: { id: true, code: true } }, category: { select: { code: true } } },
} as const;

function digest(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

const sum = <T>(rows: T[], value: (row: T) => Prisma.Decimal) => rows.reduce((total, row) => total.plus(value(row)), new Decimal(0));
const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function attendanceTime(date: Date | null, businessDate: string): string | null {
  if (!date) return null;
  const day = manilaDateKey(date);
  return `${day === businessDate ? '' : `${day} `}${localTime.format(date)}`;
}

export async function readDsrSource(tx: Prisma.TransactionClient, branchId: string, businessDate: string): Promise<DsrBaseline> {
  const range = dsrWindow(businessDate);
  const [branch, shifts, attendance, sales, refunds, expenses, stocks, movements, legacyMovements] = await Promise.all([
    tx.branchRecord.findUniqueOrThrow({ where: { id: branchId }, select: { id: true, code: true, name: true } }),
    tx.shift.findMany({
      where: { branchId, startedAt: { lt: range.lt }, OR: [
        { closedAt: { gt: range.gte } },
        { closedAt: null, OR: [{ terminatedAt: null }, { terminatedAt: { gt: range.gte } }] },
        { closedAt: range.gte, status: { in: [...CLOSED] } },
      ] },
      orderBy: [{ closedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, status: true, startedAt: true, closedAt: true, terminatedAt: true, closingCashAmount: true,
        denominations: { where: { countType: 'closing' }, orderBy: { id: 'asc' }, select: { id: true, count: true, denomination: true, totalValue: true } } },
    }),
    tx.attendanceRecord.findMany({
      where: { branchId, deletedAt: null, clockInServerTime: { lt: range.lt }, OR: [
        { clockOutServerTime: { gt: range.gte } },
        { clockOutServerTime: null, OR: [{ administrativelyTerminatedAt: null }, { administrativelyTerminatedAt: { gt: range.gte } }] },
      ] },
      orderBy: [{ clockInServerTime: 'asc' }, { id: 'asc' }],
      select: { id: true, clockInServerTime: true, clockOutServerTime: true, administrativelyTerminatedAt: true,
        employee: { select: { firstName: true, lastName: true } } },
    }),
    tx.transaction.findMany({
      where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, status: true, paymentMethod: true, totalAmount: true, discountAmount: true, subtotal: true,
        createdAt: true, refundedAt: true, voidedAt: true, inventoryDeductionStatus: true,
        items: { orderBy: { id: 'asc' }, select: { id: true, productVariantId: true, productNameSnapshot: true,
          variantNameSnapshot: true, unitPriceSnapshot: true, quantity: true, lineTotal: true } } },
    }),
    tx.transaction.findMany({
      where: { branchId, status: 'refunded', refundedAt: range }, orderBy: { id: 'asc' },
      select: { id: true, refundedAt: true, totalAmount: true, paymentMethod: true },
    }),
    tx.expense.findMany({ where: { branchId, incurredAt: range, deletedAt: null }, orderBy: { id: 'asc' },
      select: { id: true, amount: true, incurredAt: true, category: true, expenseTypeName: true, updatedAt: true } }),
    tx.inventoryStock.findMany({ where: { branchId, createdAt: { lt: range.lt } }, orderBy: { id: 'asc' },
      select: { id: true, inventoryItem: inventoryItem, createdAt: true } }),
    tx.inventoryStockMovement.findMany({ where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, inventoryItemId: true, inventoryItem, unitId: true, quantityChange: true, movementType: true,
        referenceType: true, referenceId: true, quantityBefore: true, quantityAfter: true, createdAt: true } }),
    tx.inventoryMovement.findMany({ where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true } }),
  ]);

  const closingShifts = shifts.filter((s) => s.closedAt && s.closedAt >= range.gte && s.closedAt < range.lt && (s.status === 'closed' || s.status === 'flagged'));
  const blockers: string[] = [];
  if (!closingShifts.length || shifts.some((shift) => !shift.closedAt || (shift.status !== 'closed' && shift.status !== 'flagged'))) {
    blockers.push('The date no longer meets the closed-shift criteria.');
  }
  if (businessDate >= manilaDateKey(new Date())) blockers.push('The Manila business date is still in progress.');

  const fields: Record<string, DsrField> = {};
  const rows: DsrRow[] = [];
  const notes = [
    'PHP. Total Sales shows posted collections after discounts. Product Amount shows gross sale lines.',
    'GCash, Food Panda and Grab are collection lines. Store Expenses shows recorded expenses once.',
    'Stock Usage shows recorded gross sale deductions and identified extra supply issues where applicable.',
    'Cropped item labels without a verified catalog match remain unresolved.',
  ];
  if (legacyMovements.length) {
    notes.push('Legacy inventory activity exists. Only canonical ledger activity is displayed, so coverage may be incomplete.');
    if (!movements.length) blockers.push('Legacy inventory activity has no canonical movement evidence for this date.');
  }
  notes.push('Unavailable stock fields lack verified historical counts or a paper valuation rule. Unavailable settlement and expense lines lack a verified mapping.');

  for (const record of attendance) {
    const name = `${record.employee.firstName} ${record.employee.lastName}`.trim();
    fields[`crew.${record.id}.name`] = { label: `Crew · ${name}`, value: name, edit: 'text', required: true };
    fields[`crew.${record.id}.in`] = { label: `Time In · ${name}`, value: attendanceTime(record.clockInServerTime, businessDate), edit: 'text', required: true };
    fields[`crew.${record.id}.out`] = { label: `Time Out · ${name}`, value: attendanceTime(record.clockOutServerTime, businessDate), edit: 'text', required: true, note: 'No effective server clock-out was recorded.' };
  }

  const completed = sales.filter((sale) => sale.status === 'completed');
  if (completed.some((sale) => sale.inventoryDeductionStatus !== 'completed')) {
    blockers.push('Inventory deductions are pending or failed for one or more completed sales.');
  }
  for (const method of ['cash', 'gcash', 'maya', 'other'] as const) {
    fields[method] = { label: `${{ cash: 'Cash', gcash: 'GCash', maya: 'Maya', other: 'Other' }[method]} collections`,
      value: sum(completed.filter((sale) => sale.paymentMethod === method), (sale) => sale.totalAmount).toFixed(2), edit: 'money', required: true };
  }
  fields.discounts = { label: 'Discounts on completed sales', value: sum(completed, (sale) => sale.discountAmount).toFixed(2) };
  fields.voids = { label: 'Voided sales from this date', value: sum(sales.filter((sale) => sale.status === 'voided'), (sale) => sale.totalAmount).toFixed(2) };
  fields.refunds = { label: 'Refunds processed on this date', value: sum(refunds, (sale) => sale.totalAmount).toFixed(2) };
  fields.storeExpenses = { label: 'Store Expenses', value: sum(expenses, (expense) => expense.amount).toFixed(2), edit: 'money', required: true };
  for (const [key, label] of DSR_SUMMARY) {
    fields[key] ??= { label, value: null, edit: 'money', note: 'The POS has no verified mapping to this paper line.' };
  }

  const sold = new Map<string, { row: DsrRow; quantity: number; amount: Prisma.Decimal; price: string }>();
  const unmappedSales = new Set<string>();
  for (const line of completed.flatMap((sale) => sale.items)) {
    const section = productSections.get(line.productNameSnapshot.trim().toLowerCase());
    if (!section) {
      unmappedSales.add(line.productNameSnapshot);
      continue;
    }
    const price = line.unitPriceSnapshot.toFixed(2);
    const id = `sale.${digest([line.productVariantId, line.productNameSnapshot, line.variantNameSnapshot, price])}`;
    const row = sold.get(id) ?? { row: { id, section, name: `${line.productNameSnapshot} · ${line.variantNameSnapshot}`, unit: 'pc' }, quantity: 0, amount: new Decimal(0), price };
    row.quantity += line.quantity;
    row.amount = row.amount.plus(line.lineTotal);
    sold.set(id, row);
  }
  if (unmappedSales.size) blockers.push(`Paper section mapping is missing for sold products: ${[...unmappedSales].sort().join(', ')}.`);
  for (const { row, quantity, amount, price } of sold.values()) {
    rows.push({ ...row, detail: `${quantity} sold` });
    for (const key of ['begin', 'delivery', 'pullout', 'total', 'ending', 'usage']) {
      fields[`${row.id}.${key}`] = { label: row.name, value: null, note: 'No historical product-to-stock balance is mapped to this sales row.' };
    }
    fields[`${row.id}.price`] = { label: `${row.name} · historical unit price`, value: price, note: 'Recorded at checkout.' };
    fields[`${row.id}.amount`] = { label: `${row.name} · gross amount`, value: amount.toFixed(2) };
  }

  const history = new Map<string, typeof movements>();
  const items = new Map<string, (typeof stocks)[number]['inventoryItem']>();
  for (const { inventoryItem: item } of stocks) {
    if (!item.deletedAt || item.deletedAt >= range.gte) items.set(item.id, item);
  }
  for (const movement of movements) {
    const records = history.get(movement.inventoryItemId) ?? [];
    records.push(movement);
    history.set(movement.inventoryItemId, records);
    items.set(movement.inventoryItemId, movement.inventoryItem);
  }
  for (const item of items.values()) {
    const records = history.get(item.id) ?? [];
    const section = inventorySections.get(item.category?.code ?? '');
    if (!section) {
      const message = `Paper section mapping is missing for stock item ${item.name}.`;
      (records.length ? blockers : notes).push(message);
      continue;
    }
    const id = `stock.${item.id}`;
    const unit = item.baseUnit.code;
    rows.push({ id, section, name: item.name, unit });
    const usable = records.length > 0 && records.every((record) => record.unitId === item.baseUnit.id);
    const missingLedger = 'No compatible canonical movement history for the day.';
    const quantity = (key: string, label: string, value: string | null, note: string) => {
      fields[`${id}.${key}`] = { label: `${item.name} · ${label} (${unit})`, value, note, edit: 'quantity', required: true };
    };
    quantity('begin', 'Beg.', null, 'Historical opening count is unavailable.');
    quantity('delivery', 'Del.', usable ? sum(records.filter((record) => record.movementType === 'RECEIVING'), (record) => record.quantityChange).toFixed(3) : null, missingLedger);
    quantity('pullout', 'Pull out', null, 'The paper pullout rule is unresolved.');
    quantity('total', 'Total', null, 'The paper Total formula is unresolved.');
    quantity('ending', 'Ending', null, 'Historical closing count is unavailable.');
    const usage = records.filter((record) => record.movementType === 'SALE' || (section === 'OTHERS SUPPLIES' && record.movementType === 'ADJUSTMENT_OUT' && record.referenceType === 'extra_supply_issue'));
    quantity('usage', 'Usage', usable ? sum(usage, (record) => record.quantityChange.negated()).toFixed(3) : null, missingLedger);
    for (const key of ['price', 'amount']) fields[`${id}.${key}`] = { label: item.name, value: null, note: 'The paper stock valuation basis is unresolved.' };
  }

  const closing = closingShifts.at(-1);
  const counts = closing?.denominations ?? [];
  const countedTotal = sum(counts, (count) => count.totalValue);
  const usableCount = closing?.closingCashAmount != null && counts.length > 0 && countedTotal.eq(closing.closingCashAmount)
    && counts.every((count) => PESO_DENOMINATIONS.some((denomination) => count.denomination.eq(denomination)) && count.count >= 0 && count.denomination.times(count.count).eq(count.totalValue));
  const countNote = 'No consistent closing drawer count was recorded.';
  for (const denomination of DSR_DENOMINATIONS) {
    const count = counts.filter((entry) => entry.denomination.eq(denomination)).reduce((total, entry) => total + entry.count, 0);
    fields[`cash.${denomination}`] = { label: `${denomination} peso count`, value: usableCount ? String(count) : null, note: countNote, edit: 'count', required: true };
  }
  fields['cash.coins'] = { label: 'Centavo subtotal (PHP)', value: usableCount ? sum(counts.filter((count) => count.denomination.lt(1)), (count) => count.totalValue).toFixed(2) : null, note: countNote, edit: 'money', required: true };

  return {
    templateVersion: DSR_TEMPLATE_VERSION, businessDate, branch, generatedAt: new Date().toISOString(),
    fingerprint: digest([branch, shifts, attendance, sales, refunds, expenses, stocks, movements, legacyMovements]),
    sources: { start: range.gte.toISOString(), end: range.lt.toISOString(), records: {
      shifts: shifts.map((row) => row.id), shift_cash_denominations: shifts.flatMap((row) => row.denominations.map((count) => count.id)),
      attendance_records: attendance.map((row) => row.id), transactions: sales.map((row) => row.id),
      transaction_items: sales.flatMap((row) => row.items.map((line) => line.id)), refunds: refunds.map((row) => row.id),
      expenses: expenses.map((row) => row.id), inventory_stocks: stocks.map((row) => row.id),
      inventory_stock_movements: movements.map((row) => row.id), inventory_movements: legacyMovements.map((row) => row.id),
    } },
    crewIds: attendance.map((record) => record.id), rows: rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), fields, notes, blockers,
  };
}
