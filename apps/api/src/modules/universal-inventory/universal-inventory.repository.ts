import type { Prisma, Role } from '@prisma/client';
import { readPersonDisplay } from '../../lib/person-display.js';
import { prisma } from '../../lib/prisma.js';
import { inventoryStockLockId } from '../../lib/pg-lock.js';
import type {
  CreateInventoryCategoryData,
  UpdateInventoryCategoryData,
  CreateUnitOfMeasureData,
  UpdateUnitOfMeasureData,
  CreateUnitConversionData,
  CreateInventoryItemUnitConversionData,
  UpdateInventoryItemUnitConversionData,
  CreateInventoryItemData,
  UpdateInventoryItemData,
  InventoryStockMovementType,
  InventoryStockMovementCategory,
  InventoryProofType,
  CreateInventoryCostCorrectionData,
} from './universal-inventory.types.js';
import { EXTRA_SUPPLY_MOVEMENT_REFERENCE, STOCK_MOVEMENT_CATEGORY_TYPES } from './universal-inventory.types.js';

const inventoryItemInclude = {
  category: { select: { id: true, name: true } },
  baseUnit: { select: { id: true, code: true, name: true } },
} as const;

const stockMovementInclude = {
  inventoryItem: { select: { name: true } },
  unit: { select: { code: true } },
  enteredUnit: { select: { code: true } },
} satisfies Prisma.InventoryStockMovementInclude;

const costCorrectionInclude = {
  branch: { select: { name: true } },
  inventoryItem: { select: { name: true } },
} satisfies Prisma.InventoryCostCorrectionInclude;

const itemConversionInclude = {
  fromUnit: { select: { id: true, code: true, name: true } },
  toUnit: { select: { id: true, code: true, name: true } },
} satisfies Prisma.InventoryItemUnitConversionInclude;

export interface CreateStockMovementInput {
  branchId: string;
  inventoryItemId: string;
  movementType: InventoryStockMovementType;
  quantityChange: Prisma.Decimal | number;
  quantityBefore: Prisma.Decimal | number;
  quantityAfter: Prisma.Decimal | number;
  unitId?: string;
  referenceType?: string;
  referenceId?: string;
  notes?: string;
  performedByUserId?: string;
  performerSnapshot?: { name: string | null; role: Role | null };
  processedBy?: 'inventory_deduction_worker';
  /** Carrying cost snapshot at movement time — see schema.prisma's InventoryStockMovement doc comment. */
  unitCost?: Prisma.Decimal | null;
  totalCost?: Prisma.Decimal | null;
  /** WASTE only: accountable staff member, distinct from performedByUserId. */
  responsibleUserId?: string;
  /** RECEIVING/WASTE only: purchase-unit quantity/unit as entered, distinct from quantityChange/unitId (always base-unit). See schema.prisma's InventoryStockMovement doc comment. */
  enteredQuantity?: Prisma.Decimal | number;
  enteredUnitId?: string;
  proofKey?: string;
  proofType?: InventoryProofType;
  /** POS-PERF-P29 — see schema.prisma's InventoryStockMovement doc comment. */
  recordedAsSupervisorDirect?: boolean;
  responsibleStaffName?: string;
  pinVerifiedAt?: Date;
  /** POS-PERF-P33R — distinct, never-verified free-text attribution (Adjustment/Waste only); see schema.prisma's InventoryStockMovement doc comment. Must never be written into responsibleStaffName. */
  staffInvolvedName?: string;
}

/**
 * All Prisma calls for the CR-010 Universal Inventory identity layer
 * (InventoryCategory, UnitOfMeasure, UnitConversion, InventoryItem, and
 * branch assignment via InventoryStock) live here — router/service never
 * call Prisma directly.
 */
export const universalInventoryRepository = {
  // --- Categories ---
  listCategories(includeInactive: boolean) {
    return prisma.inventoryCategory.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: { name: 'asc' },
    });
  },
  findCategoryById(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).inventoryCategory.findUnique({ where: { id } });
  },
  findCategoryByName(name: string) {
    return prisma.inventoryCategory.findFirst({ where: { name } });
  },
  createCategory(data: CreateInventoryCategoryData) {
    return prisma.inventoryCategory.create({ data });
  },
  updateCategory(id: string, data: UpdateInventoryCategoryData, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).inventoryCategory.update({
      where: { id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.code !== undefined && { code: data.code }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
      },
    });
  },

  // --- Units of measure ---
  listUnits(includeInactive: boolean) {
    return prisma.unitOfMeasure.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: { code: 'asc' },
    });
  },
  findUnitById(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).unitOfMeasure.findUnique({ where: { id } });
  },
  findUnitByCode(code: string) {
    return prisma.unitOfMeasure.findUnique({ where: { code } });
  },
  createUnit(data: CreateUnitOfMeasureData) {
    return prisma.unitOfMeasure.create({
      data: {
        code: data.code,
        name: data.name,
        dimension: data.dimension,
        isBaseUnit: data.isBaseUnit ?? false,
        createdBy: data.createdBy ?? null,
      },
    });
  },
  updateUnit(id: string, data: UpdateUnitOfMeasureData, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).unitOfMeasure.update({
      where: { id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
      },
    });
  },

  // --- Unit conversions ---
  listConversions() {
    return prisma.unitConversion.findMany({
      include: {
        fromUnit: { select: { id: true, code: true } },
        toUnit: { select: { id: true, code: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  },
  findConversion(fromUnitId: string, toUnitId: string, client: Prisma.TransactionClient = prisma) {
    return client.unitConversion.findUnique({ where: { fromUnitId_toUnitId: { fromUnitId, toUnitId } } });
  },
  createConversion(data: CreateUnitConversionData) {
    return prisma.unitConversion.create({
      data: { fromUnitId: data.fromUnitId, toUnitId: data.toUnitId, factor: data.factor, createdBy: data.createdBy ?? null },
    });
  },

  // --- Item-specific unit conversions (TASK 115, enriched TASK 121) ---
  listItemConversions(inventoryItemId: string) {
    return prisma.inventoryItemUnitConversion.findMany({
      where: { inventoryItemId },
      include: itemConversionInclude,
      orderBy: { createdAt: 'asc' },
    });
  },
  findItemConversionById(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).inventoryItemUnitConversion.findUnique({ where: { id }, include: itemConversionInclude });
  },
  findItemConversion(inventoryItemId: string, fromUnitId: string, toUnitId: string, client: Prisma.TransactionClient = prisma) {
    return client.inventoryItemUnitConversion.findUnique({
      where: { inventoryItemId_fromUnitId_toUnitId: { inventoryItemId, fromUnitId, toUnitId } },
    });
  },
  createItemConversion(data: CreateInventoryItemUnitConversionData) {
    return prisma.inventoryItemUnitConversion.create({
      data: { inventoryItemId: data.inventoryItemId, fromUnitId: data.fromUnitId, toUnitId: data.toUnitId, factor: data.factor },
      include: itemConversionInclude,
    });
  },
  updateItemConversion(id: string, data: UpdateInventoryItemUnitConversionData, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).inventoryItemUnitConversion.update({ where: { id }, data: { factor: data.factor }, include: itemConversionInclude });
  },
  deleteItemConversion(id: string) {
    return prisma.inventoryItemUnitConversion.delete({ where: { id } });
  },

  // --- Inventory items (the universal identity) ---
  listItems(includeInactive: boolean) {
    return prisma.inventoryItem.findMany({
      where: includeInactive ? {} : { deletedAt: null },
      include: inventoryItemInclude,
      orderBy: { name: 'asc' },
    });
  },
  findItemById(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).inventoryItem.findFirst({ where: { id, deletedAt: null }, include: inventoryItemInclude });
  },
  findItemByName(name: string) {
    return prisma.inventoryItem.findFirst({ where: { name, deletedAt: null } });
  },
  findItemBySku(sku: string) {
    return prisma.inventoryItem.findFirst({ where: { sku, deletedAt: null } });
  },
  findItemByBarcode(barcode: string) {
    return prisma.inventoryItem.findFirst({ where: { barcode, deletedAt: null } });
  },
  createItem(data: CreateInventoryItemData) {
    return prisma.inventoryItem.create({
      data: {
        name: data.name,
        sku: data.sku,
        barcode: data.barcode,
        categoryId: data.categoryId,
        baseUnitId: data.baseUnitId,
        trackInventory: data.trackInventory ?? true,
        createdBy: data.createdBy ?? null,
      },
      include: inventoryItemInclude,
    });
  },
  updateItem(id: string, data: UpdateInventoryItemData, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).inventoryItem.update({
      where: { id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.sku !== undefined && { sku: data.sku }),
        ...(data.barcode !== undefined && { barcode: data.barcode }),
        ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
        ...(data.trackInventory !== undefined && { trackInventory: data.trackInventory }),
      },
      include: inventoryItemInclude,
    });
  },

  // --- Branch assignment (R2 — creates a zero-stock InventoryStock row) ---
  listAssignedBranches(inventoryItemId: string) {
    return prisma.inventoryStock.findMany({
      where: { inventoryItemId },
      include: { branch: { select: { id: true, code: true, name: true, city: true } } },
    });
  },
  findAssignment(branchId: string, inventoryItemId: string) {
    return prisma.inventoryStock.findUnique({ where: { branchId_inventoryItemId: { branchId, inventoryItemId } } });
  },
  /**
   * CR-007 §14.1 — provisioning a branch with a new item creates zero
   * InventoryStock rows worth of movement history: a plain create at
   * quantityOnHand's default (0), no InventoryMovement posted.
   */
  assignToBranch(branchId: string, inventoryItemId: string) {
    return prisma.inventoryStock.create({ data: { branchId, inventoryItemId } });
  },

  /** Symmetric fan-out helpers (CR-007 §20 item 9) — every active, tracked InventoryItem gets a zero-stock InventoryStock row in every branch. */
  listActiveTrackedItemIds(tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.inventoryItem.findMany({
      where: { deletedAt: null, trackInventory: true },
      select: { id: true },
    });
  },
  createStockRows(rows: { branchId: string; inventoryItemId: string }[], tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.inventoryStock.createMany({ data: rows, skipDuplicates: true });
  },

  /** Dry-run support for the branch-inventory-cutover backfill script — how many of the expected (branch, item) rows already exist. */
  countExistingStockRows(branchIds: string[], inventoryItemIds: string[]) {
    if (branchIds.length === 0 || inventoryItemIds.length === 0) return Promise.resolve(0);
    return prisma.inventoryStock.count({
      where: { branchId: { in: branchIds }, inventoryItemId: { in: inventoryItemIds } },
    });
  },

  /** Waste accountability: the write must only accept an active user actually assigned to this branch (frontend picker sources the same-branch list from GET /api/employees?branch_id=). */
  async isActiveUserInBranch(userId: string, branchId: string): Promise<boolean> {
    const assignment = await prisma.userBranchAssignment.findFirst({
      where: { userId, branchId, removedAt: null, user: { isActive: true } },
      select: { id: true },
    });
    return assignment !== null;
  },

  // --- Branch inventory cutover: direct InventoryStock read/write ---

  /**
   * Takes a per-(branch, item) advisory lock and returns the current
   * InventoryStock row, inside the given transaction. Must be called before
   * any read-then-write of quantityOnHand so concurrent operations against
   * the same branch/item serialize instead of racing (same idiom as
   * transactions.service.ts's deductInventoryForSale).
   */
  async lockAndGetStock(branchId: string, inventoryItemId: string, tx: Prisma.TransactionClient) {
    const lockId = inventoryStockLockId(branchId, inventoryItemId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockId})`;
    return tx.inventoryStock.findUnique({ where: { branchId_inventoryItemId: { branchId, inventoryItemId } } });
  },

  /**
   * Absolute set — used only where the caller's new value is itself the
   * authoritative truth being recorded, not a computed offset from the old
   * one. Today that's exactly one case: submitPhysicalCount, where
   * countedQuantity *is* the new on-hand quantity by definition. Every
   * delta-based writer (receive/adjust/waste/transfer) uses
   * incrementStockQuantity below instead.
   */
  updateStockQuantity(branchId: string, inventoryItemId: string, quantityOnHand: Prisma.Decimal, tx: Prisma.TransactionClient) {
    return tx.inventoryStock.update({
      where: { branchId_inventoryItemId: { branchId, inventoryItemId } },
      data: { quantityOnHand, version: { increment: 1 } },
    });
  },

  /**
   * Atomic relative write — `quantityOnHand: { increment: delta }` at the
   * database layer, rather than a locally-computed absolute SET, for the
   * naturally delta-based manual inventory operations (receive/adjust/
   * waste/transfer). `delta` may be negative — Prisma's `increment` accepts
   * a signed value, so this single method covers both directions (waste and
   * transfer-out pass a negated delta). Still called only after
   * lockAndGetStock's advisory lock like updateStockQuantity above, but the
   * DB-level increment is a second, independent guarantee against a lost
   * update even if the lock were ever bypassed — the same pattern
   * transactions.service.ts's deductInventoryForSale already uses for the
   * POS sale-deduction hot path.
   */
  /**
   * `unitCost`, when passed, absolute-sets InventoryStock.unitCost in the
   * same update as the quantity increment (e.g. the newly-computed weighted
   * average from a costed receiving) — omit it for cost-agnostic writers
   * (adjustment/waste/transfer-out) that must not disturb the existing
   * carrying cost.
   */
  incrementStockQuantity(
    branchId: string,
    inventoryItemId: string,
    delta: Prisma.Decimal | number,
    tx: Prisma.TransactionClient,
    unitCost?: Prisma.Decimal,
  ) {
    return tx.inventoryStock.update({
      where: { branchId_inventoryItemId: { branchId, inventoryItemId } },
      data: {
        quantityOnHand: { increment: delta },
        version: { increment: 1 },
        ...(unitCost !== undefined ? { unitCost } : {}),
      },
    });
  },

  async createStockMovement(input: CreateStockMovementInput, tx: Prisma.TransactionClient) {
    const actor = input.performerSnapshot ?? await readPersonDisplay(tx, input.performedByUserId);
    return tx.inventoryStockMovement.create({
      data: {
        branchId: input.branchId,
        inventoryItemId: input.inventoryItemId,
        movementType: input.movementType,
        quantityChange: input.quantityChange,
        quantityBefore: input.quantityBefore,
        quantityAfter: input.quantityAfter,
        unitId: input.unitId,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        notes: input.notes,
        performedByUserId: input.performedByUserId,
        unitCost: input.unitCost,
        totalCost: input.totalCost,
        responsibleUserId: input.responsibleUserId,
        enteredQuantity: input.enteredQuantity,
        enteredUnitId: input.enteredUnitId,
        performedByName: actor?.name,
        performedByRole: actor?.role,
        processedBy: input.processedBy,
        proofKey: input.proofKey,
        proofType: input.proofType,
        recordedAsSupervisorDirect: input.recordedAsSupervisorDirect,
        responsibleStaffName: input.responsibleStaffName,
        pinVerifiedAt: input.pinVerifiedAt,
        staffInvolvedName: input.staffInvolvedName,
      },
      include: stockMovementInclude,
    });
  },

  /** Branch-scoped lookup used to authorize a proof-photo upload/read before touching Storage — mirrors expensesRepository's find-then-assertBranchAccess pattern. */
  findMovementById(id: string) {
    return prisma.inventoryStockMovement.findUnique({ where: { id }, include: stockMovementInclude });
  },

  updateMovementProof(id: string, proofKey: string | null, proofType: InventoryProofType | null) {
    return prisma.inventoryStockMovement.update({ where: { id }, data: { proofKey, proofType }, include: stockMovementInclude });
  },

  /**
   * A TRANSFER_OUT/TRANSFER_IN pair shares one referenceId but proof is only
   * ever uploaded once (against transferOut.id, from the source branch's
   * form) — this resolves the OTHER leg's proof by referenceId instead of
   * requiring a second upload, so both legs' UI can show the same photo.
   * Callers only pass referenceIds whose own row's proofKey is already null,
   * so any match found here necessarily belongs to the sibling leg, not the
   * row itself — no id-exclusion needed. One match per referenceId is kept
   * (a transfer has exactly two legs, at most one of which is ever costed
   * with a proof upload today).
   */
  async findSiblingProofKeysByReferenceIds(referenceIds: string[]): Promise<Map<string, string>> {
    if (referenceIds.length === 0) return new Map();
    const rows = await prisma.inventoryStockMovement.findMany({
      where: { referenceId: { in: referenceIds }, proofKey: { not: null } },
      select: { referenceId: true, proofKey: true },
    });
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.referenceId && row.proofKey && !map.has(row.referenceId)) map.set(row.referenceId, row.proofKey);
    }
    return map;
  },

  /** Batch name lookup for movement/correction history display — InventoryStockMovement.performedByUserId/responsibleUserId are loose references, not Prisma relations (the entity referenced varies), so this is a manual findMany + map, same pattern as reports.repository.ts's recorderIds lookup. */
  findUsersByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    // POS-PERF-P66 — names come from Person, which outlives a deleted account.
    return prisma.person.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, role: true } });
  },

  /**
   * POS-PERF-P25 — batch receipt-number lookup for the Inventory Movements
   * list's "Reference"/"Receipt" columns. InventoryStockMovement.referenceId
   * is a loose reference (same reasoning as findUsersByIds above), scoped by
   * the caller to only the ids whose referenceType is actually 'transaction'
   * — one findMany per page, never per row.
   */
  findTransactionReceiptNumbersByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.transaction.findMany({ where: { id: { in: ids } }, select: { id: true, transactionNumber: true } });
  },

  findMovementActorIds(branchId: string) {
    return prisma.inventoryStockMovement.groupBy({
      by: ['performedByUserId'],
      where: { branchId, performedByUserId: { not: null } },
    });
  },

  findTransferLegs(referenceIds: string[]) {
    return prisma.inventoryStockMovement.findMany({
      where: { referenceType: 'transfer', referenceId: { in: referenceIds }, movementType: { in: ['TRANSFER_IN', 'TRANSFER_OUT'] } },
      select: { referenceId: true, movementType: true, branch: { select: { name: true } } },
    });
  },

  // --- Cost correction (Receiving Simplification V2 §12-15) ---

  /** The one sanctioned direct-mutation path for InventoryStock.unitCost outside the RECEIVING/TRANSFER_IN weighted-average blend. Must be called after lockAndGetStock inside the same transaction. */
  setStockUnitCost(branchId: string, inventoryItemId: string, unitCost: Prisma.Decimal, tx: Prisma.TransactionClient) {
    return tx.inventoryStock.update({
      where: { branchId_inventoryItemId: { branchId, inventoryItemId } },
      data: { unitCost, version: { increment: 1 } },
    });
  },

  async createCostCorrection(data: CreateInventoryCostCorrectionData & { oldUnitCost: Prisma.Decimal | null; quantityOnHand: Prisma.Decimal; valuationDifference: Prisma.Decimal; correctedByUserId: string }, tx: Prisma.TransactionClient) {
    const actor = await readPersonDisplay(tx, data.correctedByUserId);
    return tx.inventoryCostCorrection.create({
      data: {
        branchId: data.branchId,
        inventoryItemId: data.inventoryItemId,
        oldUnitCost: data.oldUnitCost,
        newUnitCost: data.newUnitCost,
        quantityOnHand: data.quantityOnHand,
        valuationDifference: data.valuationDifference,
        reasonCode: data.reasonCode,
        notes: data.notes,
        correctedByUserId: data.correctedByUserId,
        correctedByName: actor?.name,
        correctedByRole: actor?.role,
      },
      include: costCorrectionInclude,
    });
  },

  findCostCorrectionById(id: string) {
    return prisma.inventoryCostCorrection.findUnique({ where: { id }, include: costCorrectionInclude });
  },

  updateCostCorrectionProof(id: string, proofKey: string | null, proofType: InventoryProofType | null) {
    return prisma.inventoryCostCorrection.update({ where: { id }, data: { proofKey, proofType }, include: costCorrectionInclude });
  },

  async findCostCorrections(
    branchId: string,
    filters: { inventoryItemId?: string; page: number; limit: number },
  ) {
    const where: Prisma.InventoryCostCorrectionWhereInput = {
      branchId,
      ...(filters.inventoryItemId && { inventoryItemId: filters.inventoryItemId }),
    };
    const [corrections, total] = await Promise.all([
      prisma.inventoryCostCorrection.findMany({
        where,
        include: costCorrectionInclude,
        orderBy: { createdAt: 'desc' },
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.inventoryCostCorrection.count({ where }),
    ]);
    return { corrections, total };
  },

  /**
   * Batched counterpart to createStockMovement — one round trip for many
   * ledger rows instead of one `create` per row. No `include`/return rows
   * (createMany can't return them); use this only where callers don't need
   * the created movement rows back (e.g. deductInventoryForSale, which
   * already has everything it needs from the paired InventoryStock.update
   * result). unitCost/totalCost must be threaded through here the same as
   * every other field — SALE is this method's only caller, and dropping its
   * cost snapshot silently was the historical-accuracy gap this batch path
   * had relative to createStockMovement's full field set.
   */
  createStockMovements(inputs: CreateStockMovementInput[], tx: Prisma.TransactionClient) {
    return tx.inventoryStockMovement.createMany({
      data: inputs.map((input) => ({
        branchId: input.branchId,
        inventoryItemId: input.inventoryItemId,
        movementType: input.movementType,
        quantityChange: input.quantityChange,
        quantityBefore: input.quantityBefore,
        quantityAfter: input.quantityAfter,
        unitId: input.unitId,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        notes: input.notes,
        performedByUserId: input.performedByUserId,
        unitCost: input.unitCost,
        totalCost: input.totalCost,
        // POS-PERF-P25 — SALE is this method's only caller; applyDeduction
        // now passes the sale's own cashierId here too (same person as
        // performedByUserId for a SALE — there is no separate "accountable
        // staff" distinct from the cashier the way WASTE has one), so the
        // Inventory Movements table's "Responsible Staff" column is never
        // blank for a sale-caused movement. This field was silently dropped
        // by this batched mapping before — createStockMovement (the
        // single-row path) always included it.
        responsibleUserId: input.responsibleUserId,
        performedByName: input.performerSnapshot?.name,
        performedByRole: input.performerSnapshot?.role,
        processedBy: input.processedBy,
      })),
    });
  },

  /** Every active, tracked InventoryItem's stock row at this branch — the sole Branch Inventory list data source (brief §2). */
  findBranchStockRows(branchId: string) {
    return prisma.inventoryStock.findMany({
      where: { branchId, inventoryItem: { deletedAt: null, trackInventory: true } },
      include: { inventoryItem: { include: inventoryItemInclude } },
      orderBy: { inventoryItem: { name: 'asc' } },
    });
  },

  /** SALE-movement quantity consumed per item today (Manila calendar day), for the Branch Inventory list's "Consumed Today" column. */
  async getConsumedTodayByBranch(branchId: string, dayStart: Date, dayEnd: Date): Promise<Map<string, number>> {
    const grouped = await prisma.inventoryStockMovement.groupBy({
      by: ['inventoryItemId'],
      where: { branchId, movementType: 'SALE', createdAt: { gte: dayStart, lte: dayEnd } },
      _sum: { quantityChange: true },
    });
    return new Map(grouped.map((g) => [g.inventoryItemId, Math.abs(g._sum.quantityChange?.toNumber() ?? 0)]));
  },

  findStock(branchId: string, inventoryItemId: string) {
    return prisma.inventoryStock.findUnique({
      where: { branchId_inventoryItemId: { branchId, inventoryItemId } },
      include: { inventoryItem: { include: inventoryItemInclude } },
    });
  },

  async findStockMovements(
    branchId: string,
    filters: {
      inventoryItemId?: string;
      movementType?: InventoryStockMovementType;
      actorId?: string;
      /** Restricts to the movement types belonging to this view category — see STOCK_MOVEMENT_CATEGORY_TYPES. Ignored when movementType is also given (that's the more specific filter). */
      category?: InventoryStockMovementCategory;
      fromDate?: Date;
      toDate?: Date;
      page: number;
      limit: number;
    },
  ) {
    const where: Prisma.InventoryStockMovementWhereInput = {
      branchId,
      ...(filters.inventoryItemId && { inventoryItemId: filters.inventoryItemId }),
      ...(filters.actorId && { performedByUserId: filters.actorId }),
      ...(filters.movementType
        ? { movementType: filters.movementType }
        : filters.category === 'extra_supplies'
          ? { referenceType: EXTRA_SUPPLY_MOVEMENT_REFERENCE }
          : filters.category && {
              movementType: { in: STOCK_MOVEMENT_CATEGORY_TYPES[filters.category] },
              // POS-PERF-P61 — an Extra Supplies deduction is stored as ADJUSTMENT_OUT for
              // old-API compatibility, but it isn't a manual adjustment. The null arm
              // matters: SQL's NOT (x = y) is not true when x is NULL.
              ...(filters.category === 'adjustments' && { OR: [{ referenceType: null }, { referenceType: { not: EXTRA_SUPPLY_MOVEMENT_REFERENCE } }] }),
            }),
      ...((filters.fromDate ?? filters.toDate) && {
        createdAt: {
          ...(filters.fromDate && { gte: filters.fromDate }),
          ...(filters.toDate && { lte: filters.toDate }),
        },
      }),
    };

    const [movements, total] = await Promise.all([
      prisma.inventoryStockMovement.findMany({
        where,
        include: stockMovementInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.inventoryStockMovement.count({ where }),
    ]);

    return { movements, total };
  },
};
