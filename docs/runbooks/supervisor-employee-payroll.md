# Supervisor employee payroll

The working page is Supervisor > Payroll. Select the branch and cutoff, open Payroll Settings to configure the branch, and review an employee in the calendar. Payroll Reports opens the assigned branch ledger for a Supervisor. Admin > Reports > Payroll opens the read-only consolidated ledger with a branch filter.

## Setup and calculation

- Start the first effective policy on a cutoff boundary. The existing regular shift setting is offered when entering the first policy. Choose the workday length, cutoff, timezone, and break treatment. Subsequent policy changes start on a future boundary shared by the outgoing and incoming cutoff schedules. The effective workflow keeps the branch timezone consistent across cutoffs.
- Set an effective regular rate for each employee. An effective employee rate can include an OT rate. The explicit branch hourly OT rate is the fallback. A missing rate blocks the affected calculations. The legacy branch work-hours configuration remains the attendance fallback before the first effective policy.
- Record employee rest weekdays and their effective date. An empty weekday selection explicitly means no recurring rest days. Use a dated exception, an employee swap, or a reciprocal exchange to correct particular dates. Approvals and rejections require reasons. The request records the original and proposed schedule and the authenticated decision makers. A two-employee exchange applies together.
- Assign the shift and its daily regular cap to its clock-in date in the branch timezone, including overnight shifts that cross a cutoff. Combine multiple shifts that started that day. Apply time chronologically to the regular cap and then to computed OT. Monetary rates apply to the actual local segment date across midnight. Overlapping attendance, open shifts, and invalid breaks require correction.
- Worked duration excludes all breaks. Regular and OT pay use the explicit paid-break policy, so paid break time can contribute to payable duration. The first configured allowance of each shift's recorded breaks is paid where a limit applies. Exact break intervals are required when a legacy unpositioned unpaid break could affect night differential.
- Approve all computed OT or an exact whole-minute portion, or reject OT with a reason. Full approval retains any sub-minute precision. A partial approval pays the earliest approved portion of the computed OT. The actual worked duration remains visible. Rest-day work keeps the work record and needs an approved swap or a decision to pay it using the configured rest policy. Rejected rest-day work stays unresolved.
- Choose whether night differential applies, the local eligible window, its percentage, and its regular-rate or applied-rate base. Choose the extra regular and OT rest percentages and whether night pay includes the rest premium. No statutory percentage, night window, rest schedule, or OT rate is supplied by the employee workflow.
- Money uses integer centavos and millisecond durations. Regular and approved OT pay round half-up per effective hourly-rate row. Rest and night premiums round half-up per employee and cutoff. Authorized adjustments apply after those components. Statutory taxes, contributions, holiday premiums, leave conversion, and 13th-month pay remain outside this calculation.
- Finalize & Create Payslip requires a current, valid preview. Retrying the same employee run with its original fingerprint returns the existing snapshot. Download and Print work from that saved snapshot. Mark as paid records an existing payment independently. Use Start revision to issue a superseding snapshot. The report total includes current finalized rows and excludes drafts and superseded rows.

## Rollout and rollback

1. Rehearse the migration on a disposable copy before any rollout. Run `pnpm exec tsx scripts/payroll-migration-rehearsal.ts` from `apps/api` for a synthetic populated rehearsal. It starts a new loopback PostgreSQL cluster, applies the pre-change migrations, populates legacy records, applies the new migration, and compares the rows.
2. Back up the target database through the approved release process. Deploy the additive migration before the new Prisma API and web build. Bring all API instances to the new version before entering any effective workflow data. Old API clients may encounter the new workflow through legacy paths during a mixed-version rollout. Keep employee finalization paused until the new API and web are both serving.
3. Verify a test branch through Settings, a calendar review, a finalized snapshot, the worker PDF, and both report views. Enable real branch operation only after supervisors supply the effective contract settings and rates.
4. Before any employee-scoped rows or effective settings exist, the old binaries can run on the additive schema. Once the new workflow has records, keep an API version that understands scoped runs and preserve its snapshots, approvals, and claims. Reinstating the old unique indexes requires a data migration or recovery plan because multiple employee rows per cutoff are valid. Do not drop the new records as a rollback shortcut.

## Local evidence

- Real PostgreSQL coverage lives in `apps/api/src/modules/payroll/payroll.integration.test.ts`. Use the workspace embedded PostgreSQL wrapper with a disposable database.
- The reusable browser driver lives in `tests/e2e/manual/payroll/browser.mjs`. It uses the existing P62 stack's loopback guards and seeded accounts. Run it with built API/web and service worker serving on an isolated local stack. Set `P62_OUT` to the evidence directory.
- Inspect the browser-generated print PDF and worker-generated payslip PDF separately. Physical printing requires a printer.

## Verification attempts

- The migration rehearsal passed against a populated PostgreSQL 18 cluster on loopback. The pre-existing payroll run, line, claim, attendance, policy, and rate matched before and after the migration.
- The first full API invocation lacked the isolated fixture environment and did not collect the configuration-dependent suites. One follow-up failed to launch Vitest because Windows shell quoting split the wrapped command. The direct fixture invocation reached the real integration tests.
- The first affected API run reported 315 passed and two failures. Legacy attendance corrections had begun copying break intervals into records that historically stored a break total. The fix retained the legacy request behavior and kept exact intervals for the new payroll correction form. The other failure came from putting repeated PDF renders, HTTP startup, and multiple revision operations inside one test. The worker refusal and retry now have their own test. The recheck passed 318 tests.
- The initial production API build completed. The initial web build compiled and generated its service worker, then failed on three non-null assertions and two JSX escapes. Those lint findings were corrected.

## Browser evidence

The built API and web ran against the disposable loopback stack with the service worker controlling the supervisor and administrator pages. The driver checked desktop, short desktop, tablet, and phone viewports. It verified keyboard opening and focus return, both a cancelled and a saved attendance correction, OT and rest-day approvals, the finalized payslip, reopening it from the roster, matching Supervisor and Admin report totals, and branch switching without displaying the prior branch?s payroll.

Playwright's pinned browser binary was absent. The driver accepts `PAYROLL_CHROMIUM_EXECUTABLE` for an installed Chromium. Earlier launches exposed assumptions about the default branch label and the rest schedule selector. The driver now reads the fixture branch and uses the rendered form control. The first start of the final web build found the older IPv6 loopback listener still bound. The verified test listener was stopped and the final production browser run passed.

The worker-generated PDF and Chromium print PDF each contained one page, showed the same synthetic ₱887.50 total, and had no app navigation or clipped total. Both pages were rasterized and visually inspected. The test exercised the Print button and Chromium print rendering. The operating-system print dialog and physical printing were outside the run.

- [Calendar screenshots](supervisor-payroll-evidence/)
- [Worker payslip PDF](supervisor-payroll-evidence/payroll-payslip.pdf)
- [Chromium print PDF](supervisor-payroll-evidence/payroll-print.pdf)

## Full-suite results

| Check | Result |
| --- | --- |
| Configured API run, 238 suites | 3,910 passed, seven failed, 18 skipped. All 17 payroll integration tests in that run passed. |
| Web run, 196 suites | 1,849 passed and one source-level print assertion failed. The formatter had reordered a pre-existing dialog class string. The class string was restored while keeping the added wide variant. |
| Shared tests | 83 passed. |
| API lint | Zero errors, 425 warnings. |
| Web lint | Zero errors, five warnings. |
| Shared lint | Passed. |
| API, web and shared typechecks | Passed. |
| API and web production builds | Passed. The web build generated the service worker. |
| Isolated API rerun | 106 passed across six suites, including all three suites that failed in the concurrent run and 18 payroll integration tests. |
| Focused web rerun | 42 passed, including the shared print guard and payroll component tests. |

The configured API run was limited to four Vitest workers. An existing product deletion setup hook timed out. Two existing P59 PDF-report suites received HTTP 503 responses and subsequent cases hit missing PDF headers or fixture row counts. The isolated rerun used one worker with the original deadlines and limits. All three suites passed in isolation.

The final payroll API checks exercised missing effective configuration and rates, paid and unpaid breaks, multiple shifts, overtime across a cutoff, explicit night and rest premium interactions, stale approvals, concurrent finalization, report revisions, PDF retry, and preservation after permanent employee deletion. A loopback HTTP request also verified that a forged requester in the body could not replace the authenticated supervisor.

The implementation revision verified by the focused suites is `072dc0846de049c02b48a77f6ec113bf70c35006`. The final documentation commit adds the handoff and evidence.
