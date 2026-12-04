import { Prisma, type MovementType } from '@prisma/client';
import { DSR_STOCK_METRICS, type DsrField, type DsrRow, type DsrSection } from '@potato-corner/shared';
import { convertQuantity, UnitConversionError } from '../product-components/unit-conversion.util.js';

const Decimal = Prisma.Decimal;
const stockComponents = ['delivery', 'transferIn', 'transferOut', 'otherPullouts', 'salesUsage', 'supplyUsage', 'waste', 'adjustments', 'reversals', 'other'] as const;
type Component = (typeof stockComponents)[number];
const negative = new Set<Component>(['transferOut', 'otherPullouts', 'salesUsage', 'supplyUsage', 'waste']);
const reportInputs = new Set<string>(['begin', ...stockComponents]);

export function stockFields(row: DsrRow): Record<string, DsrField> {
  return Object.fromEntries([...DSR_STOCK_METRICS, ['usage', 'Usage'], ['price', 'Historical unit cost'], ['amount', 'Net movement cost']].map(([key, label]) => [
    `${row.id}.${key}`, { label: `${row.name} / ${label}`, value: null,
      edit: reportInputs.has(key) ? 'quantity' : key === 'price' || key === 'amount' ? 'money' : undefined },
  ]));
}

export const dsrMovementSelect = {
  id: true, inventoryItemId: true, inventoryItem: { select: { name: true, baseUnit: { select: { id: true, code: true } }, category: { select: { code: true, name: true } }, identityMappings: {
    where: { mappingStatus: { in: ['AUTO_MATCHED', 'MANUALLY_MATCHED'] } },
    select: { legacyIngredient: { select: { branchId: true, category: true } } },
  } } },
  unitId: true, unit: { select: { code: true } }, quantityChange: true, movementType: true, referenceType: true, referenceId: true,
  performedByUserId: true, performedByName: true, processedBy: true, quantityBefore: true, quantityAfter: true, createdAt: true,
  unitCost: true, totalCost: true, enteredQuantity: true, enteredUnitId: true,
} as const satisfies Prisma.InventoryStockMovementSelect;

type Movement = Prisma.InventoryStockMovementGetPayload<{ select: typeof dsrMovementSelect }>;

function group<T, K>(rows: T[], key: (row: T) => K) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const id = key(row);
    const existing = groups.get(id);
    if (existing) existing.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function component(row: Movement): Component {
  switch (row.movementType) {
    case 'RECEIVING': return 'delivery';
    case 'TRANSFER_IN': return 'transferIn';
    case 'TRANSFER_OUT': return 'transferOut';
    case 'SALE': return 'salesUsage';
    case 'SALE_REVERSAL': return 'reversals';
    case 'WASTE': return 'waste';
    case 'ADJUSTMENT_OUT':
      if (row.referenceId && row.referenceType === 'extra_supply_issue') return 'supplyUsage';
      if (row.referenceId && ['stock_return', 'stock_removal'].includes(row.referenceType ?? '')) return 'otherPullouts';
      return 'adjustments';
    case 'ADJUSTMENT_IN':
    case 'PHYSICAL_COUNT': return 'adjustments';
    default: return 'other';
  }
}

export function deriveStock(values: Record<string, string | null>, id: string, knownAbsent: ReadonlySet<string> = new Set(), overrides: Record<string, string | null> = {}) {
  const calculate = (key: string, parts: [string, number][]) => {
    const operands = parts.map(([field, sign]) => {
      const key = `${id}.${field}`;
      return { value: Object.hasOwn(overrides, key) ? overrides[key] : values[key] ?? (knownAbsent.has(key) ? '0' : null), sign };
    });
    values[`${id}.${key}`] = operands.some(({ value }) => value == null) ? null : operands.reduce(
      (total, { value, sign }) => total.plus(new Decimal(value ?? '0').times(sign)), new Decimal(0)).toFixed(3);
  };
  calculate('pullout', [['transferOut', 1], ['otherPullouts', 1]]);
  calculate('total', [['begin', 1], ['delivery', 1], ['transferIn', 1], ['pullout', -1]]);
  calculate('usage', [['salesUsage', 1], ['supplyUsage', 1]]);
  calculate('ending', [['total', 1], ['usage', -1], ['waste', -1], ['adjustments', 1], ['reversals', 1], ['other', 1]]);
}

export async function readStockAnchors(tx: Prisma.TransactionClient, branch: string, before: Date, movements: Movement[]) {
  const items = [...new Set(movements.map((row) => row.inventoryItemId))];
  if (!items.length) return [];
  const boundary = before.toISOString().slice(0, -1);
  const ids = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH latest AS (
      SELECT inventory_item_id, MAX(created_at) AS time FROM inventory_stock_movements
      WHERE branch_id = ${branch} AND created_at < ${boundary}::timestamp AND inventory_item_id IN (${Prisma.join(items)})
      GROUP BY inventory_item_id
    )
    SELECT m.id FROM inventory_stock_movements m JOIN latest ON latest.inventory_item_id = m.inventory_item_id AND latest.time = m.created_at
    WHERE m.branch_id = ${branch}
  `);
  return tx.inventoryStockMovement.findMany({ where: { id: { in: ids.map(({ id }) => id) } }, orderBy: { id: 'asc' }, select: dsrMovementSelect });
}

type LedgerEntry = {
  at: number;
  component: Component;
  balance: { before: Prisma.Decimal; after: Prisma.Decimal } | null;
  quantity: Prisma.Decimal | null;
  cost: Prisma.Decimal | null;
  unitCost: Prisma.Decimal | null;
};

function balanceBatch(entries: LedgerEntry[], opening?: Prisma.Decimal) {
  // A posting timestamp can be shared by a whole transaction. Reconstruct its
  // endpoints from balance edges, so zero changes and repeated balances are valid.
  const balances = new Map<string, { net: number; adjacent: Set<string> }>();
  const node = (key: string) => {
    let entry = balances.get(key);
    if (!entry) {
      entry = { net: 0, adjacent: new Set() };
      balances.set(key, entry);
    }
    return entry;
  };
  for (const { balance } of entries) {
    if (!balance) return null;
    const from = balance.before.toString();
    const to = balance.after.toString();
    node(from).net++;
    node(from).adjacent.add(to);
    node(to).net--;
    node(to).adjacent.add(from);
  }
  const starts = [...balances].filter(([, { net }]) => net === 1);
  const ends = [...balances].filter(([, { net }]) => net === -1);
  const balanced = starts.length === 0 && ends.length === 0;
  if ([...balances.values()].some(({ net }) => Math.abs(net) > 1) ||
      (!balanced && (starts.length !== 1 || ends.length !== 1))) return null;
  const start = starts[0]?.[0] ?? opening?.toString() ?? (balances.size === 1 ? balances.keys().next().value : undefined);
  if (start === undefined || (opening && !opening.eq(start))) return null;
  const visited = new Set([start]);
  for (const key of visited) {
    for (const adjacent of balances.get(key)?.adjacent ?? []) visited.add(adjacent);
  }
  if (!balances.has(start) || visited.size !== balances.size) return null;
  return { before: new Decimal(start), after: new Decimal(ends[0]?.[0] ?? start) };
}

function compileLedger(row: DsrRow, entries: LedgerEntry[], anchors: LedgerEntry[]) {
  const fields = stockFields(row);
  const values: Record<string, string | null> = {};
  const knownAbsent = new Set<string>();
  const grouped = group(entries, (entry) => entry.component);
  for (const key of stockComponents) {
    const field = row.id + '.' + key;
    const records = grouped.get(key);
    if (!records) knownAbsent.add(field);
    values[field] = records && records.every(({ quantity }) => quantity != null)
      ? records.reduce((total, { quantity }) => total.plus(quantity ?? 0), new Decimal(0)).toFixed(3) : null;
  }

  let opening: Prisma.Decimal | undefined;
  let closing = anchors.length ? balanceBatch(anchors)?.after : undefined;
  let reconciled = !anchors.length || closing != null;
  for (const batch of group(entries, (entry) => entry.at).values()) {
    if (!reconciled) break;
    const boundary = balanceBatch(batch, closing);
    if (!boundary) {
      reconciled = false;
      break;
    }
    opening ??= boundary.before;
    closing = boundary.after;
  }
  // Keep posted component quantities even where inconsistent balances prevent
  // an opening/closing claim. A blank beginning prevents a derived ending.
  values[row.id + '.begin'] = opening?.toFixed(3) ?? null;
  deriveStock(values, row.id, knownAbsent);
  const ending = row.id + '.ending';
  const calculated = values[ending];
  if (!reconciled || calculated == null || !closing?.eq(calculated)) {
    reconciled = false;
    values[ending] = null;
    // A beginning recorded before an internal gap cannot produce a closing balance.
    const metadata = fields[ending];
    if (metadata) metadata.unreconciled = true;
  }
  if (knownAbsent.has(row.id + '.transferOut') && knownAbsent.has(row.id + '.otherPullouts')) {
    knownAbsent.add(row.id + '.pullout');
    values[row.id + '.pullout'] = null;
  }
  if (knownAbsent.has(row.id + '.salesUsage') && knownAbsent.has(row.id + '.supplyUsage')) {
    knownAbsent.add(row.id + '.usage');
    values[row.id + '.usage'] = null;
  }
  const cost = entries.every((entry) => entry.cost != null)
    ? entries.reduce((total, entry) => total.plus(entry.cost ?? 0), new Decimal(0)) : null;
  const unitCost = entries[0]?.unitCost;
  values[row.id + '.inventoryCost'] = cost?.toFixed(4) ?? null;
  values[row.id + '.price'] = unitCost && entries.every((entry) => entry.unitCost?.eq(unitCost))
    ? unitCost.toFixed(4) : null;
  values[row.id + '.amount'] = cost?.toFixed(2) ?? null;
  for (const [field, metadata] of Object.entries(fields)) {
    const key = field.slice(row.id.length + 1);
    metadata.value = values[field] ?? null;
    if (knownAbsent.has(field)) metadata.knownAbsent = true;
    if (grouped.has(key as Component) || key === 'inventoryCost') metadata.sourcePresent = true;
  }
  return { fields, reconciled };
}

export async function compileStock(
  tx: Prisma.TransactionClient, movements: Movement[], anchors: Movement[],
  sectionFor: (item: Movement['inventoryItem']) => DsrSection | 'UNMAPPED',
) {
  const fields: Record<string, DsrField> = {};
  const rows: DsrRow[] = [];
  const blockers: string[] = [];
  const opening = group(anchors, (row) => row.inventoryItemId);
  for (const [itemId, records] of group(movements, (row) => row.inventoryItemId)) {
    const first = records[0];
    if (!first) continue;
    const { name, baseUnit } = first.inventoryItem;
    const row: DsrRow = { id: `stock.${itemId}.${baseUnit.id}`, section: sectionFor(first.inventoryItem),
      name, unit: baseUnit.code, unitId: baseUnit.id, kind: 'stock', sourcePresent: true };
    const factors = new Map<string, Promise<Prisma.Decimal>>();
    const normalize = async (movement: Movement): Promise<LedgerEntry> => {
      const key = component(movement);
      const delta = movement.quantityChange;
      const amount = movement.totalCost ?? movement.unitCost?.times(delta.abs());
      const entry: LedgerEntry = { at: movement.createdAt.getTime(), component: key, balance: null, quantity: null,
        cost: amount?.times(delta.isNegative() ? -1 : 1) ?? (delta.isZero() ? new Decimal(0) : null), unitCost: null };
      if (!movement.unitId) return entry;
      let conversion = factors.get(movement.unitId);
      if (!conversion) {
        conversion = convertQuantity(1, movement.unitId, baseUnit.id, itemId, tx);
        factors.set(movement.unitId, conversion);
      }
      try {
        const factor = await conversion;
        if (!factor.isFinite() || !factor.gt(0)) return entry;
        const before = movement.quantityBefore.times(factor);
        const after = movement.quantityAfter.times(factor);
        const quantity = delta.times(factor);
        const directionValid = negative.has(key) || movement.movementType === 'ADJUSTMENT_OUT' ? quantity.lte(0)
          : key === 'delivery' || key === 'transferIn' || key === 'reversals' || movement.movementType === 'ADJUSTMENT_IN'
            ? quantity.gte(0) : true;
        if (!directionValid) return entry;
        entry.quantity = negative.has(key) ? quantity.negated() : quantity;
        entry.unitCost = movement.unitCost?.div(factor) ?? null;
        if (movement.quantityBefore.plus(delta).eq(movement.quantityAfter) && before.gte(0) && after.gte(0)) {
          const balance = { before: before.toDecimalPlaces(3), after: after.toDecimalPlaces(3) };
          const change = balance.after.minus(balance.before);
          entry.balance = balance;
          entry.quantity = negative.has(key) ? change.negated() : change;
        }
      } catch (error) {
        if (!(error instanceof UnitConversionError)) throw error;
      }
      return entry;
    };
    const entries = await Promise.all(records.map(normalize));
    const prior = await Promise.all((opening.get(itemId) ?? []).map(normalize));
    const stock = compileLedger(row, entries, prior);
    Object.assign(fields, stock.fields);
    if (!stock.reconciled) blockers.push(`Historical ledger for ${name} (${baseUnit.code}) cannot be reconciled.`);
    rows.push(row);
  }
  return { fields, rows, blockers };
}

type LegacyMovement = {
  createdAt: Date;
  movementType: MovementType;
  quantityBefore: Prisma.Decimal;
  quantityAfter: Prisma.Decimal;
  quantityChange: Prisma.Decimal;
};

const legacyComponents = {
  stock_in: 'delivery', sale_deduction: 'salesUsage', transfer_in: 'transferIn', transfer_out: 'transferOut',
  manual_adjustment: 'adjustments', physical_count: 'adjustments', waste: 'waste',
} as const satisfies Record<MovementType, Component>;

export function compileLegacyStock(row: DsrRow, records: LegacyMovement[]) {
  const entries = records.map((movement): LedgerEntry => {
    const component = legacyComponents[movement.movementType];
    const delta = movement.quantityChange;
    const reversal = component === 'salesUsage' && delta.gt(0);
    const quantity = negative.has(component) && !reversal ? delta.negated() : delta;
    const valid = negative.has(component) || component === 'delivery' || component === 'transferIn' ? quantity.gte(0) : true;
    return { at: movement.createdAt.getTime(), component: reversal ? 'reversals' : component, quantity: valid ? quantity : null,
      balance: valid && movement.quantityBefore.plus(delta).eq(movement.quantityAfter)
        ? { before: movement.quantityBefore, after: movement.quantityAfter } : null, cost: null, unitCost: null };
  });
  // Legacy rows already record the before/after running balance in the ingredient unit.
  return compileLedger(row, entries, []).fields;
}
