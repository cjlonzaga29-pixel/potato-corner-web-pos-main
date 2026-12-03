BEGIN;

CREATE TYPE "PosSalesChannel" AS ENUM ('pos', 'foodpanda', 'grab', 'other');
CREATE TYPE "ExpenseFunding" AS ENUM ('drawer', 'digital', 'outside_drawer');
CREATE TYPE "DrawerCashDirection" AS ENUM ('cash_in', 'cash_out');

ALTER TABLE "transactions" ADD COLUMN "client_occurred_at" TIMESTAMP(3), ADD COLUMN "sales_channel" "PosSalesChannel";
ALTER TABLE "expenses" ADD COLUMN "funding" "ExpenseFunding";

CREATE TABLE "drawer_cash_events" (
  "id" TEXT PRIMARY KEY,
  "branch_id" TEXT NOT NULL REFERENCES "branch_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "actor_id" TEXT NOT NULL REFERENCES "people"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "direction" "DrawerCashDirection" NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL CHECK ("amount" > 0),
  "expense_id" TEXT UNIQUE REFERENCES "expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) > 0),
  "occurred_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("expense_id" IS NULL OR "direction" = 'cash_out')
);
ALTER TABLE "drawer_cash_events" ENABLE ROW LEVEL SECURITY;
CREATE INDEX "drawer_cash_events_branch_id_occurred_at_idx" ON "drawer_cash_events" ("branch_id", "occurred_at");
CREATE INDEX "transactions_branch_client_occurred_idx" ON "transactions" ("branch_id", "client_occurred_at") WHERE "client_occurred_at" IS NOT NULL;

CREATE FUNCTION protect_drawer_cash_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Drawer cash events are immutable';
END;
$$;
CREATE TRIGGER drawer_cash_event_immutable BEFORE UPDATE OR DELETE ON "drawer_cash_events"
FOR EACH ROW EXECUTE FUNCTION protect_drawer_cash_event();

COMMIT;
