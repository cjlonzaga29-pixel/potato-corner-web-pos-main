BEGIN;

ALTER TABLE "dsr_report_events" DROP CONSTRAINT "dsr_report_events_kind_check";
ALTER TABLE "dsr_report_events" ADD CONSTRAINT "dsr_report_events_kind_check"
  CHECK ("kind" IN ('baseline', 'correction', 'source-change', 'source-accepted', 'finalized', 'revision', 'row-change'));

COMMIT;
