BEGIN;

ALTER TABLE "payroll_policies"
  ADD COLUMN "effective_from" DATE,
  ADD COLUMN "regular_shift_minutes" INTEGER,
  ADD COLUMN "default_overtime_rate" DECIMAL(12,2),
  ADD COLUMN "night_policy" JSONB,
  ADD COLUMN "rest_day_policy" JSONB;

ALTER TABLE "employee_pay_rates" ADD COLUMN "overtime_rate" DECIMAL(12,2);

ALTER TABLE "payroll_runs"
  ADD COLUMN "employee_id" TEXT REFERENCES "people"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN "branch_name_snapshot" TEXT;

ALTER TABLE "payroll_issue_resolutions"
  ADD COLUMN "decision" TEXT,
  ADD COLUMN "source_fingerprint" VARCHAR(64),
  ADD COLUMN "approved_ms" BIGINT;

DROP INDEX "payroll_runs_one_draft_per_period";
DROP INDEX "payroll_runs_one_finalized_per_period";

CREATE UNIQUE INDEX "payroll_runs_one_draft_per_period"
  ON "payroll_runs" ("branch_id", "period_start", "period_end")
  WHERE "status" = 'draft' AND "employee_id" IS NULL;
CREATE UNIQUE INDEX "payroll_runs_one_finalized_per_period"
  ON "payroll_runs" ("branch_id", "period_start", "period_end")
  WHERE "status" = 'finalized' AND "employee_id" IS NULL;
CREATE UNIQUE INDEX "payroll_runs_employee_draft_per_period"
  ON "payroll_runs" ("branch_id", "employee_id", "period_start", "period_end")
  WHERE "status" = 'draft' AND "employee_id" IS NOT NULL;
CREATE UNIQUE INDEX "payroll_runs_employee_finalized_per_period"
  ON "payroll_runs" ("branch_id", "employee_id", "period_start", "period_end")
  WHERE "status" = 'finalized' AND "employee_id" IS NOT NULL;

CREATE TABLE "payroll_rest_schedules" (
  "id" TEXT PRIMARY KEY,
  "branch_id" TEXT NOT NULL REFERENCES "branch_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "employee_id" TEXT NOT NULL REFERENCES "people"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "effective_from" DATE NOT NULL,
  "weekdays" INTEGER[] NOT NULL,
  "reason" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("branch_id", "employee_id", "effective_from")
);

CREATE TABLE "payroll_rest_requests" (
  "id" TEXT PRIMARY KEY,
  "branch_id" TEXT NOT NULL REFERENCES "branch_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "changes" JSONB NOT NULL,
  "first_date" DATE NOT NULL,
  "last_date" DATE NOT NULL,
  "reason" TEXT NOT NULL,
  "requested_by" TEXT NOT NULL,
  "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decision" TEXT CHECK ("decision" IN ('approve', 'reject')),
  "decided_by" TEXT,
  "decided_at" TIMESTAMP(3),
  "decision_reason" TEXT
);
CREATE INDEX "payroll_rest_requests_branch_id_requested_at_idx" ON "payroll_rest_requests" ("branch_id", "requested_at");

COMMIT;
