# Supervisor Daily Sales Report

Open Supervisor → Reports → DSR for an assigned branch. Admin → Reports → Daily Sales Report reads the same finalized JSON, PDF and CSV by branch, date and version. Report edits, source refresh and finalization require Supervisor branch access.

## Business day and evidence

One report covers each Asia/Manila calendar date from midnight through the next midnight. Select a date to open its worksheet, even when the date has no recorded activity. The current date is editable and becomes eligible for finalization after it ends. The date list includes activities from retail sales and reversals, Extra Supplies, expenses, cash events, stock, attendance, closing shifts and saved reports.

| Source | Date and attribution |
| --- | --- |
| Retail sale | Use the separately saved offline client occurrence timestamp when present. Keep server entry time in evidence. Online sales and legacy offline sales with no stored occurrence use server entry, with a legacy coverage note. A client occurrence timestamp is reported as recorded and does not independently attest to the device clock. |
| Refund or void | Show the financial action on its recorded action date. Completed retail sales and gross lines exclude disqualified sales. The inventory effect comes only from a recorded stock ledger movement. |
| Stock | Use the actual canonical ledger posting time, including delayed deduction workers. A sale and its later physical deduction can therefore appear on different dates. Retain the transaction reference and both kinds of evidence. |
| Expense and drawer event | Use expense incurred date and drawer event occurrence time. Evidence keeps both entry timestamps and actors. |
| Crew | Show actual effective clock-in/out timestamps in Manila, with the separate date when it differs. Day Hours is only the overlap with the report window, so an overnight interval allocates its hours once. A missing effective end stays unavailable. Administrative termination is an effective end when ordinary clock-out is absent. |

Drafts refresh on open, when source polling detects a change, and when the Supervisor chooses **Refresh source activity**. Polling waits while cells have unsaved edits. A refresh already in flight keeps the cells editable and retains pending typed values. Finalization rechecks the source and returns a refreshed draft for review if it changed at save time. Choose **Start revision** to bring late activity into a new draft after finalization.

## Inventory quantities and valuation

The paper shows Raw Materials, Flavorings and Other Supplies in the stock tables. Recognized canonical category codes or names determine the section. An unambiguous, approved legacy mapping for the branch can also place an item. Rows without a confirmed category remain visible as Unclassified Items. Product lines stay in their sales sections. A sellable-variant placeholder is redundant when that variant already sold on the date, regardless of its current list price. A configured Extra Supplies placeholder is redundant when the same supply version has an actual issue. Actual rows retain their stable identities.

The canonical ledger uses the latest prior movement balance when available and the day's recorded before/after balances. Movements sharing a timestamp are checked together by their balance endpoints, including zero-change physical counts and paths that revisit a balance. A broken chain no longer erases independently recorded delivery, transfer, pullout or usage. An unknown unit or invalid conversion leaves the affected component blank. An unknown opening or discontinuity leaves the affected derived balances blank. An absent component contributes zero to the calculation, with no displayed zero unless a record or correction supplies it. Stock with no movement on the selected date remains editable and blank. The report never reads live on-hand as historical evidence.

Legacy-ledger activity uses the original ingredient's recorded units and before/after balances. Legacy and canonical movements retain their own identities because an identity mapping alone cannot establish a common ledger or a mirrored transaction. Legacy values are excluded from canonical quantity and valuation subtotals.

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

Stock Amount is based on signed historical line costs, using a historical movement's unit-cost snapshot only when its line cost is absent. Increases are positive and reductions negative. It is distinct from gross product lines, retail sales after discounts, expenses and collections. Missing cost makes the affected total unavailable, while a recorded zero remains zero. U. Price shows a shared movement-time unit cost when all the day?s movements supply the same rate after unit conversion. Opening and closing quantities do not carry a stock valuation. Current inventory cost is never substituted. Extra Supplies displays historical issue quantity, inventory cost and, for paid issues, collections. A saved configured supply cost is disclosed separately and does not qualify as historical inventory cost.

## Retail, expenses and physical cash

Sales channels use the explicitly saved checkout channel, including POS, Foodpanda, Grab and Other. Untagged history is Unknown. Payment methods come from the existing payment field and include Cash, GCash, Maya and Other. Card currently has no distinct tender code. No independent platform settlement ledger or verified mapping to the old fee, advance and salary labels is available. The compact paper shows sales, collections and expenses. The CSV retains channel, payment, cash reconciliation, cost and subtotal evidence. A new channel can be supplied by a checkout client through the optional sales_channel API field. The checkout screen has no channel selector.

The DSR reads branch expenses by their Manila incurred date across all creators. It shows the recorded type and description, skips soft-deleted entries and counts each expense once. The expense form records Paid from when known, with an explicit Unknown choice. Existing expenses with no saved funding remain unknown. A linked cash-out provides supporting evidence for its expense. Digital and outside-drawer expenses stay in Store Expenses and never reduce expected physical cash. Free supplies do not create a cash expense.

**Expected cash = first verified opening float + recorded cash receipts + cash in − recorded cash refunds − cash sale voids − drawer-funded expenses − other recorded cash out.** Cash receipts include cash-paid supplies once. Cash refunds and voids reduce cash once at their action timestamp after their original receipt was counted at its occurrence. A platform sale marked Cash requires recorded tender evidence before inclusion as a drawer receipt. A linked cash-out is allocated to drawer expense on its cash occurrence date and excluded from other cash out. Source cash in/out is recorded through POST /api/cash/drawer-events by an authorized Admin or assigned Supervisor using a stable UUID, reason and occurrence timestamp. This endpoint is separate from report editing. Cash events are append-only, and a linked expense can be attached once.

The first opening float is included once. Later shifts require a counted close and a matching next opening, with any intervening recorded cash events applied once. Missing opening, unresolved shifts, unknown expense funding, contradictory links or activity before opening leave the expectation incomplete. Counted Cash is the real recorded closing denomination count. Variance is Counted Cash − Expected Cash when both cover the same activity. A missing count leaves those fields unavailable. Cash-affecting unresolved shifts and contradictory counts leave the affected source totals unknown. The Supervisor can still finalize an elapsed date. Denominations changed in the report are assertions, and they never alter Counted Cash, source expense funding, expected cash or variance.

## Editing, versions and access

Type directly into an outlined paper cell and choose **Save edits**. Opening, focusing, blurring or reformatting an unchanged value creates no correction. A corrected cell changes tint only after its edit is saved. The footer keeps Save edits and Finalize reachable as the dialog scrolls. Tab follows the table order. Use the form’s horizontal scroll region on narrow screens. Add a report-only row at the end of a section, exclude a row beside its name, and restore it from **Excluded rows**. Correction and row histories record the original value, reported value, actor and timestamp. The form accepts signed quantities and amounts where applicable and checks count precision, reported time format and the PHP unit for expenses.

The draft includes editable placeholders for branch inventory items, sellable variants and Extra Supplies when they have no corresponding recorded activity for the selected date. Transaction lines retain product and variant IDs and their historical price. Extra Supplies issues and expense records use their source IDs. Empty cells stay blank. Enter **0** to report a zero. Clearing a manual entry on a blank source cell removes the entry. Clearing a recorded input leaves a reported blank and keeps the recorded value in history. **Use source or calculated value** in correction history restores the source or calculation. Source refresh retains manual edits and exclusions by stable identity. Reviewed worksheet edits write only to the DSR event log.

Calculated totals require sufficient inputs. A verified, complete source ledger can establish that an absent component contributes nothing while the form cell stays blank. Typing into a calculated total stores a separate report override. Clearing it returns to the calculation. History retains the calculated value at the time of the override, and the snapshot retains the calculated and reported values. Report overrides leave the original cash reconciliation and movement classifications in the source evidence.

**Finalize Version 1** saves an immutable snapshot. Reviewing or downloading a finalized version opens that same snapshot. **Start revision** opens a separate draft that can become Version 2, then Version 3. A replay of a successful finalization returns the saved version. Concurrent edits to separate cells can both save. If another Supervisor changed an edited cell, reload the draft and review your pending value before saving again.

## Compact versions and print

The snapshot freezes the included rows and fields. Recorded activity, including explicit zero and activity that nets to zero, keeps its row. Report-only values, including zero, also keep their row. Name and unit alone do not add a row. Exclusions remain in the DSR audit. Finalized sections and denominations appear only when they contain saved reportable content. The paper omits the standalone channel, product-payment, cash-reconciliation, cost, quantity-subtotal and trailing per-item breakdowns. Internal diagnostics and correction history stay outside the paper. A completely empty version shows **No reported activity** with the branch, date, version and preparer.

Supervisor and read-only Admin views, PDF and CSV use that same saved inclusion decision. Use **Open / print PDF** to print the saved version from the browser PDF viewer. PDFs flow across continuation pages. Earlier finalized versions retain their original values, row decisions and calculation policy. They render through the same compact paper view using those saved values.

## Migration, rollout and rollback

Calculation policy 3 uses the existing append-only event table and JSON payloads. Opening an existing draft refreshes it onto policy 3. An explicit revision does the same for a previously finalized report, and the original snapshot remains immutable. It requires no new migration or backfill. The existing Supervisor DSR migrations through 20261203150000_dsr_calculation_evidence still apply on a fresh environment. Deploy the API first and wait for its exact SHA before promoting the web reader. The production workflow verifies that the database is already up to date on releases with an unchanged migration set. It stops before API rollout if Prisma reports pending, failed, or divergent migrations.

Older web tabs can reopen historical finalized reports during API rollout. Worksheet changes require the new web, and older renderers receive a reload prompt for compact snapshots. When new web reaches the older API, it uses read-only finalized history. Its worksheet write route is absent on the older API, so it cannot save or finalize through the older contract. Already-published versions are also available through the authorized PDF and CSV endpoints.

Before any paper worksheet event has been written, both components can return to the pre-worksheet build. After paper worksheet events exist, retain a compatible API and web reader or fix forward. The previous API cannot safely interpret the paper draft event semantics or enforce the compact snapshot inclusion rule. Keep the additive schema and immutable snapshots on rollback.

## Local verification

Run the following sequentially from the workspace root. The harness uses loopback, generated local fixtures and disposable PostgreSQL. It writes sanitized logs to .turbo.

```powershell
node packages/shared/node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json
node apps/api/scripts/verify-dsr-local.mjs --build-web
node apps/api/node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
node apps/api/scripts/verify-dsr-local.mjs --browser --regression
```

The browser check serves the production Webpack build through next start and imports the compiled Express app. Windows defaults to installed Edge. Set DSR_BROWSER_CHANNEL to use another local browser. For offline Webpack verification, DSR_INTER_FONT can point at a cached Inter Latin variable font file.

See the editable worksheet verification and handoff. [Screenshots, PDFs and checks](supervisor-dsr-paper-evidence/README.md), [handoff](../CURRENT_HANDOFF.md#supervisor-dsr-editable-worksheet)

The [policy 2 handoff](supervisor-dsr-policy-evidence/README.md) includes the tested commits, screenshots and exports. The [prior handoff](supervisor-dsr-followup-evidence/README.md) records validation for the earlier policy.

## December 4 automatic stock and compact paper verification

Application implementation was committed locally as 2df1c7080. The production build and compiled Express browser fixture used this application code. Later changes repair the browser driver and record evidence. The branch continued from 2b68a3b24, with only the owner's .vscode/settings.json modified initially. The reported release 85b0422a690653b486ff37af9f6b42f14b141198 is contained by local origin/main. Production was not queried or mutated. Nothing was pushed, merged or deployed.

Demonstrated causes were category-code-only matching, legacy rows exposing only signed usage, and all-or-nothing stock reconciliation. Equal-time zero movements could defeat the former greedy chain. Category names and approved branch mappings now place stock in the main form. Component evidence survives balance gaps, and Ending remains blank until an explicit correction supplies it. Calculated stock overrides feed downstream totals once. Blank current-price placeholders no longer repeat variants already represented by sale-time prices.

The client used literal text equality for pending edits and colored pending inputs as corrected. It now preserves typing, compares decimal values, discards formatting-only differences on blur and highlights saved corrections. The API independently rejects no-op corrections. Stable IDs, original values, before/after values, actors and timestamps stay in existing append-only events.

The paper omits Sales Channels, Product Payment Methods, Cash Reconciliation, Costs and Amounts, Section Quantity Subtotals, expense/sales analytical subtotals and trailing per-item breakdowns. It also omits diagnostics and correction markers. Genuine stock rows remain in the main sections. Expense descriptions were missing from the query and are now shown. Expense queries already read every matching branch record without creator filtering or pagination. CSV schema and evidence fields remain intact.

| Check | Result |
| --- | --- |
| Disposable PostgreSQL | All 117 migrations applied |
| DSR API plus production Edge browser | 14/14 passed, browser 137 seconds, total 185 seconds |
| Related API suites | 174 passed across PDF isolation/routes, Extra Supplies, expenses, cash and conversions |
| Relevant web regressions | 90/90 across 10 files, 77 seconds |
| Shared compile, API compile/typecheck, web typecheck | Passed |
| API scoped lint, production web lint | Passed, existing unrelated image warnings |
| Production Webpack build | Passed after non-null assertion fix |
| PDF visual review | One-page paper and empty report, three-page expense report, no blank trailing page |
| Access | Assigned Supervisor, denied unassigned branch/staff, Admin read-only |
| Versions and exports | V1 immutable through source changes and V2, matching saved CSV/PDF, identical print/download PDF text |

The browser fixture checks ingredient deductions beside product sales, all three main stock sections, unchanged-focus and formatting no-ops, typing focus, refreshed expenses and corrections, desktop/tablet/phone horizontal access, last expense and sticky Finalize reachability. API fixtures cover waste, adjustments, reversals, transfers, free/paid supplies, a second Supervisor's expenses, blank/recorded/manual/net zero and distinct product/variant/price identities.

Failures were resolved by cause. The sandbox runner initially failed its Windows user lookup with ENOMEM. Fixture creation omitted required ingredient thresholds and was corrected. Assertions assuming only active draft rows and an appendix quantity were updated to check active identities and the paper's signed amount. A balance-gap correction exposed derived Ending and was fixed to preserve missing evidence. Lint rejected non-null assertions and they were replaced with explicit checks. Browser driver failures came from polling before a save response, Windows-corrupted UTF-8 text and a row locator requiring absent whitespace. Save response synchronization, restored UTF-8 and scoped row text fixed them. Assertions and deadlines were preserved.

Synthetic screenshots and exports are committed in the evidence directory. Additional sanitized logs and viewport captures remain in .turbo. PDFs used the existing export worker and were inspected as raster pages. Real devices and production data were not used. [Evidence](supervisor-dsr-autofill-evidence/README.md)
