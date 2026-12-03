import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  DSR_DENOMINATIONS, DSR_SUMMARY, DSR_TEMPLATE_VERSION, PESO_DENOMINATIONS,
  type DsrBaseline, type DsrDate, type DsrEvidence, type DsrField, type DsrRow, type DsrSection,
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

// Prisma timestamps here are UTC without a zone. Date-only filters are Manila days.
export async function listDsrDates(
  tx: Prisma.TransactionClient, branchId: string, today: string, before: string, limit: number, on?: string,
): Promise<DsrDate[]> {
  const end = dsrWindow(before).gte.toISOString().slice(0, -1);
  const rows = await tx.$queryRaw<{
    businessDate: string; version: number | null; hasActivity: boolean; kind: string | null;
  }[]>(Prisma.sql`
    WITH times AS (
      SELECT created_at AS at FROM transactions WHERE branch_id = ${branchId} AND created_at < ${end}::timestamp
      UNION ALL SELECT refunded_at FROM transactions WHERE branch_id = ${branchId} AND refunded_at < ${end}::timestamp
      UNION ALL SELECT voided_at FROM transactions WHERE branch_id = ${branchId} AND voided_at < ${end}::timestamp
      UNION ALL SELECT incurred_at FROM expenses WHERE branch_id = ${branchId} AND deleted_at IS NULL AND incurred_at < ${end}::timestamp
      UNION ALL SELECT created_at FROM extra_supply_issues WHERE branch_id = ${branchId} AND created_at < ${end}::timestamp
      UNION ALL SELECT created_at FROM inventory_stock_movements WHERE branch_id = ${branchId} AND created_at < ${end}::timestamp
      UNION ALL SELECT created_at FROM inventory_movements WHERE branch_id = ${branchId} AND created_at < ${end}::timestamp
      UNION ALL SELECT closed_at FROM shifts WHERE branch_id = ${branchId} AND closed_at < ${end}::timestamp AND status IN ('closed','flagged')
    ), attendance_days AS (
      SELECT gs::date AS day
      FROM attendance_records a
      CROSS JOIN LATERAL generate_series(
        ((clock_in_server_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::date,
        LEAST(${before}::date - 1, GREATEST(
          ((clock_in_server_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::date,
          ((COALESCE(clock_out_server_time - interval '1 millisecond',
            administratively_terminated_at - interval '1 millisecond', clock_in_server_time)
            AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::date)),
        interval '1 day'
      ) gs
      WHERE a.branch_id = ${branchId} AND a.deleted_at IS NULL AND clock_in_server_time < ${end}::timestamp
    ), activity AS (
      SELECT ((at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::date AS day FROM times
      UNION SELECT day FROM attendance_days
    ), dates AS (
      SELECT day FROM activity
      UNION SELECT business_date FROM dsr_reports WHERE branch_id = ${branchId} AND business_date < ${before}::date
      UNION SELECT ${on ?? today}::date WHERE ${on ?? today}::date < ${before}::date
    )
    SELECT to_char(dates.day, 'YYYY-MM-DD') AS "businessDate", event.version, event.kind,
           activity.day IS NOT NULL AS "hasActivity"
    FROM dates
    LEFT JOIN activity USING (day)
    LEFT JOIN dsr_reports r ON r.branch_id = ${branchId} AND r.business_date = dates.day
    LEFT JOIN LATERAL (
      SELECT version, kind FROM dsr_report_events WHERE report_id = r.id ORDER BY sequence DESC LIMIT 1
    ) event ON true
    WHERE ${on ?? null}::date IS NULL OR dates.day = ${on ?? null}::date
    ORDER BY dates.day DESC LIMIT ${limit}
  `);
  return rows.map(({ kind, ...row }) => ({
    ...row,
    status: kind === 'finalized' ? 'Finalized' : row.businessDate >= today && (row.hasActivity || kind)
      ? 'In Progress' : row.hasActivity || kind ? 'Needs Review' : 'No Activity',
  }));
}

const inventoryItem = {
  select: { id: true, name: true, deletedAt: true, baseUnit: { select: { id: true, code: true } }, category: { select: { code: true } } },
} as const;

function digest(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

const personName = { select: { firstName: true, lastName: true } } as const;
const nameOf = (person: { firstName: string; lastName: string }) => `${person.firstName} ${person.lastName}`.trim();

const sum = <T>(rows: T[], value: (row: T) => Prisma.Decimal) => rows.reduce((total, row) => total.plus(value(row)), new Decimal(0));
const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function attendanceTime(date: Date | null, businessDate: string): string | null {
  if (!date) return null;
  const day = manilaDateKey(date);
  return `${day === businessDate ? '' : `${day} `}${localTime.format(date)}`;
}

export async function readDsrSource(tx: Prisma.TransactionClient, branchId: string, businessDate: string): Promise<DsrBaseline> {
  const range = dsrWindow(businessDate);
  const [branch, shifts, attendance, sales, refunds, voids, expenses, movements, legacyMovements, supplies] = await Promise.all([
    tx.branchRecord.findUniqueOrThrow({ where: { id: branchId }, select: { id: true, code: true, name: true } }),
    tx.shift.findMany({
      where: { branchId, startedAt: { lt: range.lt }, OR: [
        { closedAt: { gt: range.gte } },
        { closedAt: null, OR: [{ terminatedAt: null }, { terminatedAt: { gt: range.gte } }] },
        { closedAt: range.gte, status: { in: [...CLOSED] } },
      ] },
      orderBy: [{ closedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, status: true, startedAt: true, closedAt: true, terminatedAt: true, closingCashAmount: true,
        cashierId: true, cashier: personName, closedBy: true,
        denominations: { where: { countType: 'closing' }, orderBy: { id: 'asc' }, select: { id: true, count: true, denomination: true, totalValue: true } } },
    }),
    tx.attendanceRecord.findMany({
      where: { branchId, deletedAt: null, clockInServerTime: { lt: range.lt }, OR: [
        { clockInServerTime: { gte: range.gte } },
        { clockOutServerTime: { gt: range.gte } },
        { clockOutServerTime: null, administrativelyTerminatedAt: { gt: range.gte } },
      ] },
      orderBy: [{ clockInServerTime: 'asc' }, { id: 'asc' }],
      select: { id: true, clockInServerTime: true, clockOutServerTime: true, administrativelyTerminatedAt: true,
        employeeId: true, employee: personName },
    }),
    tx.transaction.findMany({
      where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, status: true, paymentMethod: true, totalAmount: true, discountAmount: true, subtotal: true,
        createdAt: true, refundedAt: true, voidedAt: true, inventoryDeductionStatus: true,
        cashierId: true, cashierNameSnapshot: true, cashier: personName, isOfflineTransaction: true,
        items: { orderBy: { id: 'asc' }, select: { id: true, productId: true, productVariantId: true, productNameSnapshot: true,
          variantNameSnapshot: true, unitPriceSnapshot: true, quantity: true, lineTotal: true } } },
    }),
    tx.transaction.findMany({
      where: { branchId, status: 'refunded', refundedAt: range }, orderBy: { id: 'asc' },
      select: { id: true, refundedAt: true, totalAmount: true, paymentMethod: true, refundedById: true, refundedBy: personName },
    }),
    tx.transaction.findMany({
      where: { branchId, status: 'voided', voidedAt: range }, orderBy: { id: 'asc' },
      select: { id: true, voidedAt: true, totalAmount: true, voidedById: true, voidedBy: personName },
    }),
    tx.expense.findMany({ where: { branchId, incurredAt: range, deletedAt: null }, orderBy: { id: 'asc' },
      select: { id: true, amount: true, incurredAt: true, category: true, expenseTypeId: true, expenseTypeName: true,
        createdAt: true, updatedAt: true, createdBy: true, creator: personName } }),
    tx.inventoryStockMovement.findMany({ where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, inventoryItemId: true, inventoryItem, unitId: true, unit: { select: { code: true } }, quantityChange: true, movementType: true,
        referenceType: true, referenceId: true, performedByUserId: true, performedByName: true, quantityBefore: true, quantityAfter: true, createdAt: true } }),
    tx.inventoryMovement.findMany({ where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, createdAt: true, movementType: true, quantityChange: true, recordedBy: true } }),
    tx.extraSupplyIssue.findMany({
      where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, referenceNumber: true, kind: true, paymentMethod: true, amountCollected: true, createdAt: true,
        cashierId: true, cashier: personName, lines: { orderBy: { id: 'asc' }, select: {
          id: true, extraSupplyId: true, supplyVersion: true, supplyName: true, issueUnitName: true, quantity: true,
          inventoryItemId: true, inventoryItemName: true, baseUnitCode: true, baseQuantityTotal: true,
          unitPrice: true, lineAmount: true,
        } },
      },
    }),
  ]);

  const closingShifts = shifts.filter((s) => s.closedAt && s.closedAt >= range.gte && s.closedAt < range.lt && (s.status === 'closed' || s.status === 'flagged'));
  const blockers: string[] = [];
  const hasActivity = Boolean(closingShifts.length || attendance.length || sales.length || refunds.length || voids.length || expenses.length || movements.length || legacyMovements.length || supplies.length);
  if (businessDate >= manilaDateKey(new Date())) blockers.push('The Manila business date is still in progress.');

  const fields: Record<string, DsrField> = {};
  const rows: DsrRow[] = [];
  const notes = [
    'PHP. Total Sales shows posted collections after discounts. Product Amount shows gross sale lines.',
    'GCash, Food Panda and Grab are collection lines. Store Expenses shows recorded expenses once.',
    'Stock Usage shows recorded gross sale deductions and identified extra supply issues where applicable.',
    'Items with unconfirmed paper sections appear separately. Stock valuation and settlement mappings remain unresolved.',
  ];
  if (legacyMovements.length) {
    notes.push('Legacy inventory activity exists. Only canonical ledger activity is displayed, so coverage may be incomplete.');
    if (!movements.length) blockers.push('Legacy inventory activity has no canonical movement evidence for this date.');
  }
  notes.push('Unavailable stock fields lack verified historical counts or a paper valuation rule. Unavailable settlement and expense lines lack a verified mapping.');

  for (const record of attendance) {
    const name = nameOf(record.employee);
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
  fields.voids = { label: 'Voids processed on this date', value: sum(voids, (sale) => sale.totalAmount).toFixed(2) };
  fields.refunds = { label: 'Refunds processed on this date', value: sum(refunds, (sale) => sale.totalAmount).toFixed(2) };
  fields.storeExpenses = { label: 'Store Expenses', value: sum(expenses, (expense) => expense.amount).toFixed(2), required: true };
  for (const [key, label] of DSR_SUMMARY) {
    fields[key] ??= { label, value: null, edit: 'money', note: 'The POS has no verified mapping to this paper line.' };
  }

  const sold = new Map<string, { row: DsrRow; quantity: number; amount: Prisma.Decimal; price: string }>();
  const unmapped = new Set<string>();
  for (const line of completed.flatMap((sale) => sale.items)) {
    const section = productSections.get(line.productNameSnapshot.trim().toLowerCase()) ?? 'UNMAPPED';
    if (section === 'UNMAPPED') unmapped.add(line.productNameSnapshot);
    const price = line.unitPriceSnapshot.toFixed(2);
    const id = `sale.${digest([line.productId, line.productVariantId, price])}`;
    const row = sold.get(id) ?? { row: { id, section, name: `${line.productNameSnapshot} · ${line.variantNameSnapshot}`, unit: 'pc', kind: 'sale' as const }, quantity: 0, amount: new Decimal(0), price };
    row.quantity += line.quantity;
    row.amount = row.amount.plus(line.lineTotal);
    sold.set(id, row);
  }
  for (const { row, quantity, amount, price } of sold.values()) {
    rows.push({ ...row, detail: `${quantity} sold` });
    fields[`${row.id}.price`] = { label: `${row.name} · historical unit price`, value: price };
    fields[`${row.id}.amount`] = { label: `${row.name} · gross amount`, value: amount.toFixed(2) };
  }

  const history = new Map<string, typeof movements>();
  for (const movement of movements) {
    const id = `stock.${movement.inventoryItemId}.${movement.unitId ?? 'unknown'}`;
    const records = history.get(id) ?? [];
    records.push(movement);
    history.set(id, records);
  }
  for (const [id, records] of history) {
    const first = records[0];
    if (!first) continue;
    const item = first.inventoryItem;
    const section = inventorySections.get(item.category?.code ?? '') ?? 'UNMAPPED';
    if (section === 'UNMAPPED') unmapped.add(item.name);
    const unit = first.unit?.code ?? 'Unavailable';
    rows.push({ id, section, name: item.name, unit, kind: 'stock' });
    const quantity = (key: string, label: string, value: string | null, note?: string) => {
      fields[`${id}.${key}`] = { label: `${item.name} · ${label} (${unit})`, value, note, edit: 'quantity', required: true };
    };
    quantity('begin', 'Beg.', null, 'Historical opening count is unavailable.');
    quantity('delivery', 'Del.', first.unitId ? sum(records.filter((record) => record.movementType === 'RECEIVING'), (record) => record.quantityChange).toFixed(3) : null);
    quantity('pullout', 'Pull out', null, 'Paper pullout mapping is missing.');
    quantity('total', 'Total', null, 'Paper Total formula is missing.');
    quantity('ending', 'Ending', null, 'Historical closing count is unavailable.');
    const usage = records.filter((record) => record.movementType === 'SALE' || (section === 'OTHERS SUPPLIES' && record.movementType === 'ADJUSTMENT_OUT' && record.referenceType === 'extra_supply_issue'));
    quantity('usage', 'Usage', first.unitId ? sum(usage, (record) => record.quantityChange.negated()).toFixed(3) : null);
  }
  if (history.size) blockers.push('Stock finalization requires an approved Pull out mapping, Total formula and historical boundary counts.');
  if (unmapped.size) blockers.push(`Configure paper sections for: ${[...unmapped].sort().join(', ')}.`);

  for (const expense of expenses) {
    const id = `expense.${expense.id}`;
    const label = expense.expenseTypeName ?? (expense.expenseTypeId ? 'Unavailable expense type name' : expense.category.replaceAll('_', ' '));
    rows.push({ id, section: 'EXPENSES', name: label, unit: 'PHP', kind: 'expense' });
    fields[`${id}.amount`] = { label: `${label} · ${expense.id.slice(0, 8)} · expense amount`, value: expense.amount.toFixed(2), edit: 'money' };
  }
  for (const issue of supplies) {
    if (!sum(issue.lines, (line) => line.lineAmount).eq(issue.amountCollected) || (issue.kind === 'paid' && !issue.paymentMethod)
      || (issue.kind === 'free' && !issue.amountCollected.isZero())) {
      blockers.push(`Supply issue ${issue.referenceNumber} has inconsistent collection evidence.`);
    }
    for (const entry of issue.lines) {
      const id = `supply.${entry.id}`;
      rows.push({ id, section: 'OTHERS SUPPLIES', name: entry.supplyName, unit: entry.issueUnitName, kind: 'supply',
        detail: `${issue.kind === 'paid' ? 'Paid' : 'Free'} · ${entry.quantity} issued · ${issue.referenceNumber}`,
        tender: issue.kind === 'paid' ? issue.paymentMethod ?? undefined : undefined });
      fields[`${id}.price`] = { label: `${entry.supplyName} · issue unit price`, value: entry.unitPrice?.toFixed(2) ?? null };
      fields[`${id}.amount`] = { label: `${entry.supplyName} · ${issue.referenceNumber} · collection`, value: entry.lineAmount.toFixed(2), edit: issue.kind === 'paid' ? 'money' : undefined };
    }
  }
  for (const method of ['cash', 'gcash', 'maya', 'other'] as const) {
    fields[`supplies.${method}`] = { label: `${method} paid supplies`, value: sum(supplies.filter((issue) => issue.paymentMethod === method), (issue) => issue.amountCollected).toFixed(2) };
  }

  const closing = closingShifts.at(-1);
  const counts = closing?.denominations ?? [];
  const countedTotal = sum(counts, (count) => count.totalValue);
  const unresolvedShift = shifts.some((shift) => shift.status !== 'closed' && shift.status !== 'flagged');
  const usableCount = !unresolvedShift && closing?.closingCashAmount != null && counts.length > 0 && countedTotal.eq(closing.closingCashAmount)
    && counts.every((count) => PESO_DENOMINATIONS.some((denomination) => count.denomination.eq(denomination)) && count.count >= 0 && count.denomination.times(count.count).eq(count.totalValue));
  const cashActivity = sales.some((sale) => sale.status === 'completed' && sale.paymentMethod === 'cash')
    || refunds.some((refund) => refund.paymentMethod === 'cash')
    || supplies.some((issue) => issue.paymentMethod === 'cash');
  if (cashActivity && !usableCount) blockers.push('Cash activity requires a recorded, reconciled closing drawer count.');
  const countNote = 'No consistent closing drawer count was recorded.';
  for (const denomination of DSR_DENOMINATIONS) {
    const count = counts.filter((entry) => entry.denomination.eq(denomination)).reduce((total, entry) => total + entry.count, 0);
    fields[`cash.${denomination}`] = { label: `${denomination} peso count`, value: usableCount ? String(count) : null, note: countNote, edit: usableCount ? 'count' : undefined, required: cashActivity };
  }
  fields['cash.coins'] = { label: 'Centavo subtotal (PHP)', value: usableCount ? sum(counts.filter((count) => count.denomination.lt(1)), (count) => count.totalValue).toFixed(2) : null, note: countNote, edit: usableCount ? 'money' : undefined, required: cashActivity };

  const evidence: DsrEvidence[] = [];
  const record = (source: string, id: string, label: string, at: Date | null, raw: unknown, actor?: DsrEvidence['actor'], facts?: DsrEvidence['facts']) => {
    evidence.push({ id, source, label, at: (at ?? range.gte).toISOString(), actor, facts, fingerprint: digest([raw, actor, facts]) });
  };
  for (const sale of sales) {
    const cashier = { id: sale.cashierId, name: sale.cashierNameSnapshot ?? nameOf(sale.cashier) };
    const facts = { status: sale.status, tender: sale.paymentMethod, amount: sale.totalAmount.toFixed(2), discount: sale.discountAmount.toFixed(2), offline: String(sale.isOfflineTransaction) };
    record('transactions', sale.id, 'Sale', sale.createdAt, [sale.createdAt, sale.inventoryDeductionStatus, sale.refundedAt, sale.voidedAt], cashier, facts);
    for (const item of sale.items) record('transaction_items', item.id, item.productNameSnapshot, sale.createdAt, item, cashier, {
      saleId: sale.id, productId: item.productId, variantId: item.productVariantId, variant: item.variantNameSnapshot,
      quantity: String(item.quantity), amount: item.lineTotal.toFixed(2), unitPrice: item.unitPriceSnapshot.toFixed(2),
    });
  }
  for (const row of refunds) record('refunds', row.id, 'Refund', row.refundedAt, row, row.refundedById ? { id: row.refundedById, name: row.refundedBy ? nameOf(row.refundedBy) : null } : undefined, { saleId: row.id, amount: row.totalAmount.toFixed(2) });
  for (const row of voids) record('voids', row.id, 'Void', row.voidedAt, row, row.voidedById ? { id: row.voidedById, name: row.voidedBy ? nameOf(row.voidedBy) : null } : undefined, { saleId: row.id, amount: row.totalAmount.toFixed(2) });
  for (const row of expenses) record('expenses', row.id, row.expenseTypeName ?? row.category, row.incurredAt, row, { id: row.createdBy, name: nameOf(row.creator) }, {
    typeId: row.expenseTypeId, amount: row.amount.toFixed(2), enteredAt: row.createdAt.toISOString(),
  });
  for (const row of movements) record('inventory_stock_movements', row.id, row.inventoryItem.name, row.createdAt, row, row.performedByUserId ? { id: row.performedByUserId, name: row.performedByName } : undefined, {
    inventoryItemId: row.inventoryItemId, type: row.movementType, quantity: row.quantityChange.toFixed(3), unitId: row.unitId, unit: row.unit?.code ?? null,
    reference: row.referenceId,
  });
  for (const row of legacyMovements) record('inventory_movements', row.id, 'Legacy inventory movement', row.createdAt, row, row.recordedBy ? { id: row.recordedBy, name: null } : undefined, { type: row.movementType, quantity: row.quantityChange.toFixed(3) });
  for (const row of attendance) record('attendance_records', row.id, nameOf(row.employee), row.clockInServerTime, row, { id: row.employeeId, name: nameOf(row.employee) }, { clockOut: row.clockOutServerTime?.toISOString() ?? null });
  for (const row of shifts) {
    record('shifts', row.id, 'Shift', row.startedAt, row, { id: row.cashierId, name: nameOf(row.cashier) }, {
      closedById: row.closedBy, closedAt: row.closedAt?.toISOString() ?? null,
    });
    for (const count of row.denominations) record('shift_cash_denominations', count.id, 'Closing denomination', row.closedAt, count);
  }
  for (const issue of supplies) {
    const cashier = { id: issue.cashierId, name: nameOf(issue.cashier) };
    record('extra_supply_issues', issue.id, issue.referenceNumber, issue.createdAt, issue, cashier, { kind: issue.kind, amount: issue.amountCollected.toFixed(2), tender: issue.paymentMethod });
    for (const item of issue.lines) record('extra_supply_issue_lines', item.id, item.supplyName, issue.createdAt, item, cashier, {
      issueId: issue.id, supplyId: item.extraSupplyId, inventoryItemId: item.inventoryItemId, unit: item.issueUnitName,
      quantity: String(item.quantity), amount: item.lineAmount.toFixed(2), unitPrice: item.unitPrice?.toFixed(2) ?? null,
    });
  }
  const records: Record<string, string[]> = {};
  for (const entry of evidence) (records[entry.source] ??= []).push(entry.id);

  return {
    templateVersion: DSR_TEMPLATE_VERSION, businessDate, branch, generatedAt: new Date().toISOString(),
    fingerprint: digest([2, branch, evidence, blockers]),
    sources: { start: range.gte.toISOString(), end: range.lt.toISOString(), records },
    hasActivity, evidence,
    crewIds: attendance.map((record) => record.id), rows: rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), fields, notes, blockers,
  };
}
