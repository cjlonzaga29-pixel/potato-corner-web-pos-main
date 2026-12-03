import { Prisma } from '@prisma/client';
import { DSR_STOCK_METRICS, type DsrRow } from '@potato-corner/shared';

type Values = Record<string, string | null>;

export function policyTotals(rows: DsrRow[], values: Values) {
  const groups = new Map<string, { label: string; parts: (string | null | undefined)[]; places: number }>();
  const add = (key: string, label: string, places: number, amount: string | null | undefined) => {
    const group = groups.get(key) ?? { label, parts: [], places };
    group.parts.push(amount);
    groups.set(key, group);
  };
  add('inventoryCost', 'Signed stock movement cost', 4, '0');
  add('supplyCost.free', 'Free supply inventory cost', 4, '0');
  add('supplyCost.paid', 'Paid supply inventory cost', 4, '0');
  for (const row of rows) {
    if (row.kind === 'stock') {
      add('inventoryCost', 'Signed stock movement cost', 4, values[`${row.id}.inventoryCost`]);
      for (const [key, label] of DSR_STOCK_METRICS) {
        if (key === 'inventoryCost') continue;
        add(`stockSubtotal.${row.section}.${row.unitId}.${key}`, `${row.section} · ${label} (${row.unit})`, 3, values[`${row.id}.${key}`]);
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
  return Object.fromEntries([...groups].map(([key, { label, parts, places }]) => [key, { label,
    value: parts.some((part) => part == null) ? null :
      parts.reduce<Prisma.Decimal>((total, part) => total.plus(part ?? 0), new Prisma.Decimal(0)).toFixed(places),
  }]));
}
