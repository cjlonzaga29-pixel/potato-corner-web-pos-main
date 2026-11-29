import type { ReactNode } from 'react';
import type { InventoryStockMovementResponse } from '@potato-corner/shared';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { inventoryActorLabel } from '@/components/branch-ops/inventory-actor-filter';
import { movementDisplayLabel } from '@/lib/inventory-movement-labels';
import { formatDateTime } from '@/lib/utils';

export function InventoryMovementDetail({ movement, onClose, requestBasePath }: {
  movement: InventoryStockMovementResponse | null;
  onClose: () => void;
  requestBasePath?: string;
}) {
  if (!movement) return null;
  const unit = movement.unit_code ?? '';
  const fields: [string, ReactNode][] = [
    ['Item', movement.inventory_item_name],
    ['Date and time', formatDateTime(movement.created_at)],
    ['Quantity change', `${movement.quantity_change} ${unit}`],
    ['Before / After', `${movement.quantity_before} → ${movement.quantity_after} ${unit}`],
    ['Entered quantity', movement.entered_quantity == null ? null : `${movement.entered_quantity} ${movement.entered_unit_code ?? ''}`],
    ['Performed by', inventoryActorLabel(movement.performed_by_name, movement.performed_by_role)],
    ['Processed by', movement.processed_by === 'inventory_deduction_worker' ? 'Inventory deduction worker' : null],
    ['Approved by', movement.linked_request_id ? inventoryActorLabel(movement.reviewed_by_name, movement.reviewed_by_role) : null],
    ['PIN-verified staff', movement.pin_verified_at ? movement.responsible_staff_name : null],
    ['Staff involved', movement.staff_involved_name],
    ['Transfer source', movement.transfer_source],
    ['Transfer destination', movement.transfer_destination],
    ['Transfer reference', movement.reference_type === 'transfer' ? movement.reference_id : null],
    ['Approval request', requestBasePath && movement.linked_request_id ? (
      <a className="text-primary underline" href={`${requestBasePath}/inventory/stock-history?tab=requests&request_id=${movement.linked_request_id}`}>
        View approval request
      </a>
    ) : movement.linked_request_id],
    ['Notes', movement.notes],
  ];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined} className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>{movementDisplayLabel(movement)}</DialogTitle></DialogHeader>
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          {fields.filter(([, value]) => value != null).map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="font-medium">{label}</dt>
              <dd className="break-words text-muted-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
