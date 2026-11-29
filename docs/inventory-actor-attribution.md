# Inventory actor attribution

The movement ledger already stored a performer ID, quantities, units, and the resulting balance. Inventory approval requests already tracked submitter, reviewer, cancellation and PIN-verified staff. Transfers already linked their outgoing and incoming movements through a shared reference. Legacy attribution uses the stored IDs and independent Person records. An absent or unresolved actor displays as “Not recorded”.

New movement, approval, correction and sale records store action-time names and roles. A Branch Account and any PIN-verified staff member remain separate identities. Adjustment and waste forms also support an optional free-text staff note. It conveys no verified identity. Asynchronous sale deduction uses the cashier snapshot from the sale and identifies the deduction worker separately.

The existing transfer is an immediate, authorized two-leg stock move. Both legs record the signed-in operator. Distinct receiver attribution requires a separately authenticated receipt confirmation. Physical Count requests keep distinct submitter and reviewer IDs, including when the approved count produces zero stock variance. Direct counts record the signed-in operator.

The new filters use historical actor IDs, and named people whose accounts were deleted remain available through their Person records. Existing movement and export queries continue to use branch authorization and Manila date boundaries. Inventory catalog edits enqueue changed field values and the editor snapshot in the existing audit outbox.

## Migration and rollback

Apply 20261129120000_inventory_actor_attribution before starting application processes that use the new Prisma Client. This additive migration adds nullable columns and an index. Existing records require no backfill. Plan for a write lock while the regular movement index is built, with duration dependent on the movement table size.

The migration was rehearsed on PostgreSQL 17 after inserting a legacy movement into the previous schema. Its quantity and null attribution were preserved.

For an application rollback, run the previous application and workers against the expanded schema. This preserves recorded attribution for a later roll forward. A schema rollback that drops the new columns would discard those snapshots. No production rehearsal, data changes, or deployment are part of this change.
