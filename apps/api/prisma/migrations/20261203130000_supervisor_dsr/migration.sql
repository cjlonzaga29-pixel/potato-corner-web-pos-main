BEGIN;

CREATE TABLE "dsr_reports" (
  "id" TEXT PRIMARY KEY,
  "branch_id" TEXT NOT NULL REFERENCES "branch_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "business_date" DATE NOT NULL,
  UNIQUE ("branch_id", "business_date")
);

CREATE TABLE "dsr_report_events" (
  "report_id" TEXT NOT NULL REFERENCES "dsr_reports"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL CHECK ("sequence" > 0),
  "version" INTEGER NOT NULL CHECK ("version" > 0),
  "kind" TEXT NOT NULL CHECK ("kind" IN ('baseline', 'correction', 'source-change', 'source-accepted', 'finalized', 'revision')),
  "actor_id" TEXT NOT NULL,
  "actor_name" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "payload" JSONB NOT NULL,
  PRIMARY KEY ("report_id", "sequence")
);

CREATE UNIQUE INDEX "dsr_one_finalization_per_version"
  ON "dsr_report_events" ("report_id", "version") WHERE "kind" = 'finalized';

-- Access is through the application database owner, not Supabase's public API.
ALTER TABLE "dsr_reports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dsr_report_events" ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION dsr_reject_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'DSR report events are immutable';
END;
$$;

CREATE TRIGGER dsr_immutable_events BEFORE UPDATE OR DELETE ON "dsr_report_events"
  FOR EACH ROW EXECUTE FUNCTION dsr_reject_event_mutation();

COMMIT;
