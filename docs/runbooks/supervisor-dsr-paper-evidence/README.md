# Supervisor DSR worksheet verification

December 4, 2026, Manila. All examples use synthetic data and disposable PostgreSQL. Edge served the Webpack production build through Next.js and reached the compiled Express API on loopback.

| Revision | SHA |
| --- | --- |
| Starting and fetched feature branch | `744c27aa9b62c4fd4cc59041cee7806a5c3bb37d` |
| Tested implementation | `d3119b605274c12b7d4d5f32554794316b5df5c8` |

## Checks

- The shared and API builds, scoped shared and API lint, and the production Webpack build passed. Webpack type checking and lint completed and generated 92 pages. The build reported existing Sentry and image warnings and non-blocking cache warnings.
- The final DSR run passed all 13 tests, including the production Edge workflow across four viewport sizes. The adjacent regression run passed 174 tests for Extra Supplies, expenses, drawer cash, unit conversion and PDF routes and isolation. The DSR integration coverage exercises branch access, read-only Admin access, source preservation, immutable prior versions, concurrent edits and finalization retries.
- PostgreSQL applied all 117 checked-in migrations. The suite also replayed the existing row-event and calculation-evidence migrations against populated fixtures. The worksheet change requires no migration.
- Early browser runs found a source-refresh focus race and an intermittent PDF deadline response. The client now leaves cells editable during refresh. The browser check allows one retry on a PDF 503 and compares the text extracted from the print and download PDFs. A physical printer was outside the check.
- Visual review covered all 11 pages across seven PDFs. The empty report occupies one page, and the 125-expense continuation report occupies three pages. Every rendered page contains report content.

## Screens

- Edit outlined cells in the worksheet. [Desktop draft](report-modal-draft.png), [phone touch edit](phone-editing.png)
- The compact worksheet at different viewport sizes. [Desktop](report-modal-finalized.png), [short desktop](short-desktop-modal.png), [tablet](tablet-modal.png), [phone](phone-modal.png)
- Admin opens the same saved version in read-only mode. [Admin view](admin-finalized.png)
- Recorded stock and the policy 2 ending quantity. [Stock reconciliation](stock-reconciliation.png), [stock PDF](stock-reconciliation.pdf)

## Exports

- Earlier versions retain their saved values after revision. [Version 1](version-1.pdf), [Version 2](version-2.pdf)
- The PDF opened for printing and the downloaded PDF carry the same content. [Version 3 PDF](sample-finalized-dsr.pdf), [version 3 CSV](sample-finalized-dsr.csv)
- The compact output preserves recorded zero, manual zero, signed changes and net-zero activity. [Zero and signed activity](compact-zero-and-signed.pdf)
- An empty day retains the report identity and displays No reported activity. [Empty report](compact-empty.pdf)
- The continuation PDF contains all 125 populated expenses. [Continuation PDF](continuation-dsr.pdf)
