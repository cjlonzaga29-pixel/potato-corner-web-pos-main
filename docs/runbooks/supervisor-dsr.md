# Supervisor Daily Sales Report

Supervisor → Reports → DSR opens the paper form for an assigned branch. Admin → Reports → Daily Sales Report reads the same finalized versions and PDF endpoint. Admin has no draft mutation access. Staff and branch accounts have no DSR access.

## Dates and source mapping

Business dates use local midnight through the next midnight in Asia/Manila. The server paginates distinct dates with sales, refund or void events, expenses, Extra Supplies, inventory movements, effective attendance, legacy closed-shift evidence, or a saved report. The first page includes today. A date filter can show **No Activity** for a specific past date. **In Progress** applies to the current Manila date with activity, **Needs Review** to prior activity and unfinished reports, and **Finalized** to the latest saved version when there is no active revision. No Activity is limited to the supported sources and does not certify historical coverage.

| Source | Date and reporting basis |
| --- | --- |
| Sales | The server's stored `transactions.created_at` is the reporting date, including offline entries. The server does not retain a verified independent offline occurrence date for this purpose. Completed retail tender totals use `total_amount` after recorded discounts. Gross paper product lines use frozen checkout prices, product and variant IDs, quantities and amounts. |
| Refunds and voids | Each action is disclosed on its own `refunded_at` or `voided_at` date. The original disqualified sale is already excluded from its original date's completed retail totals. Action amounts are informational and do not reduce those totals a second time. |
| Expenses | `incurred_at` controls inclusion. Entry time and maker are retained in evidence. Store Expenses totals each expense record once. Expense detail expands per record and preserves its type ID and stored type name. |
| Extra Supplies | Immutable free and paid issues and their snapshot lines use their posted `created_at`. Paid collections are reconciled to issue headers, shown separately from retail sales, and included once in Total collections. Neither carrying cost nor expense is assumed for a collection. Canonical inventory movements already contain stock outflows, so the issue lines are not added again to Usage. |
| Inventory | Movements use stored `created_at`. Canonical rows group by inventory item and recorded unit ID. Delivery sums receiving. Usage sums recorded gross sale outflows and identified extra-supply outflows for supplies. Reversals, transfers and other adjustments remain separate evidence. Legacy activity is disclosed without summing it over the canonical projection. Current stock is not used to fabricate historical quantities. |
| Crew | Effective server attendance spans each day it touches. A missing end is scoped to the clock-in date and remains unavailable. Overnight times show the actual local date when it differs from the report date. Checkout and extra-supply snapshot names are retained where available. Attendance and sources without a name snapshot use the person/item name available at capture time. Previously published names remain frozen. |
| Cash On Hand | A consistent closing count on the same Manila date is the supported count source. Earlier floats and sales/expenses are not used. Recorded cash activity with a missing count, inconsistent denominations or unresolved shift evidence blocks finalization. A day with no cash activity can publish with the drawer field unavailable. |

## Editing and publication

The stored baseline records source IDs, timestamps, attribution, source facts and fingerprints. The live source check lists added, edited and removed records. Supervisors explicitly accept the newest candidate. Corrections retain their original audit values and remain attached to their exact field ID. A removed field with an active correction requires a revert. Older draft IDs may need a revert and re-entry when accepting a baseline with newly distinguished source IDs. Historical snapshots retain their original data and version.

Reasons and actor/time are required for corrections, exclusion, restoration and manual lines. Manual lines carry a section, unit and report-only quantity and do not alter source totals or provide missing evidence. Expense and supply adjustments recalculate their reported totals from included rows. Product exclusions affect reported gross product lines. Retail tender stays a separate measure because no policy allocates discounts, refunds or settlement adjustments to excluded product rows. Corrections do not change source transactions, attendance, balances, or expenses. Screen and PDF show comparisons for changed totals, and an asterisk identifies report-only cell corrections.

Publication verifies live sources and blockers in the same serializable transaction as the append-only finalization. A report revision advances the version. A retry against the original sequence returns the already published version. Late activity remains writable and appears as **New records available** on the finalized report. Admin sees the latest published version and prior versions even while a Supervisor draft is open.

## Owner decisions

- **Pull out and Total**. Confirm which recorded movement categories enter Pull out and the signs in Total. Possible policies distinguish transfers from waste, or map selected operational events explicitly. Stock publication requires an approved mapping and a verifiable source of beginning and ending counts, such as signed opening/closing counts or a validated historical ledger rule.
- **Stock valuation**. Choose carrying cost, purchase cost, or a separate presentation. Existing product checkout selling prices stay separate.
- **Platform and expense lines**. Confirm a mapping from explicit settlement/payment identities and expense type IDs. Define withheld fees and salary/cash advance treatment before adding any net settlement or expense calculation.
- **Day boundary**. Verify whether elapsed Manila day plus review is sufficient or requires an authoritative branch close, what counts as a day-end drawer record, and how to represent unavailable offline occurrence dates. A historic shift close is supporting evidence, not an independent branch day-close event.

Unmapped products and stock are displayed in the Unmapped appendix and require a paper mapping before publication. Excluding a row or entering a manual value cannot bypass missing required source evidence or policy configuration.

## Migration and local verification

The follow-up migration widens only the DSR event-kind constraint to accept append-only row changes. It preserves the database trigger and unique finalization index. Apply it before enabling the updated DSR writes. The local rehearsal applies the checked-in constraint DDL to a populated disposable shadow copy of the prior event table. If a rollback is needed after row changes have been recorded, retain the widened constraint and keep DSR editing and publication paused under the old app until the compatible reader/writer is restored. The prior constraint can be reinstated only if there are no row changes. Never delete or rewrite finalized events to roll back.

From the workspace root, run these sequentially. The harness uses loopback, disposable PostgreSQL, generated test credentials, and sanitized logs in `.turbo`.

```powershell
node apps/api/scripts/verify-dsr-local.cjs --build-web
node apps/api/scripts/verify-dsr-local.cjs --browser --regression
```

The second command uses the production Webpack build via `next start`. Windows defaults to installed Edge. Set `DSR_BROWSER_CHANNEL` to override the browser channel. Browser captures use the synthetic fixture and save into `supervisor-dsr-followup-evidence`.

For an offline build check, `DSR_INTER_FONT` can point to a cached Inter Latin variable `.woff2` file. The harness copies the font outside `.next` and supplies that local asset to Next's font loader while running the same production Webpack build.

The [follow-up verification record](supervisor-dsr-followup-evidence/README.md) contains the tested commits, results, browser captures, and PDFs.
