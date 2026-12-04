import { Prisma } from '@prisma/client';
import { DSR_STOCK_METRICS, type DsrRow } from '@potato-corner/shared';

type Values = Record<string, string | null>;

export function policyTotals(rows: DsrRow[], values: Values, knownAbsent: ReadonlySet<string> = new Set()) {
  const groups = new Map<string, { label: string; parts: (string | null | undefined)[]; places: number; hasInput: boolean }>();
  const add = (key: string, label: string, places: number, amount: string | null | undefined, absent = false) => {
    const group = groups.get(key) ?? { label, parts: [], places, hasInput: false };
    group.parts.push(absent ? '0' : amount);
    group.hasInput ||= !absent;
    groups.set(key, group);
  };
  for (const row of rows) {
    if (row.kind === 'stock' && row.unitId) {
      if (row.sourcePresent !== false) add('inventoryCost', 'Signed stock movement cost', 4, values[`${row.id}.inventoryCost`]);
      for (const [key, label] of DSR_STOCK_METRICS) {
        if (key === 'inventoryCost') continue;
        add(`stockSubtotal.${row.section}.${row.unitId}.${key}`, `${row.section} · ${label} (${row.unit})`, 3, values[`${row.id}.${key}`], knownAbsent.has(`${row.id}.${key}`));
      }
    }
    if (row.kind === 'expense' && row.expenseTypeId) {
      const type = row.expenseTypeId.startsWith('legacy.') ? 'legacy' : row.expenseTypeId.slice(0, 8);
      add(`expenseSubtotal.${row.expenseTypeId}`, `${row.name} (${type})`, 2, values[`${row.id}.amount`]);
    }
    if (row.kind === 'supply' && row.supplyKind) {
      add(`supplyCost.${row.supplyKind}`, `${row.supplyKind} supply inventory cost`, 4, values[`${row.id}.inventoryCost`]);
    }
    if (row.kind === 'sale') add(`salesSubtotal.${row.section}`, `${row.section} · gross product sales (PHP)`, 2, values[`${row.id}.amount`]);
  }
  return Object.fromEntries([...groups].map(([key, { label, parts, places, hasInput }]) => [key, { label,
    value: !hasInput || parts.some((part) => part == null) ? null :
      parts.reduce<Prisma.Decimal>((total, part) => total.plus(part ?? 0), new Prisma.Decimal(0)).toFixed(places),
  }]));
}
