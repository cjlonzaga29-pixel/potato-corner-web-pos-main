import type { InventoryStockMovementType } from '../constants/status.js';

export const MOVEMENT_TYPE_LABELS: Record<InventoryStockMovementType, string> = {
  RECEIVING: 'Delivery',
  ADJUSTMENT_IN: 'Adjustment (In)',
  ADJUSTMENT_OUT: 'Adjustment (Out)',
  WASTE: 'Waste',
  TRANSFER_IN: 'Transfer In',
  TRANSFER_OUT: 'Transfer Out',
  PHYSICAL_COUNT: 'Physical Count',
  SALE: 'Sales Usage',
  SALE_REVERSAL: 'Sale Reversal',
};

export const EXTRA_SUPPLY_MOVEMENT_REFERENCE = 'extra_supply_issue';

export function movementDisplayLabel(movement: { movement_type: string; reference_type?: string | null }): string {
  if (movement.movement_type === 'ADJUSTMENT_OUT' && movement.reference_type === EXTRA_SUPPLY_MOVEMENT_REFERENCE) {
    return 'Extra Supplies Usage';
  }
  return MOVEMENT_TYPE_LABELS[movement.movement_type as InventoryStockMovementType] ?? movement.movement_type;
}

export const SALES_USAGE_SCOPE = 'Sales Usage counts recorded sale deductions. Sale reversals, Extra Supplies Usage, waste, transfers, and adjustments are separate movements.';

export const INVENTORY_SUMMARY_SCOPE = 'Beginning Today is the opening balance for the current Manila day. Current Stock is live. Sales Usage counts recorded sale deductions.';
