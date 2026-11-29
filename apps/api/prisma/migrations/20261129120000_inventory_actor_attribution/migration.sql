BEGIN;

ALTER TABLE "inventory_stock_movements"
  ADD COLUMN "performed_by_name" TEXT,
  ADD COLUMN "performed_by_role" "Role",
  ADD COLUMN "processed_by" TEXT;

CREATE INDEX "inventory_stock_movements_branch_id_performed_by_user_id_cr_idx"
  ON "inventory_stock_movements"("branch_id", "performed_by_user_id", "created_at");

ALTER TABLE "inventory_cost_corrections"
  ADD COLUMN "corrected_by_name" TEXT,
  ADD COLUMN "corrected_by_role" "Role";

ALTER TABLE "inventory_approval_requests"
  ADD COLUMN "submitted_by_name" TEXT,
  ADD COLUMN "submitted_by_role" "Role",
  ADD COLUMN "reviewed_by_name" TEXT,
  ADD COLUMN "reviewed_by_role" "Role",
  ADD COLUMN "cancelled_by_name" TEXT,
  ADD COLUMN "cancelled_by_role" "Role";

ALTER TABLE "transactions"
  ADD COLUMN "cashier_name_snapshot" TEXT,
  ADD COLUMN "cashier_role_snapshot" "Role";

COMMIT;
