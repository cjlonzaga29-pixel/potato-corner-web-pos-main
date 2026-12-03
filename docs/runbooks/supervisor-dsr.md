# Supervisor Daily Sales Report

Open Supervisor → Reports → DSR for an assigned branch. Admin → Reports → Daily Sales Report reads the same finalized JSON, PDF and CSV by branch, date and version. Report edits, source acceptance and finalization require Supervisor branch access.

## Business day and evidence

One report covers each Asia/Manila calendar date from midnight through the next midnight. An elapsed date and Supervisor review are sufficient to finalize. The date list includes activities from retail sales and their reversal actions, Extra Supplies, expenses, cash events, stock, attendance, closing shifts and saved reports. Open shifts that prevent reconciling cash, missing effective clock-outs, pending sale deductions and inconsistent stock balances are shown explicitly. Required evidence is checked again at finalization.

| Source | Date and attribution |
| --- | --- |
| Retail sale | Use the separately saved offline client occurrence timestamp when present. Keep server entry time in evidence. Online sales and legacy offline sales with no stored occurrence use server entry, with a legacy coverage note. A client occurrence timestamp is reported as recorded and does not independently attest to the device clock. |
| Refund or void | Show the financial action on its recorded action date. Completed retail sales and gross lines exclude disqualified sales. The inventory effect comes only from a recorded stock ledger movement. |
| Stock | Use the actual canonical ledger posting time, including delayed deduction workers. A sale and its later physical deduction can therefore appear on different dates. Retain the transaction reference and both kinds of evidence. |
| Expense and drawer event | Use expense incurred date and drawer event occurrence time. Evidence keeps both entry timestamps and actors. |
| Crew | Show actual effective clock-in/out timestamps in Manila, with the separate date when it differs. Day Hours is only the overlap with the report window, so an overnight interval allocates its hours once. A missing effective end stays unavailable. Administrative termination is an effective end when ordinary clock-out is absent. |

Late or revised evidence appears in the source review panel. On finalized reports it is marked New records available and requires an explicit revision after review.

## Inventory quantities and valuation

The main paper columns are retained. The reconciliation appendix lists the approved components individually for each item with recorded daily stock movements, followed by subtotals grouped by paper section and normalized unit ID. The ledger uses the latest prior atomic movement balance when available and checks it against the first movement of the day. Where the record starts on the report date, the first atomic movement's recorded before-balance is the opening evidence. Each before + signed change must equal after, and successive movement balances must match. Equal posting times require an unambiguous balance chain. The report never reads today's live quantity as a historical endpoint. Legacy-path activity without verified canonical coverage, missing units and broken chains block stock publication.

| Component | Canonical ledger mapping |
| --- | --- |
| Delivery and Transfer In | Positive RECEIVING and TRANSFER_IN respectively. A branch transfer reference can have a leg at each branch. The report includes the leg recorded at the selected branch. |
| Pullout | Magnitude of TRANSFER_OUT plus ADJUSTMENT_OUT with a typed stock_return or stock_removal reference and an ID. The latter are the explicit return and removal reasons on the universal inventory adjustment path. Free-text notes and generic supplier-error adjustments do not establish a pullout. |
| Sales Usage and Extra Supplies Usage | Magnitudes of SALE and ADJUSTMENT_OUT referenced to an extra_supply_issue. Issue detail and collections are separate evidence. |
| Waste | Magnitude of WASTE. |
| Signed Adjustments | Other ADJUSTMENT_IN and ADJUSTMENT_OUT, plus the recorded PHYSICAL_COUNT variance. The physical count movement remains supporting evidence. |
| Stock Reversals and Other Ledger Changes | SALE_REVERSAL is a separate signed component. Unclassified ledger types use a separately disclosed signed component. A financial refund alone has no stock quantity effect. |

**Total Before Usage = Beginning + Delivery + Transfer In − Pullout.**

**Ending = Total Before Usage − Sales Usage − Extra Supplies Usage − Waste + Signed Adjustments + Stock Reversals + Other Ledger Changes.**

Canonical quantities normally have the item's base unit. Where an alternate ledger unit exists, the report uses the existing item-specific or global direct/inverse conversion and checks normalized balances at the ledger's precision. Missing or invalid conversion prevents reconciliation. Section totals preserve unit IDs, including units with similar labels. The worksheet groups product lines by stable product, variant and frozen unit price. Expense subtotals group by stable Expense Type ID or legacy category. Historical names on included records stay visible.

Stock movement value is the sum of signed historical line costs, using a historical movement's unit-cost snapshot only when its line cost is absent. Increases are positive and reductions negative. It is distinct from gross product lines, retail sales after discounts, expenses and collections. Missing cost makes the affected total unavailable, while a recorded zero remains zero. This movement-cost total does not provide a valuation of the opening or closing stock balance. Current inventory cost is never substituted. Extra Supplies displays historical issue quantity, inventory cost and, for paid issues, collections. A saved configured supply cost is disclosed separately and does not qualify as historical inventory cost.

## Retail, expenses and physical cash

Sales channels use the explicitly saved checkout channel, including POS, Foodpanda, Grab and Other. Untagged history is Unknown. Payment methods come from the existing payment field and include Cash, GCash, Maya and Other. Card currently has no distinct tender code. No independent platform settlement ledger or verified mapping to the old fee, advance and salary labels is available. The report shows the channel and payment breakdowns separately and does not add a later settlement to sales. A new channel can be supplied by a checkout client through the optional sales_channel API field. The checkout screen has no channel selector.

The expense form records Paid from when known, with an explicit Unknown choice. Existing expenses with no saved funding remain unknown. A linked cash-out provides supporting evidence for its expense. Digital and outside-drawer expenses stay in Store Expenses and never reduce expected physical cash. Free supplies do not create a cash expense.

**Expected cash = first verified opening float + recorded cash receipts + cash in − recorded cash refunds − cash sale voids − drawer-funded expenses − other recorded cash out.** Cash receipts include cash-paid supplies once. Cash refunds and voids reduce cash once at their action timestamp after their original receipt was counted at its occurrence. A platform sale marked Cash requires recorded tender evidence before inclusion as a drawer receipt. A linked cash-out is allocated to drawer expense on its cash occurrence date and excluded from other cash out. Source cash in/out is recorded through POST /api/cash/drawer-events by an authorized Admin or assigned Supervisor using a stable UUID, reason and occurrence timestamp. This endpoint is separate from report editing. Cash events are append-only, and a linked expense can be attached once.

The first opening float is included once. Later shifts require a counted close and a matching next opening, with any intervening recorded cash events applied once. Missing opening, unresolved shifts, unknown expense funding, contradictory links or activity before opening leave the expectation incomplete. Counted Cash is the real recorded closing denomination count. Variance is Counted Cash − Expected Cash when both cover the same activity. A missing count leaves those fields unavailable. Cash-affecting unresolved shifts and contradictory recorded counts require resolution, while an elapsed date with no closing event can still be published after review. Denominations changed in the report are assertions, and they never alter Counted Cash, source expense funding, expected cash or variance.

## Editing, versions and access

The existing draft keeps a baseline, candidate source update and append-only reason, actor and timestamp for corrections, Include/Exclude/Restore and manual report-only rows. Calculated fields recompute from editable report inputs. Dimensions, time allocation, source cash facts and captured costs remain tied to source evidence. Screens and exports distinguish recorded and reported values. A correction, omitted row or manual zero cannot satisfy missing source evidence.

New snapshots use calculation policy 2. Existing finalized snapshots keep policy 1 and their original values and layout wherever possible. A revision of an older report must explicitly accept policy 2 evidence. An active correction tied to a removed or newly calculated field must be reverted before publication. Admin only reads finalized versions. The server uses serializable finalization and recorded sequence checks, including retries after a lost response.

## Migration, rollout and rollback

The release adds these migrations in order before starting a compatible API.

1. `20261203130000_supervisor_dsr` creates branch/date reports and append-only version events.
2. `20261203140000_dsr_report_row_changes` adds the row-change event kind while retaining the finalization index and immutability trigger.
3. `20261203150000_dsr_calculation_evidence` adds nullable client occurrence and channel fields to transactions, nullable expense funding, and a drawer cash event table with immutability and row-level security.

Existing operational rows and report snapshots are preserved. No backfill is required. The disposable rehearsal applies the checked-in new DDL against populated pre-policy example tables and checks that legacy values survive and new fields stay null.

After policy 2 or drawer evidence exists, retain the additive schema on rollback. An older API can continue its preexisting operations, but pause DSR policy 2 publication and export through older readers until a compatible API and web app are restored. Old readers do not render the policy 2 reconciliation appendices. Dropping the new columns or table after capture would lose evidence. Preserve immutable finalizations and drawer events.

## Local verification

Run the following sequentially from the workspace root. The harness uses loopback, generated local fixtures and disposable PostgreSQL. It writes sanitized logs to .turbo.

```powershell
node packages/shared/node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json
node apps/api/scripts/verify-dsr-local.cjs --build-web
node apps/api/node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
node apps/api/scripts/verify-dsr-local.cjs --browser --regression
```

The browser check serves the production Webpack build through next start and imports the compiled Express app. Windows defaults to installed Edge. Set DSR_BROWSER_CHANNEL to use another local browser. For offline Webpack verification, DSR_INTER_FONT can point at a cached Inter Latin variable font file.

The [policy 2 handoff](supervisor-dsr-policy-evidence/README.md) includes the tested commits, screenshots and exports. The [prior handoff](supervisor-dsr-followup-evidence/README.md) records validation for the earlier policy.
