# Daily Sales Report inventory wording

The owner's paper reference is Particulars, Unit, Beginning, Delivery, Pullout, Total, Ending, Usage, Unit Price, and Amount. The tables below identify which existing values support that wording. The DSR title and sales-only usage follow [P59](pos-perf-p59-reports-and-ui-cleanup.md#5-dsr-wording).

| Where | Before → after | Existing source |
|---|---|---|
| Supervisor Inventory | Stock Used Today (Sales) → Sales Usage Today | `consumed_today` counts recorded sales deductions. The balance beside it is live on-hand. |
| Stock In | Purchase Quantity / Purchase Unit → Delivery Quantity / Delivery Unit | The quantity and unit entered from the receipt. The existing conversion records the movement in inventory units. |
| Adjust, Waste, Physical Count, Transfer | Clarified the operation descriptions | Signed manual correction, unusable stock write-off, physical quantity and variance submitted for review, and the paired source and destination transfer movements, respectively. |
| Stock History, Movements, and Inventory Movement reports | Stock In or Deliveries / Received → Delivery; Sale → Sales Usage; Extra Supply Issue or Adjustment (Out) → Extra Supplies Usage for identified issues; Transfer (In/Out) → Transfer In/Out | Delivery is `RECEIVING`. Sales Usage is `SALE`. Extra Supplies Usage is `ADJUSTMENT_OUT` with `reference_type=extra_supply_issue`. Other adjustment-out rows, waste, transfers, and sale reversals have their own labels. |
| History, Movements, and Inventory Movement reports and exports | Change or Quantity → Quantity Change; Before/After → Balance Before/After; Purchase Qty/Unit → Entered Quantity / Unit | Ledger delta and before/after balances describe one movement. Entered quantity and unit are the recorded input where available, including on waste rows. |
| Supervisor/Branch Inventory Movement and Admin Inventory Movement | Item/Ingredient → Particulars; Type → Movement; receiving KPI → Delivery Movements | Inventory item name, classified movement, and count of `RECEIVING` ledger rows. The Supervisor KPI covers the date range and the Admin KPI covers the displayed page. |
| Inventory Movement CSV and PDF | Ingredient → Particulars; raw Type → readable Movement; raw enum retained under `_Movement Code` in CSV | The same row label used on the screens, with the original enum and reference fields available for CSV audits. CSV consumers using the previous Type header should read `_Movement Code` for that value. |
| Supervisor/Branch Stock Used Summary and its CSV/PDF | Ingredient → Particulars; Stock Used → Sales Usage; Stock Used Value → Sales Usage Cost | Gross recorded sale deductions per item and branch in the date range. Exports retain the movement-time inventory cost where captured and the CSV identifies rows with unknown-cost movements. |
| Admin Inventory Analytics | Top Stock Used → Top Items by Sales Usage; Inventory Adjustments → Movement Counts by Recorded Type | The top-item table uses `SALE` deductions. The breakdown still counts the fetched movement page by stored type. Its Adjustment (Out) count includes Extra Supplies Usage. |
| Admin Inventory Summary desktop, mobile, CSV, and PDF | Ingredient/Packaging → Particulars; Beginning Stock → Beginning Today (Beg. Today in files); Remaining → Current Stock; Stock Used → Sales Usage | Beginning Today is live on-hand less the net of all movements in the current Manila day. Current Stock is live on-hand. Today's and this month's usage each count `SALE` deductions for that Manila period. Existing native units, KG conversions and count-dimension grouping apply. |
| Supervisor/Branch and Admin Daily Sales Report | Daily Sales Report (DSR) continues to use P59 wording | The Supervisor view is transaction-level and the Admin view summarizes branches and days. Both show recorded sales figures and retain their existing export scope. |
| Branch inventory and history paths | Receiving → Deliveries in the supervisor-managed inventory notice | Branch-only views continue to show the existing access notice. |

Operational forms retain Stock In, Adjust Stock, Record Waste, Physical Count, and Transfer Stock. The live list keeps Item, Current Stock, Reserved, and Available. Audit screens keep per-movement balances and actor attribution. Product and Employee remain wherever a product or employee is the report subject. Unit Cost, Total Cost and Sales Usage Cost are inventory valuation. Sales totals and amounts are transaction values. Inventory Summary's Total rows continue to sum the existing converted KG or count quantities in each column.

The existing Adjustment (Out) action filter uses the stored movement type, so its results include Extra Supplies Usage. The rows identify those issues individually. The category-based Stock History filters continue to use their existing scopes.

## Paper fields that need a decision or additional data

- **Pullout** needs an owner definition. Confirm which event qualifies and whether interbranch Transfer Out is included. Transfer In and Transfer Out remain distinct and retain their current totals.
- **Beginning and Ending for a selected historical period** need verified period-boundary balances. Inventory Summary provides today's derived opening and current live stock. Per-event ledger balances do not provide a verified closing snapshot for every item in a period.
- **Paper Total** needs an agreed formula that specifies which ledger movements it includes. No paper Total or all-usage aggregate was introduced.
- **Unit Price and Amount** on the paper inventory section need a confirmed price basis before mapping them to the app. Existing inventory reports expose cost. A missing conversion remains a dash and a missing cost remains unavailable under the current report rules.

The reports use their downloadable PDFs as print layouts. The DSR's separate transaction-detail PDF remains the transaction report, and the existing receipts keep their own print workflow.

## PostgreSQL verification

On 2026-12-03, the three P59 files that could not start in the earlier run were verified at implementation SHA `869342065deb886d8f11f232f94732c44f7ead85`. The earlier log showed a connection refusal at the local fixture port during setup.

The rerun used a fresh disposable embedded PostgreSQL 18 cluster bound to loopback, with generated test signing and encryption material and no inherited application credentials. The repository runner set `DATABASE_URL`, `DIRECT_URL`, and `TEST_DATABASE_URL` to the new cluster, ran `npx prisma migrate deploy`, and stopped Postgres after the test process exited. CI and offline npm mode were enabled. The command below ran from `apps/api` with the repository's existing Vitest deadlines and serial file execution.

```powershell
node node_modules/tsx/dist/cli.mjs scripts/with-test-postgres.ts "node node_modules/vitest/vitest.mjs run --no-file-parallelism src/modules/reports/p59-discount-report.integration.test.ts src/modules/reports/p59-export-coverage.integration.test.ts src/modules/reports/p59-report-coverage.integration.test.ts"
```

| Step or suite | Passed | Failed | Skipped | Exit |
|---|---:|---:|---:|---:|
| `npx prisma migrate deploy` | 114 migrations | 0 | 0 | 0 |
| `p59-discount-report.integration.test.ts` | 12 | 0 | 0 | |
| `p59-export-coverage.integration.test.ts` | 3 | 0 | 0 | |
| `p59-report-coverage.integration.test.ts` | 11 | 0 | 0 | |
| Vitest total | 26 | 0 | 0 | 0 |
| Embedded runner including teardown | | | | 0 |

The three files ran in one Vitest process with one shared exit code. The earlier web, shared, API, build, browser, and export evidence remains applicable because the follow-up changes documentation only. The branch is ready for PR review. The paper-field decisions above remain open.
