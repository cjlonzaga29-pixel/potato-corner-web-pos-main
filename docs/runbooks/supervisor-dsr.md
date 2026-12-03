# Supervisor Daily Sales Report

The DSR tab is under Supervisor → Reports. It uses the active branch assignment and the paper form in the request. The POS uses Asia/Manila for all branch business dates and has no per-branch timezone setting. A date covers local midnight through the next local midnight, exclusive. The date is stored as a PostgreSQL `date`. Event timestamps are stored as UTC instants.

| Paper field | Source and calculation |
| --- | --- |
| Completed dates | `shifts.started_at`, `closed_at`, `terminated_at`, and `status`. Clock-out closes employee shifts automatically. A past date is listed when at least one shift closed on it and every overlapping shift has a genuine `closed` or `flagged` closure. A terminated shift is not a closure. The repo has no separate branch day-close record, so this is explicitly a closed-shift view. Finalized history remains accessible if eligibility later changes. |
| Branch, date and crew | `branch_records` name and code, selected business date, and effective `attendance_records` overlapping the day. Time In/Out use `clock_in_server_time` and `clock_out_server_time`, including real dates for overnight attendance. Administratively terminated attendance has no fabricated clock-out. Labels use `people` names at generation. |
| Beg., Ending | There is no verified historical boundary count for every item. The current `inventory_stocks.quantity_on_hand` and per-event `quantity_before/after` are insufficient evidence of a branch's opening/closing counts. Enter verified report counts with a reason where required. |
| Del., Usage | Canonical `inventory_stock_movements` by `created_at`, one ledger only. Delivery sums `RECEIVING` deltas in the recorded item base unit. Usage sums gross `SALE` outflows and, for other supplies, recorded `extra_supply_issue` outflows. Sale reversals and miscellaneous outflows are distinct and excluded. An observed ledger with no matching movement gives zero recorded; an item with no ledger activity or incompatible units has unavailable quantities. Legacy inventory is never summed with its canonical projection. |
| Pull out, Total | The repository distinguishes `TRANSFER_OUT`, `WASTE`, `ADJUSTMENT_OUT` and extra supply issues. It defines no paper pullout event or paper Total formula. Both fields require verified report values when a stock row is relevant. |
| Section and item labels | Sale-time catalog snapshots use the product families verified in `prisma/seed-catalog.ts`. Branch stock/evidence rows use inventory item names and Phase C0 category codes for raw material, flavorings, beverage stock, packaging and other supplies. Unmapped entries with day activity are disclosed and gate finalization. Extra supply issues are not counted again from `extra_supply_issue_lines`. |
| U. Price, Amount | Completed `transaction_items.unit_price_snapshot` and gross `line_total`, grouped by variant, snapshot labels and historical unit price. Prices in effect on the selected day can occupy separate rows. Pieces sold are shown next to the item label. Inventory usage is a different measure. Stock valuation has no verified paper price basis. |
| Total Sales and tender | Sum `transactions.total_amount` for completed sales whose stored `created_at` is in the window, partitioned once into cash, GCash, Maya and other. Discounts and void/refund amounts are disclosed separately. Voided/refunded original sales are excluded once. Refunds processed on the selected day are informational and never subtracted a second time; cash transfers between drawers are outside this sales total. Offline sales follow their stored creation timestamp, as in existing reports. |
| Less Expenses | `expenses.amount` once per live record in the branch, by `incurred_at`. Store Expenses is the recorded aggregate. GCash is a collection. Food Panda and Grab have no dedicated tender. Delivery Fee, Cash Advance and Salary have no stable paper mapping; expense types are supervisor-defined labels. These optional lines do not change posted sales, expenses or counted cash. |
| Cash On Hand and Sales Breakdown | Closing denominations and cash amount from the last genuinely closed shift ending on the selected date, when a count is present and internally consistent. Earlier drawer counts, opening floats and expected closing cash do not enter the total. The automatic attendance close currently records neither cash nor denominations. Report-only counted denominations and a reason can supply missing evidence. Centavo denominations, if any, appear as a subtotal. Cash On Hand is the reconciled denomination total, never a sales-minus-expenses calculation. |
| Prepared by | Supervisor identity recorded at generation and frozen from the finalizing actor on publication. |

## Open business decisions

- Define the paper pullout events and direction, the paper Total formula, and any portion-to-packaging balance rules. The app can store exact values supported by the supervisor's records without applying a guessed formula. Relevant stock rows with missing core quantities block finalization.
- Confirm inventory valuation basis if the paper stock rows should carry price or amount, and confirm the cropped row labels beyond the verified catalog. The form flags unavailable template values.
- Define platform and expense mappings, including whether any fees are withheld settlement charges. Define the branch drawer count workflow if the paper requires a day-end count independent of shift closures. Missing or inconsistent cash counts block finalization until report-only counts are supplied.
- Provide authoritative branch day closure if the business wishes to exclude dates that meet only the existing employee shift-closure evidence.

The report and its append-only events live in `dsr_reports` and `dsr_report_events`. Opening a report stores source IDs, the UTC interval and a fingerprint in its immutable baseline. Checking sources records a candidate baseline and lets a supervisor compare and explicitly accept it. Existing corrections remain auditable. Finalization checks the same sources again and stores all values needed to render that version. The PDF endpoint only reads a stored finalization event.

## Local verification

Run the DSR integration suite from `apps/api` with the repository's disposable PostgreSQL runner and generated test credentials. The suite covers branch access, Manila midnight, payment and movement aggregation, audited changes, concurrent finalization, prior versions and PDF values.

```powershell
node node_modules/tsx/dist/cli.mjs scripts/with-test-postgres.ts "node node_modules/vitest/vitest.mjs run src/modules/dsr/dsr.integration.test.ts"
```

Set `DSR_EVIDENCE_DIR` to include browser capture. The browser check uses web port `3317` and API port `4317` on loopback. `DSR_BROWSER_DEV=1` runs the dev server, `DSR_EXTERNAL_WEB=1` reuses a local web server already configured to proxy to the fixture API, and `DSR_BROWSER_CHANNEL=msedge` selects installed Edge.

The local evidence uses synthetic branch, sales, stock, expense and drawer records. [Completed dates](supervisor-dsr-evidence/completed-dates.png) · [Draft modal](supervisor-dsr-evidence/report-modal-draft.png) · [Finalized modal](supervisor-dsr-evidence/report-modal-finalized.png) · [Finalized sample PDF](supervisor-dsr-evidence/sample-finalized-dsr.pdf)
