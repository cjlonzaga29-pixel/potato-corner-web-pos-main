import { Prisma } from '@prisma/client';
import { DSR_STOCK_METRICS, type DsrField, type DsrRow, type DsrSection } from '@potato-corner/shared';
import { convertQuantity, UnitConversionError } from '../product-components/unit-conversion.util.js';

const Decimal = Prisma.Decimal;
const stockComponents = ['delivery', 'transferIn', 'transferOut', 'otherPullouts', 'salesUsage', 'supplyUsage', 'waste', 'adjustments', 'reversals', 'other'] as const;
type Component = (typeof stockComponents)[number];
const negative = new Set<Component>(['transferOut', 'otherPullouts', 'salesUsage', 'supplyUsage', 'waste']);
const signed = new Set<Component>(['adjustments', 'reversals', 'other']);
const reportInputs = new Set<string>(['begin', ...stockComponents]);

export const dsrMovementSelect = {
  id: true, inventoryItemId: true, inventoryItem: { select: { name: true, baseUnit: { select: { id: true, code: true } }, category: { select: { code: true } } } },
  unitId: true, unit: { select: { code: true } }, quantityChange: true, movementType: true, referenceType: true, referenceId: true,
  performedByUserId: true, performedByName: true, quantityBefore: true, quantityAfter: true, createdAt: true,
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

export function deriveStock(values: Record<string, string | null>, id: string) {
  const calculate = (key: string, parts: [string, number][]) => {
    const operands = parts.map(([field, sign]) => ({ value: values[`${id}.${field}`], sign }));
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
    SELECT DISTINCT ON (inventory_item_id) id FROM inventory_stock_movements
    WHERE branch_id = ${branch} AND created_at < ${boundary}::timestamp AND inventory_item_id IN (${Prisma.join(items)})
    ORDER BY inventory_item_id, created_at DESC, id DESC
  `);
  return tx.inventoryStockMovement.findMany({ where: { id: { in: ids.map(({ id }) => id) } }, orderBy: { id: 'asc' }, select: dsrMovementSelect });
}

export async function compileStock(tx: Prisma.TransactionClient, movements: Movement[], anchors: Movement[], sections: Map<string, DsrSection>) {
  const fields: Record<string, DsrField> = {};
  const rows: DsrRow[] = [];
  const blockers: string[] = [];
  const groups = group(movements, (row) => row.inventoryItemId);
  const opening = new Map(anchors.map((row) => [row.inventoryItemId, row]));
  const conversions = new Map<string, Prisma.Decimal>();
  for (const [itemId, records] of groups) {
    const first = records[0];
    if (!first) continue;
    const { name, baseUnit, category } = first.inventoryItem;
    const id = `stock.${itemId}.${baseUnit.id}`;
    const section = sections.get(category?.code ?? '') ?? 'UNMAPPED';
    rows.push({ id, section, name, unit: baseUnit.code, unitId: baseUnit.id, kind: 'stock' });
    const anchor = opening.get(itemId);
    const normalize = async (row: Movement) => {
      if (!row.unitId) throw new UnitConversionError('MISSING_LEDGER_UNIT', 'A ledger movement has no unit.');
      const key = `${itemId}.${row.unitId}`;
      let factor = conversions.get(key);
      if (!factor) {
        factor = await convertQuantity(1, row.unitId, baseUnit.id, itemId, tx);
        if (!factor.isPositive()) throw new UnitConversionError('INVALID_LEDGER_UNIT', 'A ledger conversion must be positive.');
        conversions.set(key, factor);
      }
      const before = row.quantityBefore.times(factor).toDecimalPlaces(3);
      const after = row.quantityAfter.times(factor).toDecimalPlaces(3);
      const consistent = row.quantityBefore.plus(row.quantityChange).eq(row.quantityAfter);
      return { row, before, after, delta: after.minus(before), consistent };
    };
    const totals = Object.fromEntries(stockComponents.map((key) => [key, new Decimal(0)])) as Record<Component, Prisma.Decimal>;
    let start: Prisma.Decimal | undefined;
    let end: Prisma.Decimal | undefined;
    let valid = true;
    try {
      const ledger = await Promise.all(records.map(normalize));
      const prior = anchor ? await normalize(anchor) : undefined;
      valid = prior?.consistent !== false;
      end = prior?.after;
      for (const batch of group(ledger, ({ row }) => row.createdAt.getTime()).values()) {
        const remaining = [...batch];
        while (remaining.length) {
          const previous = end;
          const possible = previous
            ? remaining.filter((entry) => entry.before.eq(previous))
            : remaining.length === 1 ? remaining : remaining.filter((entry) => !remaining.some((other) => other !== entry && other.after.eq(entry.before)));
          const next = possible.length === 1 ? possible[0] : null;
          if (!next) { valid = false; break; }
          remaining.splice(remaining.indexOf(next), 1);
          const key = component(next.row);
          const delta = negative.has(key) ? next.delta.negated() : next.delta;
          valid &&= next.consistent && (signed.has(key) || !delta.isNegative());
          start ??= next.before;
          end = next.after;
          totals[key] = totals[key].plus(delta);
        }
      }
    } catch (error) {
      if (!(error instanceof UnitConversionError)) throw error;
      valid = false;
    }
    const cost = records.reduce<Prisma.Decimal | null>((total, row) => {
      if (total == null || row.quantityChange.isZero()) return total;
      const amount = row.totalCost ?? row.unitCost?.times(row.quantityChange.abs());
      return amount == null ? null : total.plus(row.quantityChange.isNegative() ? amount.negated() : amount);
    }, new Decimal(0));
    const values: Record<string, string | null> = {
      [`${id}.begin`]: valid ? start?.toFixed(3) ?? null : null,
      [`${id}.inventoryCost`]: cost?.toFixed(4) ?? null,
      ...Object.fromEntries(stockComponents.map((key) => [`${id}.${key}`, valid ? totals[key].toFixed(3) : null])),
    };
    deriveStock(values, id);
    const derivedEnd = values[`${id}.ending`];
    if (!valid || !end || derivedEnd == null || !end.eq(derivedEnd)) {
      blockers.push(`Historical ledger for ${name} (${baseUnit.code}) cannot be reconciled. Check movement balances, order and units.`);
      for (const [key] of DSR_STOCK_METRICS) if (key !== 'inventoryCost') values[`${id}.${key}`] = null;
      values[`${id}.usage`] = null;
    }
    for (const [key, label] of [...DSR_STOCK_METRICS, ['usage', 'Usage']] as const) {
      const value = values[`${id}.${key}`] ?? null;
      fields[`${id}.${key}`] = { label: `${name} · ${label}`, value,
        edit: value !== null && reportInputs.has(key) ? 'quantity' : undefined,
        note: value !== null ? undefined : key === 'inventoryCost' ? 'Historical cost was not captured for every movement.' : 'The historical ledger could not be verified.' };
    }
  }
  return { fields, rows, blockers };
}
