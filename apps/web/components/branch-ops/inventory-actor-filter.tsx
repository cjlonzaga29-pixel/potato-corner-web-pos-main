import { INVENTORY_STOCK_MOVEMENT_TYPE, ROLE_LABELS } from '@potato-corner/shared';
import { MOVEMENT_TYPE_LABELS } from '@/lib/inventory-movement-labels';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useInventoryMovementActors } from '@/hooks/queries/use-universal-inventory';

export function inventoryActorLabel(name?: string | null, role?: string | null) {
  if (!name) return 'Not recorded';
  const roleLabel = role ? (ROLE_LABELS[role as keyof typeof ROLE_LABELS] ?? role) : null;
  return roleLabel ? `${name} (${roleLabel})` : name;
}

export function InventoryActorFilter({ branchId, value, onChange }: {
  branchId: string | null | undefined;
  value: string;
  onChange: (value: string) => void;
}) {
  const { data, isError } = useInventoryMovementActors(branchId);
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label="Performed by" className="w-full sm:w-[200px]">
        <SelectValue placeholder="All actors" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All actors</SelectItem>
        {isError && <SelectItem value="unavailable" disabled>Could not load actors</SelectItem>}
        {data?.map((actor) => (
          <SelectItem key={actor.id} value={actor.id}>{inventoryActorLabel(actor.name, actor.role)}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}


export function InventoryActionFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label="Inventory action" className="w-full sm:w-[180px]">
        <SelectValue placeholder="All actions" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All actions</SelectItem>
        {Object.values(INVENTORY_STOCK_MOVEMENT_TYPE).map((action) => (
          <SelectItem key={action} value={action}>{MOVEMENT_TYPE_LABELS[action]}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
