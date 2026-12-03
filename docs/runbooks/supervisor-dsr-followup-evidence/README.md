# Supervisor DSR verification

Captured December 3, 2026, in Asia/Manila with synthetic fixtures, disposable PostgreSQL, and the real Express API on loopback. Edge used the production Next.js Webpack build via `next start`. The build used a cached Inter font for offline validation.

- Production build commit `4541b303903949fc5097a20f742f7315d0013e5a`.
- Passing DSR integration and production browser commit `b69711e646e8f780c3a69701879068d85d11c097`. The commits between this and the Webpack build changed only the DSR test fixtures and assertions.
- All nine DSR tests passed. The initial browser runs exposed selector and fixture errors around duplicate totals, product deletion eligibility, and immutable transactions. The final run used the supported product deletion path and an editable expense to reproduce a source change.
- The 43 Extra Supplies and 16 expense regression tests passed at `7f264847aaced1a54a66850891b4585cc8626ee9`. The final rerun exercised the DSR suite separately.
- The shared build, scoped shared lint, 83 shared tests, and five Web report navigation tests passed at `b69711e646e8f780c3a69701879068d85d11c097`.
- The API build initially caught an assignment to the read-only TypeScript config. The test now uses the existing fixture pattern for that rollout flag. The API build and scoped DSR lint passed at `3152919c785efd1fc472c50f56983195d31a2dd1`.
- The migration applied to disposable PostgreSQL. The populated rehearsal preserved the previous finalized payload and accepted a new row-change event. The integration suite also verified the live append-only trigger.

## Browser

- [Business dates](completed-dates.png), [draft](report-modal-draft.png), and [source review](source-conflict.png)
- [Supervisor finalized v3](report-modal-finalized.png) and [Admin finalized v3](admin-finalized.png)
- [Short desktop](short-desktop-modal.png), [tablet](tablet-modal.png), and [phone](phone-modal.png) with historical v1 selected

## PDFs

- [Finalized v3](sample-finalized-dsr.pdf) has one page. The Supervisor screen, Admin screen, and PDF agree on ₱279.50 reported sales, ₱26.00 reported expenses, and ₱1,220.25 cash on hand.
- [Expense continuation](continuation-dsr.pdf) has nine A4 pages. The text check verified all 125 expense rows, and every page was opened and inspected visually. Narrow unavailable entries wrap within their cells.

The [DSR runbook](../supervisor-dsr.md) contains the commands, source rules, migration rollback, and owner decisions.
