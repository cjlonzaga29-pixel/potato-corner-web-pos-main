import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  DSR_CALCULATION_POLICY_VERSION, DSR_CHANNELS, DSR_SUMMARY, DSR_TEMPLATE_VERSION,
  type DsrBaseline, type DsrDate, type DsrEvidence, type DsrField, type DsrRow, type DsrSection,
} from '@potato-corner/shared';
import { manilaDateKey, resolveDateRangeBoundary } from '../../lib/manila-time.js';
import { compileLegacyStock, compileStock, dsrMovementSelect, readStockAnchors, stockFields } from './dsr-stock.js';
import { compileDrawer } from './dsr-cash.js';
import { policyTotals } from './dsr-totals.js';

const CLOSED = ['closed', 'flagged'] as const;
const DAY_MS = 86_400_000;
const Decimal = Prisma.Decimal;

const productSections = new Map<string, DsrSection>([
  ['flavored fries', 'FLAVORED FRIES'], ['crunchy chicken pops', 'CRUNCHY CHICKEN POPS'],
  ['loopys', 'LOOPYS'], ['mix & max', 'MIX & MAX'], ['drinks', 'BEVERAGES'], ['beverages', 'BEVERAGES'],
]);
const inventorySections = new Map<string, DsrSection>([
  ['RAW_MATERIAL', 'RAW MATERIALS'], ['FLAVORING', 'FLAVORINGS'], ['BEVERAGE', 'BEVERAGES'],
  ...(['PACKAGING', 'CONSUMABLE', 'CLEANING_SUPPLY', 'EQUIPMENT', 'OTHER'] as const)
    .map((code) => [code, 'OTHERS SUPPLIES'] as const),
]);

const legacySections = { RAW: 'RAW MATERIALS', FLAVOR: 'FLAVORINGS', CUP: 'OTHERS SUPPLIES',
  BAG: 'OTHERS SUPPLIES', PACKAGING: 'OTHERS SUPPLIES', OTHER: 'OTHERS SUPPLIES' } as const;

const inventoryCategoryNames = new Map<string, DsrSection>([
  ...['raw material', 'raw materials', 'ingredients'].map((name) => [name, 'RAW MATERIALS'] as const),
  ...['flavoring', 'flavorings'].map((name) => [name, 'FLAVORINGS'] as const),
  ...['beverage', 'beverages', 'drinks'].map((name) => [name, 'BEVERAGES'] as const),
  ...['packaging', 'consumable', 'consumables', 'cleaning supply', 'cleaning supplies', 'equipment', 'other', 'other supplies']
    .map((name) => [name, 'OTHERS SUPPLIES'] as const),
]);

function inventorySection(item: { category: { code: string | null; name: string } | null;
  identityMappings: { legacyIngredient: { branchId: string; category: keyof typeof legacySections } }[] }, branchId: string) {
  const category = inventorySections.get(item.category?.code?.trim().toUpperCase() ?? '')
    ?? inventoryCategoryNames.get(item.category?.name.trim().toLowerCase() ?? '');
  if (category) return category;
  const mapped = new Set(item.identityMappings.filter(({ legacyIngredient }) => legacyIngredient.branchId === branchId)
    .map(({ legacyIngredient }) => legacySections[legacyIngredient.category]));
  return mapped.size === 1 ? ([...mapped][0] ?? 'UNMAPPED') : 'UNMAPPED';
}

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
      SELECT COALESCE(client_occurred_at, created_at) AS at FROM transactions
      WHERE branch_id = ${branchId} AND COALESCE(client_occurred_at, created_at) < ${end}::timestamp
      UNION ALL SELECT refunded_at FROM transactions WHERE branch_id = ${branchId} AND refunded_at < ${end}::timestamp
      UNION ALL SELECT voided_at FROM transactions WHERE branch_id = ${branchId} AND voided_at < ${end}::timestamp
      UNION ALL SELECT occurred_at FROM drawer_cash_events WHERE branch_id = ${branchId} AND occurred_at < ${end}::timestamp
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

function digest(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

const personName = { select: { firstName: true, lastName: true } } as const;
const nameOf = (person: { firstName: string; lastName: string }) => `${person.firstName} ${person.lastName}`.trim();

const sum = <T>(rows: T[], value: (row: T) => Prisma.Decimal) => rows.reduce((total, row) => total.plus(value(row)), new Decimal(0));
const sumRecorded = <T>(rows: T[], value: (row: T) => Prisma.Decimal) => rows.length ? sum(rows, value).toFixed(2) : null;
const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function attendanceTime(date: Date | null, businessDate: string): string | null {
  if (!date) return null;
  const day = manilaDateKey(date);
  return `${day === businessDate ? '' : `${day} `}${localTime.format(date)}`;
}

function saleRow(productId: string, variantId: string, product: string, variant: string, price: string, section?: DsrSection): DsrRow {
  return { id: `sale.${digest([productId, variantId, price])}`,
    section: productSections.get(product.trim().toLowerCase()) ?? section ?? 'UNMAPPED', name: `${product} / ${variant}`, unit: 'pc', kind: 'sale' };
}

function tradeFields(row: DsrRow, usage: string | null = null, price: string | null = null, amount: string | null = null): Record<string, DsrField> {
  return {
    [`${row.id}.usage`]: { label: `${row.name} quantity`, value: usage, edit: 'quantity' },
    [`${row.id}.price`]: { label: `${row.name} unit price`, value: price, edit: 'money' },
    [`${row.id}.amount`]: { label: `${row.name} amount`, value: amount, edit: 'money' },
  };
}

export async function readDsrSource(tx: Prisma.TransactionClient, branchId: string, businessDate: string): Promise<DsrBaseline> {
  const range = dsrWindow(businessDate);
  const productSelect = {
    id: true, name: true, category: true, productCategory: { select: { name: true } }, productType: { select: { name: true } },
  } as const;
  const [branch, shifts, attendance, sales, refunds, voids, expenses, movements, legacyMovements, supplies, cashEvents, stockCatalog, productCatalog, supplyCatalog, legacyCatalog] = await Promise.all([
    tx.branchRecord.findUniqueOrThrow({ where: { id: branchId }, select: { id: true, code: true, name: true } }),
    tx.shift.findMany({
      where: { branchId, startedAt: { lt: range.lt }, OR: [
        { closedAt: { gt: range.gte } },
        { closedAt: null, OR: [{ terminatedAt: null }, { terminatedAt: { gt: range.gte } }] },
        { closedAt: range.gte, status: { in: [...CLOSED] } },
      ] },
      orderBy: [{ closedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, status: true, startedAt: true, closedAt: true, terminatedAt: true, openingCashAmount: true, closingCashAmount: true,
        cashierId: true, cashier: personName, closedBy: true,
        denominations: { orderBy: { id: 'asc' }, select: { id: true, countType: true, count: true, denomination: true, totalValue: true } } },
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
      where: { branchId, OR: [{ clientOccurredAt: range }, { clientOccurredAt: null, createdAt: range }] }, orderBy: { id: 'asc' },
      select: { id: true, status: true, paymentMethod: true, totalAmount: true, discountAmount: true, subtotal: true,
        createdAt: true, clientOccurredAt: true, salesChannel: true, syncedAt: true, amountTendered: true,
        refundedAt: true, voidedAt: true, inventoryDeductionStatus: true,
        cashierId: true, cashierNameSnapshot: true, cashier: personName, isOfflineTransaction: true,
        items: { orderBy: { id: 'asc' }, select: { id: true, productId: true, productVariantId: true, productNameSnapshot: true,
          variantNameSnapshot: true, unitPriceSnapshot: true, quantity: true, lineTotal: true } } },
    }),
    tx.transaction.findMany({
      where: { branchId, status: 'refunded', refundedAt: range }, orderBy: { id: 'asc' },
      select: { id: true, refundedAt: true, totalAmount: true, paymentMethod: true, salesChannel: true, amountTendered: true, refundedById: true, refundedBy: personName },
    }),
    tx.transaction.findMany({
      where: { branchId, status: 'voided', voidedAt: range }, orderBy: { id: 'asc' },
      select: { id: true, voidedAt: true, totalAmount: true, paymentMethod: true, salesChannel: true, amountTendered: true, voidedById: true, voidedBy: personName },
    }),
    tx.expense.findMany({ where: { branchId, incurredAt: range, deletedAt: null }, orderBy: { id: 'asc' },
      select: { id: true, amount: true, incurredAt: true, category: true, expenseTypeId: true, expenseTypeName: true,
        createdAt: true, updatedAt: true, createdBy: true, creator: personName, funding: true, description: true,
        expenseType: { select: { name: true } },
        drawerCashEvent: { select: { id: true, occurredAt: true } } } }),
    tx.inventoryStockMovement.findMany({
      where: { branchId, createdAt: range }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: dsrMovementSelect,
    }),
    tx.inventoryMovement.findMany({ where: { branchId, createdAt: range }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, createdAt: true, movementType: true, quantityChange: true, quantityBefore: true, quantityAfter: true, referenceId: true, recordedBy: true,
        ingredientId: true, ingredient: { select: { name: true, unit: true, category: true } } } }),
    tx.extraSupplyIssue.findMany({
      where: { branchId, createdAt: range }, orderBy: { id: 'asc' },
      select: { id: true, referenceNumber: true, kind: true, paymentMethod: true, amountCollected: true, createdAt: true,
        cashierId: true, cashier: personName, lines: { orderBy: { id: 'asc' }, select: {
          id: true, extraSupplyId: true, supplyVersion: true, supplyName: true, issueUnitName: true, quantity: true,
          inventoryItemId: true, inventoryItemName: true, baseUnitCode: true, baseQuantityTotal: true,
          unitPrice: true, lineAmount: true, unitCost: true, lineCost: true, costSource: true,
        } },
      },
    }),
    tx.drawerCashEvent.findMany({ where: { branchId, occurredAt: range }, orderBy: { id: 'asc' },
      select: { id: true, branchId: true, actorId: true, actor: personName, occurredAt: true, createdAt: true, direction: true, amount: true, expenseId: true,
        expense: { select: { branchId: true, funding: true, amount: true } } } }),
    tx.inventoryItem.findMany({ where: { deletedAt: null, stocks: { some: { branchId } } }, orderBy: { id: 'asc' },
      select: { id: true, ...dsrMovementSelect.inventoryItem.select } }),
    tx.productVariant.findMany({
      where: { isActive: true, lifecycleStatus: 'ACTIVE', product: { status: 'active', branchAvailability: { some: { branchId, isAvailable: true } } } },
      orderBy: { id: 'asc' }, select: { id: true, name: true, basePrice: true, product: { select: productSelect } } }),
    tx.extraSupply.findMany({ where: { branches: { some: { branchId, isActive: true } } }, orderBy: { id: 'asc' },
      select: { id: true, name: true, issueUnitName: true, version: true } }),
    tx.ingredient.findMany({
      where: { branchId, deletedAt: null, NOT: { identityMapping: {
        mappingStatus: { in: ['AUTO_MATCHED', 'MANUALLY_MATCHED'] },
        inventoryItem: { deletedAt: null, stocks: { some: { branchId } } },
      } } },
      orderBy: { id: 'asc' }, select: { id: true, name: true, unit: true, category: true },
    }),
  ]);

  const closingShifts = shifts.filter((s) => s.closedAt && s.closedAt >= range.gte && s.closedAt < range.lt && (s.status === 'closed' || s.status === 'flagged'));
  const blockers: string[] = [];
  const hasActivity = Boolean(closingShifts.length || attendance.length || sales.length || refunds.length || voids.length || expenses.length || movements.length || legacyMovements.length || supplies.length || cashEvents.length);
  if (businessDate >= manilaDateKey(new Date())) blockers.push('The Manila business date is still in progress.');

  const fields: Record<string, DsrField> = {};
  const rows: DsrRow[] = [];
  const notes = [
    'PHP. Total Sales shows posted collections after discounts. Product Amount shows gross sale lines.',
    'Sales channels and payment methods are separate. Store Expenses includes each recorded expense once.',
    'Stock movement date is the ledger posting date. A delayed sale deduction remains on that posting date.',
    'Stock costs use historical snapshots. Missing cost remains unavailable.',
    'Denomination edits are report-only assertions. Counted Cash preserves the recorded source count.',
  ];
  if (legacyMovements.length) {
    notes.push('Legacy inventory balances are reported in their recorded ingredient units, independently of canonical stock.');
  }
  if (sales.some((sale) => sale.isOfflineTransaction && !sale.clientOccurredAt)) notes.push('Some offline sales have no saved occurrence time. Their recorded entry date is used.');

  for (const record of attendance) {
    const name = nameOf(record.employee);
    const effectiveEnd = record.clockOutServerTime ?? record.administrativelyTerminatedAt;
    fields[`crew.${record.id}.name`] = { label: `Crew · ${name}`, value: name, edit: 'text', required: true };
    fields[`crew.${record.id}.in`] = { label: `Time In · ${name}`, value: attendanceTime(record.clockInServerTime, businessDate), edit: 'text', required: true };
    fields[`crew.${record.id}.out`] = { label: `Time Out · ${name}`, value: attendanceTime(effectiveEnd, businessDate), edit: 'text', required: true, note: 'No effective server clock-out was recorded.' };
    fields[`crew.${record.id}.hours`] = { label: `Hours on this Manila date · ${name}`, value: effectiveEnd ?
      (Math.max(0, Math.min(effectiveEnd.getTime(), range.lt.getTime()) - Math.max(record.clockInServerTime.getTime(), range.gte.getTime())) / 3_600_000).toFixed(3) : null };
  }

  const completed = sales.filter((sale) => sale.status === 'completed');
  if (completed.some((sale) => sale.inventoryDeductionStatus !== 'completed')) {
    blockers.push('Inventory deductions are pending or failed for one or more completed sales.');
  }
  for (const method of ['cash', 'gcash', 'maya', 'other'] as const) {
    fields[method] = { label: `${{ cash: 'Cash', gcash: 'GCash', maya: 'Maya', other: 'Other' }[method]} collections`,
      value: sumRecorded(completed.filter((sale) => sale.paymentMethod === method), (sale) => sale.totalAmount), edit: 'money', required: true };
  }
  fields.discounts = { label: 'Discounts on completed sales', value: sumRecorded(completed, (sale) => sale.discountAmount) };
  fields.voids = { label: 'Voids processed on this date', value: sumRecorded(voids, (sale) => sale.totalAmount) };
  fields.refunds = { label: 'Refunds processed on this date', value: sumRecorded(refunds, (sale) => sale.totalAmount) };
  fields.storeExpenses = { label: 'Store Expenses', value: sumRecorded(expenses, (expense) => expense.amount), required: true };
  fields['payment.card'] = { label: 'Card', value: null, note: 'Card is not a separately recorded payment method in this POS.' };
  for (const [channel, label] of DSR_CHANNELS) {
    fields[`channel.${channel}`] = { label, value: sumRecorded(completed.filter((sale) => (sale.salesChannel ?? 'unknown') === channel), (sale) => sale.totalAmount) };
  }
  for (const [key, label] of DSR_SUMMARY) {
    fields[key] ??= { label, value: null, edit: 'money', note: 'No verified settlement or expense mapping is recorded for this line.' };
  }

  const lines = completed.flatMap((sale) => sale.items);
  const products = new Map(productCatalog.map(({ product }) => [product.id, product]));
  const historicalIds = [...new Set(lines.map((line) => line.productId).filter((id) => !products.has(id)))];
  if (historicalIds.length) {
    for (const product of await tx.product.findMany({ where: { id: { in: historicalIds } }, select: productSelect })) {
      products.set(product.id, product);
    }
  }
  const sectionForProduct = new Map([...products.values()].map((product) => [product.id,
    [product.productType?.name, product.productCategory?.name, product.category]
      .map((label) => productSections.get(label?.trim().toLowerCase() ?? ''))
      .find((section) => section != null),
  ]));
  const sold = new Map<string, { row: DsrRow; quantity: number; amount: Prisma.Decimal; price: string }>();
  const soldVariants = new Set<string>();
  for (const line of lines) {
    const price = line.unitPriceSnapshot.toFixed(2);
    const identity = saleRow(line.productId, line.productVariantId, line.productNameSnapshot, line.variantNameSnapshot, price, sectionForProduct.get(line.productId));
    const row = sold.get(identity.id) ?? { row: { ...identity, sourcePresent: true }, quantity: 0, amount: new Decimal(0), price };
    row.quantity += line.quantity;
    row.amount = row.amount.plus(line.lineTotal);
    sold.set(identity.id, row);
    soldVariants.add(line.productVariantId);
  }
  for (const { row, quantity, amount, price } of sold.values()) {
    rows.push(row);
    Object.assign(fields, tradeFields(row, String(quantity), price, amount.toFixed(2)));
  }
  for (const variant of productCatalog) {
    if (soldVariants.has(variant.id)) continue;
    const row = saleRow(variant.product.id, variant.id, variant.product.name, variant.name, variant.basePrice.toFixed(2), sectionForProduct.get(variant.product.id));
    rows.push({ ...row, sourcePresent: false });
    Object.assign(fields, tradeFields(row));
  }

  const anchors = await readStockAnchors(tx, branchId, range.gte, movements);
  const saleReferences = [...new Set(movements.flatMap((row) => row.referenceType === 'transaction' && row.referenceId ? [row.referenceId] : []))];
  const movementSales = new Map((saleReferences.length ? await tx.transaction.findMany({
    where: { branchId, id: { in: saleReferences } }, select: { id: true, createdAt: true, clientOccurredAt: true, refundedAt: true, voidedAt: true },
  }) : []).map((sale) => [sale.id, sale]));
  const stock = await compileStock(tx, movements, anchors, (item) => inventorySection(item, branchId));
  Object.assign(fields, stock.fields);
  rows.push(...stock.rows);
  blockers.push(...stock.blockers);
  const stockIds = new Set(stock.rows.map((row) => row.id));
  for (const item of stockCatalog) {
    const row: DsrRow = { id: `stock.${item.id}.${item.baseUnit.id}`, name: item.name, unit: item.baseUnit.code, unitId: item.baseUnit.id,
      section: inventorySection(item, branchId), kind: 'stock', sourcePresent: false };
    if (stockIds.has(row.id)) continue;
    rows.push(row);
    Object.assign(fields, stockFields(row));
  }
  const legacy = new Map<string, typeof legacyMovements>();
  for (const movement of legacyMovements) {
    const group = legacy.get(movement.ingredientId) ?? [];
    group.push(movement);
    legacy.set(movement.ingredientId, group);
  }
  for (const [ingredientId, movements] of legacy) {
    const first = movements[0];
    if (!first) continue;
    const { ingredient } = first;
    const row: DsrRow = { id: 'legacy.' + ingredientId, name: ingredient.name, unit: ingredient.unit,
      section: legacySections[ingredient.category], kind: 'stock', detail: 'Legacy ledger', sourcePresent: true };
    rows.push(row);
    Object.assign(fields, compileLegacyStock(row, movements));
  }
  for (const ingredient of legacyCatalog) {
    if (legacy.has(ingredient.id)) continue;
    const row: DsrRow = { id: 'legacy.' + ingredient.id, section: legacySections[ingredient.category],
      name: ingredient.name, unit: ingredient.unit, kind: 'stock', sourcePresent: false };
    rows.push(row);
    Object.assign(fields, stockFields(row));
  }
  const issued = new Set(supplies.flatMap(({ lines }) => lines.map((line) => line.extraSupplyId + '.' + line.supplyVersion)));
  for (const supply of supplyCatalog) {
    if (issued.has(supply.id + '.' + supply.version)) continue;
    const row: DsrRow = { id: `supply-catalog.${supply.id}.${supply.version}`, section: 'OTHERS SUPPLIES', name: supply.name,
      unit: supply.issueUnitName, kind: 'supply', sourcePresent: false };
    rows.push(row);
    Object.assign(fields, tradeFields(row));
  }
  if (rows.some((row) => row.section === 'UNMAPPED')) notes.push('Some records have no confirmed paper category.');

  for (const expense of expenses) {
    const id = `expense.${expense.id}`;
    const label = expense.expenseTypeName ?? expense.expenseType?.name ?? expense.category.replaceAll('_', ' ');
    rows.push({ id, section: 'EXPENSES', name: label, unit: 'PHP', kind: 'expense', sourcePresent: true, expenseTypeId: expense.expenseTypeId ?? `legacy.${expense.category}`,
      detail: expense.description?.trim() || undefined });
    fields[`${id}.amount`] = { label: `${label} · ${expense.id.slice(0, 8)} · expense amount`, value: expense.amount.toFixed(2), edit: 'money' };
  }
  for (const issue of supplies) {
    if (!sum(issue.lines, (line) => line.lineAmount).eq(issue.amountCollected) || (issue.kind === 'paid' && !issue.paymentMethod)
      || (issue.kind === 'free' && !issue.amountCollected.isZero())) {
      blockers.push(`Supply issue ${issue.referenceNumber} has inconsistent collection evidence.`);
    }
    for (const entry of issue.lines) {
      const id = `supply.${entry.id}`;
      rows.push({ id, section: 'OTHERS SUPPLIES', name: entry.supplyName, unit: entry.issueUnitName, kind: 'supply', sourcePresent: true,
        detail: `${issue.kind === 'paid' ? 'Paid' : 'Free'} · ${issue.referenceNumber}${entry.costSource === 'configured' && entry.lineCost != null ? ` · Configured cost PHP ${entry.lineCost.toFixed(4)}` : ''}`,
        tender: issue.kind === 'paid' ? issue.paymentMethod ?? undefined : undefined, supplyKind: issue.kind });
      const historicalCost = entry.costSource === 'inventory' ? entry.lineCost?.toFixed(4) ?? null : null;
      fields[`${id}.inventoryCost`] = { label: `${entry.supplyName} · historical inventory cost`, value: historicalCost,
        note: historicalCost == null ? 'Inventory cost was not recorded.' : undefined };
      fields[`${id}.usage`] = { label: `${entry.supplyName} issued quantity`, value: String(entry.quantity), edit: 'quantity' };
      fields[`${id}.price`] = { label: `${entry.supplyName} · issue unit price`, value: entry.unitPrice?.toFixed(2) ?? null, edit: 'money' };
      fields[`${id}.amount`] = { label: `${entry.supplyName} · ${issue.referenceNumber} · collection`, value: entry.lineAmount.toFixed(2), edit: 'money' };
    }
  }
  for (const method of ['cash', 'gcash', 'maya', 'other'] as const) {
    fields[`supplies.${method}`] = { label: `${method} paid supplies`, value: sumRecorded(supplies.filter((issue) => issue.kind === 'paid' && issue.paymentMethod === method), (issue) => issue.amountCollected) };
  }

  const recordedInDrawer = (sale: Pick<(typeof sales)[number], 'paymentMethod' | 'salesChannel' | 'amountTendered' | 'totalAmount'>) =>
    sale.paymentMethod !== 'cash' || !sale.salesChannel || sale.salesChannel === 'pos' || (sale.amountTendered != null && sale.amountTendered.gte(sale.totalAmount));
  const physicalSales = sales.filter(recordedInDrawer);
  const physicalRefunds = refunds.filter(recordedInDrawer);
  const physicalVoids = voids.filter(recordedInDrawer);
  const physicalSupplies = supplies.filter((issue) => issue.kind === 'paid' && issue.paymentMethod === 'cash');
  const cashTimes = [
    ...physicalSales.filter((sale) => sale.paymentMethod === 'cash').map((sale) => sale.clientOccurredAt ?? sale.createdAt),
    ...physicalRefunds.filter((sale) => sale.paymentMethod === 'cash').map((sale) => sale.refundedAt),
    ...physicalVoids.filter((sale) => sale.paymentMethod === 'cash').map((sale) => sale.voidedAt),
    ...physicalSupplies.map((issue) => issue.createdAt), ...cashEvents.map((event) => event.occurredAt),
  ].filter((time): time is Date => time != null);
  const drawer = compileDrawer({ range, shifts, sales: physicalSales, refunds: physicalRefunds, voids: physicalVoids, expenses, events: cashEvents, cashTimes,
    supplyCash: physicalSupplies.length ? sum(physicalSupplies, (issue) => issue.amountCollected) : null });
  if ([...sales, ...refunds, ...voids].some((sale) => !recordedInDrawer(sale))) {
    for (const key of ['drawerExpected', 'drawerVariance']) {
      const field = drawer.fields[key];
      if (field) field.value = null;
    }
    notes.push('Cash reconciliation incomplete. A non-POS cash payment has no recorded drawer receipt.');
  }
  Object.assign(fields, drawer.fields);
  const knownAbsent = new Set(Object.keys(fields).filter((key) => fields[key]?.knownAbsent));
  Object.assign(fields, policyTotals(rows.filter((row) => row.sourcePresent), Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value])), knownAbsent));
  blockers.push(...drawer.blockers);
  notes.push(...drawer.notes);

  const evidence: DsrEvidence[] = [];
  const record = (source: string, id: string, label: string, at: Date | null, raw: unknown, actor?: DsrEvidence['actor'], facts?: DsrEvidence['facts']) => {
    evidence.push({ id, source, label, at: (at ?? range.gte).toISOString(), actor, facts, fingerprint: digest([raw, actor, facts]) });
  };
  for (const sale of sales) {
    const cashier = { id: sale.cashierId, name: sale.cashierNameSnapshot ?? nameOf(sale.cashier) };
    const occurred = sale.clientOccurredAt ?? sale.createdAt;
    const facts = { status: sale.status, channel: sale.salesChannel, occurredAt: sale.clientOccurredAt?.toISOString() ?? (sale.isOfflineTransaction ? null : occurred.toISOString()), enteredAt: sale.createdAt.toISOString(), tender: sale.paymentMethod, amount: sale.totalAmount.toFixed(2), discount: sale.discountAmount.toFixed(2), offline: String(sale.isOfflineTransaction) };
    record('transactions', sale.id, 'Sale', occurred, [sale.createdAt, sale.clientOccurredAt, sale.syncedAt, sale.inventoryDeductionStatus, sale.refundedAt, sale.voidedAt], cashier, facts);
    for (const item of sale.items) record('transaction_items', item.id, item.productNameSnapshot, occurred, item, cashier, {
      saleId: sale.id, productId: item.productId, variantId: item.productVariantId, variant: item.variantNameSnapshot,
      quantity: String(item.quantity), amount: item.lineTotal.toFixed(2), unitPrice: item.unitPriceSnapshot.toFixed(2),
    });
  }
  for (const row of refunds) record('refunds', row.id, 'Refund', row.refundedAt, row, row.refundedById ? { id: row.refundedById, name: row.refundedBy ? nameOf(row.refundedBy) : null } : undefined, { saleId: row.id, amount: row.totalAmount.toFixed(2) });
  for (const row of voids) record('voids', row.id, 'Void', row.voidedAt, row, row.voidedById ? { id: row.voidedById, name: row.voidedBy ? nameOf(row.voidedBy) : null } : undefined, { saleId: row.id, amount: row.totalAmount.toFixed(2) });
  for (const row of expenses) record('expenses', row.id, row.expenseTypeName ?? row.expenseType?.name ?? row.category, row.incurredAt, row, { id: row.createdBy, name: nameOf(row.creator) }, {
    typeId: row.expenseTypeId, description: row.description, amount: row.amount.toFixed(2), enteredAt: row.createdAt.toISOString(), funding: row.funding, cashEvent: row.drawerCashEvent?.id ?? null,
  });
  for (const row of [...anchors, ...movements]) {
    const linked = row.referenceType === 'transaction' && row.referenceId ? movementSales.get(row.referenceId) : undefined;
    record('inventory_stock_movements', row.id, row.inventoryItem.name, row.createdAt, row, row.performedByUserId ? { id: row.performedByUserId, name: row.performedByName } : undefined, {
      inventoryItemId: row.inventoryItemId, type: row.movementType, quantity: row.quantityChange.toFixed(3), unitId: row.unitId, unit: row.unit?.code ?? null,
      reference: row.referenceId, referenceType: row.referenceType, before: row.quantityBefore.toString(), after: row.quantityAfter.toString(),
      unitCost: row.unitCost?.toString() ?? null, totalCost: row.totalCost?.toString() ?? null, processedBy: row.processedBy,
      saleRecordedAt: linked?.createdAt.toISOString() ?? null, saleClientOccurredAt: linked?.clientOccurredAt?.toISOString() ?? null,
      refundedAt: linked?.refundedAt?.toISOString() ?? null, voidedAt: linked?.voidedAt?.toISOString() ?? null,
    });
  }
  for (const row of legacyMovements) record('inventory_movements', row.id, 'Legacy inventory movement', row.createdAt, row, row.recordedBy ? { id: row.recordedBy, name: null } : undefined, { type: row.movementType, quantity: row.quantityChange.toFixed(3), before: row.quantityBefore.toString(),
    after: row.quantityAfter.toString(), reference: row.referenceId });
  for (const row of attendance) record('attendance_records', row.id, nameOf(row.employee), row.clockInServerTime, row, { id: row.employeeId, name: nameOf(row.employee) }, { clockOut: row.clockOutServerTime?.toISOString() ?? null });
  for (const row of shifts) {
    record('shifts', row.id, 'Shift', row.startedAt, row, { id: row.cashierId, name: nameOf(row.cashier) }, {
      closedById: row.closedBy, closedAt: row.closedAt?.toISOString() ?? null,
    });
    for (const count of row.denominations) record('shift_cash_denominations', count.id, `${count.countType} denomination`, count.countType === 'opening' ? row.startedAt : row.closedAt, count);
  }
  for (const issue of supplies) {
    const cashier = { id: issue.cashierId, name: nameOf(issue.cashier) };
    record('extra_supply_issues', issue.id, issue.referenceNumber, issue.createdAt, issue, cashier, { kind: issue.kind, amount: issue.amountCollected.toFixed(2), tender: issue.paymentMethod });
    for (const item of issue.lines) record('extra_supply_issue_lines', item.id, item.supplyName, issue.createdAt, item, cashier, {
      issueId: issue.id, supplyId: item.extraSupplyId, inventoryItemId: item.inventoryItemId, unit: item.issueUnitName,
      quantity: String(item.quantity), amount: item.lineAmount.toFixed(2), unitPrice: item.unitPrice?.toFixed(2) ?? null,
      costSource: item.costSource, inventoryCost: item.lineCost?.toFixed(4) ?? null,
    });
  }
  for (const event of cashEvents) record('drawer_cash_events', event.id, event.direction, event.occurredAt, event, { id: event.actorId, name: nameOf(event.actor) }, {
    amount: event.amount.toFixed(2), expenseId: event.expenseId, enteredAt: event.createdAt.toISOString(),
  });
  const records: Record<string, string[]> = {};
  for (const entry of evidence) (records[entry.source] ??= []).push(entry.id);

  rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    paper: true,
    templateVersion: DSR_TEMPLATE_VERSION, calculationPolicyVersion: DSR_CALCULATION_POLICY_VERSION, businessDate, branch, generatedAt: new Date().toISOString(),
    fingerprint: digest([DSR_CALCULATION_POLICY_VERSION, branch, evidence, rows, fields, blockers]),
    sources: { start: range.gte.toISOString(), end: range.lt.toISOString(), records },
    hasActivity, evidence,
    crewIds: attendance.map((record) => record.id), rows, fields, notes, blockers,
  };
}
