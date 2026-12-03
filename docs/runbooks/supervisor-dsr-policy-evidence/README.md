# DSR calculation policy verification

December 3, 2026, Manila. Synthetic fixtures ran against disposable PostgreSQL, the compiled Express API and the production Webpack build through `next start` in Edge. The Webpack check used a cached Inter font with loopback endpoints.

| Scope | Commit |
| --- | --- |
| Starting branch | `9f78b602602c9322d852e058948a940e7f5562b3` |
| Production Webpack | `6f5e26c9f26b9930b49f03900cfaecb33371aa90` |
| Combined API, browser, regression and lint checks | `0041ee1248d2988d50383ee14a75941224e39c1d` |
| Final compiled API and production browser | `afab6a4e8d7fa107809b8b5c0abb6b9858699b6d` |

The production Webpack build generated 92 static pages and reported existing Sentry and image warnings. The compiled API and browser suite passed 12 DSR tests and 145 regressions across Extra Supplies, expenses, cash and unit conversion. The final API rebuild, scoped DSR lint and 12 DSR tests passed again. The shared suite passed 83 tests. Report navigation, the expense dialog and the inventory approval dialog passed 41 UI regression tests. Shared and API scoped lint passed. The first API type check exposed missing type declarations, which were fixed. The first visual PDF pass found a signature on a page by itself, which prompted the layout refinement.

The migration rehearsal applied the checked-in calculation-evidence SQL to populated pre-policy tables. Legacy transaction totals and expense rows survived, and the new historical fields remained null. The suite verified immutable drawer events and finalized DSR events and checked that an earlier report still served its original policy.

## Screens and exports

- [Business dates](completed-dates.png), [draft](report-modal-draft.png), and [source conflict with the correction preserved](source-conflict.png)
- [Supervisor v3](report-modal-finalized.png), [Admin v3](admin-finalized.png), [finalized PDF](sample-finalized-dsr.pdf), and [finalized CSV](sample-finalized-dsr.csv)
- [Short desktop](short-desktop-modal.png), [tablet](tablet-modal.png), and [phone](phone-modal.png)
- [125-expense continuation PDF](continuation-dsr.pdf), [stock reconciliation screen](stock-reconciliation.png), and [stock reconciliation PDF](stock-reconciliation.pdf)

The finalized Supervisor and Admin screens, CSV and PDF agree on ₱279.50 reported sales, ₱26.00 reported expenses, and ₱1,220.25 counted cash. The expectation and variance are unavailable in that fixture because opening and expense funding are incomplete.

All 18 pages of the final PDFs were inspected visually. The finalized sample has three pages, the expense continuation has ten pages, and the stock reconciliation has five pages. The expense export text check verified all 125 rows. The finalized sample keeps the signature with the expense detail.

The stock fixture reconciles 12.000 kg beginning to 15.500 kg before usage and 14.000 kg ending. The separate piece subtotal is 2.000. The cash fixture starts with a ₱100.00 opening count and ends at ₱150.00 expected, ₱145.00 counted and −₱5.00 variance across two shifts. Its linked ₱15.00 expense is counted once. A separate cash-event date published with Counted Cash and Variance unavailable and with no closing event.

See the [runbook](../supervisor-dsr.md) for the mappings, formula details, unsupported data and rollout instructions.
