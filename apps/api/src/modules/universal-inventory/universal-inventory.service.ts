import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { Prisma } from '@prisma/client';
import { SOCKET_EVENTS } from '@potato-corner/shared';
import { prisma } from '../../lib/prisma.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import { universalInventoryRepository as repo } from './universal-inventory.repository.js';
import { UniversalInventoryError } from './universal-inventory.types.js';
import { availableStock, classifyStockStatus } from './stock-classification.js';
import { stockAvailabilityService } from '../stock-availability/stock-availability.service.js';
import type { BranchRecipeShortages, RecipeShortage } from '../stock-availability/stock-availability.types.js';
import { branchesRepository } from '../branches/branches.repository.js';
import { personDisplayName, readPersonDisplay } from '../../lib/person-display.js';
import { auditOutboxRepository } from '../audit-outbox/audit-outbox.repository.js';
import { recordAuditLog } from '../../middleware/audit-log.js';
import { hasSharedCatalogAuthority } from '../../lib/catalog-authority.js';
import { notifyBranch, notifySuperAdmin } from '../../lib/notify.js';
import { enqueueRawNotificationJob } from '../../queues/notification.queue.js';
import { convertQuantity } from '../product-components/unit-conversion.util.js';
import { dayBounds } from '../../lib/manila-time.js';
import { blendWeightedAverageCost } from '../../lib/inventory-cost.js';
import { getTransferDestinationBranchIds } from '../../lib/branch-access.js';
import { staffPinRepository } from '../staff-pin/staff-pin.repository.js';
import { inventoryApprovalRepository } from '../inventory-approval/inventory-approval.repository.js';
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
  ReceiveInventoryStockData,
  AdjustInventoryStockData,
  WasteInventoryStockData,
  TransferInventoryStockData,
  PhysicalCountInventoryStockData,
  InventoryStockMovementType,
  InventoryStockMovementCategory,
  CreateInventoryCostCorrectionData,
  InventoryProofType,
} from './universal-inventory.types.js';

type ActorContext = { id: string; role: string };

const INVENTORY_PROOF_BUCKET = 'inventory-proofs';

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9.\-_]/g, '_');
}

export async function getSignedInventoryProofUrl(proofKey: string): Promise<string> {
  const { data, error } = await supabaseAdmin.storage.from(INVENTORY_PROOF_BUCKET).createSignedUrl(proofKey, 60 * 60);
  if (error || !data) throw new UniversalInventoryError('PROOF_URL_FAILED', 'Could not generate proof photo URL', 500);
  return data.signedUrl;
}

/** Re-encodes to webp and uploads under the given key prefix — shared by movement (receiving/waste) and cost-correction proof uploads. Mirrors expensesService.uploadReceipt's compress-then-upload shape. */
export async function uploadInventoryProofImage(
  keyPrefix: string,
  file: { buffer: Buffer; originalname: string },
  previousKey: string | null,
): Promise<string> {
  if (previousKey) {
    const { error: removeError } = await supabaseAdmin.storage.from(INVENTORY_PROOF_BUCKET).remove([previousKey]);
    if (removeError) console.error('Failed to remove old inventory proof object:', removeError);
  }
  const compressed = await sharp(file.buffer).resize({ width: 1200, withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
  const path = `${keyPrefix}/${Date.now()}-${sanitizeFilename(file.originalname)}.webp`;
  const { error } = await supabaseAdmin.storage.from(INVENTORY_PROOF_BUCKET).upload(path, compressed, { contentType: 'image/webp', upsert: true });
  if (error) {
    console.error('Failed to upload inventory proof image to Storage:', error);
    throw new UniversalInventoryError('PROOF_UPLOAD_FAILED', 'Failed to upload the proof image', 502);
  }
  return path;
}

const EVIDENCE_TTL_MS = 30 * 60 * 1000;

/**
 * POS-PERF-P29 — pre-submit blocking evidence upload. Uploads the proof
 * photo immediately (reusing the exact same compress/upload primitive as
 * every other proof upload in this file) and returns an opaque
 * InventoryEvidenceUpload row id ("evidenceKey") that the submit endpoints
 * require and validate server-side — never trusting a client-supplied
 * storage path directly, since that would let a client link an arbitrary
 * object it never actually uploaded (or someone else's) into its own
 * request.
 */
export async function uploadInventoryEvidence(
  branchId: string,
  uploadedByUserId: string,
  file: { buffer: Buffer; originalname: string },
  proofType: InventoryProofType,
): Promise<{ evidenceKey: string; expiresAt: string }> {
  const proofKey = await uploadInventoryProofImage(`evidence/${branchId}`, file, null);
  const expiresAt = new Date(Date.now() + EVIDENCE_TTL_MS);
  const row = await staffPinRepository.createEvidence({ branchId, uploadedByUserId, storageKey: proofKey, proofType, expiresAt });
  return { evidenceKey: row.id, expiresAt: expiresAt.toISOString() };
}

/**
 * Validate and atomically consume an evidenceKey for the given actor/branch,
 * returning the storage key/type to link into the created request or
 * movement. Throws a distinct error for not-found/wrong-owner/wrong-branch/
 * expired/already-consumed, mirroring staffPinService.consumeVerification's
 * error granularity.
 */
export async function consumeInventoryEvidence(
  evidenceKey: string,
  actorUserId: string,
  branchId: string,
): Promise<{ proofKey: string; proofType: InventoryProofType }> {
  const evidence = await staffPinRepository.findEvidenceById(evidenceKey);
  if (!evidence) throw new UniversalInventoryError('EVIDENCE_NOT_FOUND', 'Proof photo not found — please upload it again', 422);
  if (evidence.uploadedByUserId !== actorUserId || evidence.branchId !== branchId) {
    throw new UniversalInventoryError('EVIDENCE_NOT_FOUND', 'Proof photo not found — please upload it again', 422);
  }
  if (evidence.consumedAt) {
    throw new UniversalInventoryError('EVIDENCE_ALREADY_CONSUMED', 'This proof photo was already used for another submission — please upload a new one', 422);
  }
  if (evidence.expiresAt.getTime() < Date.now()) {
    throw new UniversalInventoryError('EVIDENCE_EXPIRED', 'This proof photo upload expired — please upload it again', 422);
  }
  const consumed = await prisma.$transaction((tx) => staffPinRepository.markEvidenceConsumedIfUnconsumed(evidence.id, tx));
  if (!consumed) {
    throw new UniversalInventoryError('EVIDENCE_ALREADY_CONSUMED', 'This proof photo was already used for another submission — please upload a new one', 422);
  }
  return { proofKey: evidence.storageKey, proofType: evidence.proofType as InventoryProofType };
}

/** Periodic sweep of abandoned (never-linked, past-TTL) evidence rows — see server.ts's scheduleEvidenceSweep. Never touches a row with consumedAt set, i.e. never an object already linked to a request/movement. */
export async function sweepExpiredInventoryEvidence(limit = 100): Promise<number> {
  const expired = await staffPinRepository.findExpiredUnconsumedEvidence(new Date(), limit);
  if (expired.length === 0) return 0;
  const { error } = await supabaseAdmin.storage.from(INVENTORY_PROOF_BUCKET).remove(expired.map((row) => row.storageKey));
  if (error) console.error('Failed to remove expired inventory evidence objects from Storage:', error);
  await staffPinRepository.deleteEvidenceRows(expired.map((row) => row.id));
  return expired.length;
}

function toCategoryResponse(category: {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: category.id,
    name: category.name,
    code: category.code,
    description: category.description,
    is_active: category.isActive,
    created_at: category.createdAt.toISOString(),
    updated_at: category.updatedAt.toISOString(),
  };
}

function toUnitResponse(unit: {
  id: string;
  code: string;
  name: string;
  dimension: string;
  isBaseUnit: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: unit.id,
    code: unit.code,
    name: unit.name,
    dimension: unit.dimension,
    is_base_unit: unit.isBaseUnit,
    is_active: unit.isActive,
    created_at: unit.createdAt.toISOString(),
    updated_at: unit.updatedAt.toISOString(),
  };
}

function toConversionResponse(conversion: {
  id: string;
  fromUnitId: string;
  toUnitId: string;
  factor: { toNumber(): number };
  createdAt: Date;
}) {
  return {
    id: conversion.id,
    from_unit_id: conversion.fromUnitId,
    to_unit_id: conversion.toUnitId,
    factor: conversion.factor.toNumber(),
    created_at: conversion.createdAt.toISOString(),
  };
}

function toItemConversionResponse(conversion: {
  id: string;
  inventoryItemId: string;
  fromUnitId: string;
  toUnitId: string;
  factor: { toNumber(): number };
  createdAt: Date;
  updatedAt: Date;
  fromUnit: { code: string; name: string };
  toUnit: { code: string; name: string };
}) {
  return {
    id: conversion.id,
    inventory_item_id: conversion.inventoryItemId,
    from_unit_id: conversion.fromUnitId,
    from_unit_code: conversion.fromUnit.code,
    from_unit_name: conversion.fromUnit.name,
    to_unit_id: conversion.toUnitId,
    to_unit_code: conversion.toUnit.code,
    to_unit_name: conversion.toUnit.name,
    factor: conversion.factor.toNumber(),
    created_at: conversion.createdAt.toISOString(),
    updated_at: conversion.updatedAt.toISOString(),
  };
}

function toItemResponse(item: {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  categoryId: string | null;
  baseUnitId: string;
  trackInventory: boolean;
  createdAt: Date;
  updatedAt: Date;
  category?: { id: string; name: string } | null;
  baseUnit?: { id: string; code: string; name: string };
}) {
  return {
    id: item.id,
    name: item.name,
    sku: item.sku,
    barcode: item.barcode,
    category_id: item.categoryId,
    category_name: item.category?.name ?? null,
    base_unit_id: item.baseUnitId,
    base_unit_code: item.baseUnit?.code ?? null,
    track_inventory: item.trackInventory,
    created_at: item.createdAt.toISOString(),
    updated_at: item.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Branch inventory cutover — direct InventoryStock operations (brief §1-9).
// ---------------------------------------------------------------------------

interface StockMovementRow {
  id: string;
  branchId: string;
  inventoryItemId: string;
  inventoryItem: { name: string };
  movementType: string;
  quantityChange: { toNumber(): number };
  quantityBefore: { toNumber(): number };
  quantityAfter: { toNumber(): number };
  unitId: string | null;
  unit: { code: string } | null;
  referenceType: string | null;
  referenceId: string | null;
  notes: string | null;
  performedByUserId: string | null;
  performedByName?: string | null;
  performedByRole?: string | null;
  processedBy?: string | null;
  unitCost: { toNumber(): number } | null;
  totalCost: { toNumber(): number } | null;
  responsibleUserId: string | null;
  enteredQuantity: { toNumber(): number } | null;
  enteredUnitId: string | null;
  enteredUnit: { code: string } | null;
  proofKey: string | null;
  recordedAsSupervisorDirect?: boolean;
  responsibleStaffName?: string | null;
  pinVerifiedAt?: Date | null;
  staffInvolvedName?: string | null;
  createdAt: Date;
}

/**
 * `enrichment` carries fields only the history list resolves (signed proof
 * URL, performer/responsible display names) — write endpoints (receive/
 * waste/adjust/transfer/physicalCount) call this with no enrichment since a
 * freshly-created movement never has a proof yet (photos attach via a
 * separate follow-up call) and don't need names in their own response.
 */
function toStockMovementResponse(
  row: StockMovementRow,
  enrichment?: {
    proofUrl?: string | null;
    performedByName?: string | null;
    performedByRole?: string | null;
    responsibleUserName?: string | null;
    receiptNumber?: string | null;
    linkedRequestId?: string | null;
    reviewedByName?: string | null;
    reviewedByRole?: string | null;
    transferSource?: string;
    transferDestination?: string;
  },
) {
  return {
    id: row.id,
    branch_id: row.branchId,
    inventory_item_id: row.inventoryItemId,
    inventory_item_name: row.inventoryItem.name,
    movement_type: row.movementType,
    quantity_change: row.quantityChange.toNumber(),
    quantity_before: row.quantityBefore.toNumber(),
    quantity_after: row.quantityAfter.toNumber(),
    unit_id: row.unitId,
    unit_code: row.unit?.code ?? null,
    reference_type: row.referenceType,
    reference_id: row.referenceId,
    notes: row.notes,
    performed_by_user_id: row.performedByUserId,
    unit_cost: row.unitCost?.toNumber() ?? null,
    total_cost: row.totalCost?.toNumber() ?? null,
    responsible_user_id: row.responsibleUserId,
    entered_quantity: row.enteredQuantity?.toNumber() ?? null,
    entered_unit_id: row.enteredUnitId,
    entered_unit_code: row.enteredUnit?.code ?? null,
    proof_url: enrichment?.proofUrl ?? null,
    performed_by_name: row.performedByName ?? enrichment?.performedByName ?? null,
    performed_by_role: row.performedByRole ?? enrichment?.performedByRole ?? null,
    processed_by: row.processedBy ?? null,
    responsible_user_name: (row.pinVerifiedAt ? row.responsibleStaffName : null) ?? enrichment?.responsibleUserName ?? null,
    receipt_number: enrichment?.receiptNumber ?? null,
    recorded_as_supervisor_direct: row.recordedAsSupervisorDirect,
    responsible_staff_name: row.responsibleStaffName,
    pin_verified_at: row.pinVerifiedAt?.toISOString() ?? null,
    // POS-PERF-P33R — distinct, never-verified free-text attribution; see schema.prisma's InventoryStockMovement doc comment.
    staff_involved_name: row.staffInvolvedName,
    linked_request_id: enrichment?.linkedRequestId ?? null,
    reviewed_by_name: enrichment?.reviewedByName ?? null,
    reviewed_by_role: enrichment?.reviewedByRole ?? null,
    transfer_source: enrichment?.transferSource ?? null,
    transfer_destination: enrichment?.transferDestination ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

interface CostCorrectionRow {
  id: string;
  branchId: string;
  branch: { name: string };
  inventoryItemId: string;
  inventoryItem: { name: string };
  oldUnitCost: { toNumber(): number } | null;
  newUnitCost: { toNumber(): number };
  quantityOnHand: { toNumber(): number };
  valuationDifference: { toNumber(): number };
  reasonCode: string;
  notes: string | null;
  proofKey: string | null;
  correctedByUserId: string;
  correctedByName?: string | null;
  correctedByRole?: string | null;
  createdAt: Date;
}

function toCostCorrectionResponse(row: CostCorrectionRow, enrichment: { correctedByName: string | null; correctedByRole?: string; proofUrl: string | null }) {
  return {
    id: row.id,
    branch_id: row.branchId,
    branch_name: row.branch.name,
    inventory_item_id: row.inventoryItemId,
    inventory_item_name: row.inventoryItem.name,
    old_unit_cost: row.oldUnitCost?.toNumber() ?? null,
    new_unit_cost: row.newUnitCost.toNumber(),
    quantity_on_hand: row.quantityOnHand.toNumber(),
    valuation_difference: row.valuationDifference.toNumber(),
    reason_code: row.reasonCode,
    notes: row.notes,
    proof_url: enrichment.proofUrl,
    corrected_by_user_id: row.correctedByUserId,
    corrected_by_name: row.correctedByName ?? enrichment.correctedByName ?? 'Not recorded',
    corrected_by_role: row.correctedByRole ?? enrichment.correctedByRole ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

export { classifyStockStatus };

interface StockRow {
  inventoryItemId: string;
  quantityOnHand: { toNumber(): number };
  quantityReserved: { toNumber(): number };
  lowStockThreshold: { toNumber(): number } | null;
  criticalThreshold: { toNumber(): number } | null;
  unitCost: { toNumber(): number } | null;
  inventoryItem: {
    name: string;
    sku: string | null;
    category?: { name: string } | null;
    baseUnit: { id: string; code: string };
    unitCost: { toNumber(): number } | null;
  };
}

function toStockRowResponse(row: StockRow) {
  const quantity = row.quantityOnHand.toNumber();
  const reserved = row.quantityReserved.toNumber();
  // POS-PERF-P15R2 — "available" (sellable) stock is on-hand minus what
  // pending sales have already reserved; readiness status (healthy/low/
  // critical) is evaluated against *available*, matching the same
  // on-hand-minus-reserved check the checkout/adjust/waste/transfer/physical-
  // count writers use (see submitPhysicalCount above). quantity_on_hand and
  // inventory_value stay the full physical/accounting count — reservations
  // never get subtracted from valuation or the physical-stock figure itself,
  // only from the "is this low?" judgment.
  const available = availableStock(quantity, reserved);
  const lowThreshold = row.lowStockThreshold?.toNumber() ?? null;
  const criticalThreshold = row.criticalThreshold?.toNumber() ?? null;
  // Branch-specific InventoryStock.unitCost overrides InventoryItem.unitCost
  // (the item-level default) — null means "cost not initialized", never 0.
  const avgUnitCost = row.unitCost?.toNumber() ?? row.inventoryItem.unitCost?.toNumber() ?? null;
  return {
    inventory_item_id: row.inventoryItemId,
    name: row.inventoryItem.name,
    sku: row.inventoryItem.sku,
    category_name: row.inventoryItem.category?.name ?? null,
    base_unit_id: row.inventoryItem.baseUnit.id,
    base_unit_code: row.inventoryItem.baseUnit.code,
    quantity_on_hand: quantity,
    quantity_reserved: reserved,
    quantity_available: available,
    low_stock_threshold: lowThreshold,
    critical_threshold: criticalThreshold,
    status: classifyStockStatus(available, lowThreshold, criticalThreshold),
    avg_unit_cost: avgUnitCost,
    inventory_value: avgUnitCost !== null ? Math.round(avgUnitCost * quantity * 100) / 100 : null,
  };
}

function toRecipeShortageResponse(shortage: RecipeShortage | undefined) {
  if (!shortage) return null;
  return {
    required: shortage.required,
    deficit: shortage.deficit,
    unit_code: shortage.unitCode,
    affected: shortage.affected.map((entry) => ({
      product_id: entry.productId,
      product_name: entry.productName,
      variant_id: entry.variantId,
      variant_name: entry.variantName,
      choice_name: entry.choiceName,
      choice_kind: entry.choiceKind,
      required: entry.required,
      deficit: entry.deficit,
      blocks_size: entry.blocksSize,
    })),
  };
}

function toRecipeSetupIssues(shortages: BranchRecipeShortages) {
  return shortages.setupIssues.map((issue) => ({
    inventory_item_id: issue.inventoryItemId,
    name: issue.name,
    reason: issue.reason,
    product_name: issue.productName,
    variant_name: issue.variantName,
  }));
}

/** Same low_stock_alert job the legacy path enqueues — fire-and-forget, never fails an already-committed movement. Null threshold means "no alerting configured for this item/branch", not "always alert". */
export async function notifyIfLowStock(params: {
  branchId: string;
  inventoryItemId: string;
  itemName: string;
  quantityAfter: number;
  lowStockThreshold: number | null;
  criticalThreshold: number | null;
}): Promise<void> {
  if (params.lowStockThreshold === null || params.quantityAfter > params.lowStockThreshold) return;
  try {
    await enqueueRawNotificationJob('low_stock_alert', {
      branchId: params.branchId,
      inventoryItemId: params.inventoryItemId,
      itemName: params.itemName,
      currentStock: params.quantityAfter,
      lowStockThreshold: params.lowStockThreshold,
      criticalThreshold: params.criticalThreshold,
      severity: params.criticalThreshold !== null && params.quantityAfter <= params.criticalThreshold ? 'critical' : 'low',
    });
  } catch (error) {
    console.error(`Failed to enqueue low-stock alert for inventory item ${params.inventoryItemId}:`, error);
  }
}

// ---------------------------------------------------------------------------
// POS-PERF-P28 — tx-scoped apply logic extracted from receiveStock/
// adjustStock/submitPhysicalCount's own transaction bodies (unchanged
// otherwise), so the inventory-approval module's approve step can run the
// exact same validated lock/write/ledger sequence inside ITS OWN transaction
// (the approval-row status flip and the stock write must commit or roll back
// together) instead of re-implementing it. receiveStock/adjustStock/
// submitPhysicalCount below still call these directly, wrapped in their own
// prisma.$transaction, for any caller that reaches them without going
// through approval (today: none — see the module's router).
// ---------------------------------------------------------------------------

export async function applyReceivingInTx(
  tx: Prisma.TransactionClient,
  params: {
    responsibleUserId?: string;
    branchId: string;
    inventoryItemId: string;
    baseUnitId: string;
    baseQuantity: Prisma.Decimal;
    unitCostPerBaseUnit: Prisma.Decimal | null;
    totalCost: Prisma.Decimal | null;
    deliveryReference?: string;
    notes?: string;
    performedByUserId: string;
    performerSnapshot?: import('./universal-inventory.repository.js').CreateStockMovementInput['performerSnapshot'];
    enteredQuantity: number;
    enteredUnitId: string;
    proofKey?: string;
    proofType?: InventoryProofType;
    recordedAsSupervisorDirect?: boolean;
    responsibleStaffName?: string;
    pinVerifiedAt?: Date;
  },
) {
  const stock = await repo.lockAndGetStock(params.branchId, params.inventoryItemId, tx);
  if (!stock) {
    throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', 'No InventoryStock row exists for this branch/item — provisioning has not completed', 404);
  }
  const quantityBefore = stock.quantityOnHand;
  const newAverageCost =
    params.unitCostPerBaseUnit !== null
      ? blendWeightedAverageCost(quantityBefore, stock.unitCost, params.baseQuantity, params.unitCostPerBaseUnit)
      : undefined;
  const updated = await repo.incrementStockQuantity(params.branchId, params.inventoryItemId, params.baseQuantity, tx, newAverageCost);
  const quantityAfter = updated.quantityOnHand;
  return repo.createStockMovement(
    {
      branchId: params.branchId,
      inventoryItemId: params.inventoryItemId,
      movementType: 'RECEIVING',
      quantityChange: params.baseQuantity,
      quantityBefore,
      quantityAfter,
      unitId: params.baseUnitId,
      referenceType: params.deliveryReference ? 'delivery' : undefined,
      referenceId: params.deliveryReference,
      notes: params.notes,
      performedByUserId: params.performedByUserId,
      performerSnapshot: params.performerSnapshot,
      responsibleUserId: params.responsibleUserId,
      unitCost: params.unitCostPerBaseUnit,
      totalCost: params.totalCost,
      enteredQuantity: params.enteredQuantity,
      enteredUnitId: params.enteredUnitId,
      proofKey: params.proofKey,
      proofType: params.proofType,
      recordedAsSupervisorDirect: params.recordedAsSupervisorDirect,
      responsibleStaffName: params.responsibleStaffName,
      pinVerifiedAt: params.pinVerifiedAt,
    },
    tx,
  );
}

export async function applyAdjustmentInTx(
  tx: Prisma.TransactionClient,
  params: {
    responsibleUserId?: string;
    branchId: string;
    inventoryItemId: string;
    baseUnitId: string;
    quantityDelta: number;
    reasonCode: string;
    notes?: string;
    performedByUserId: string;
    performerSnapshot?: import('./universal-inventory.repository.js').CreateStockMovementInput['performerSnapshot'];
    proofKey?: string;
    proofType?: InventoryProofType;
    recordedAsSupervisorDirect?: boolean;
    responsibleStaffName?: string;
    pinVerifiedAt?: Date;
    staffInvolvedName?: string;
  },
) {
  const pullout = params.reasonCode === 'stock_return' || params.reasonCode === 'stock_removal';
  if (pullout && params.quantityDelta >= 0) {
    throw new UniversalInventoryError('PULLOUT_REQUIRES_OUTFLOW', 'A stock return or removal must decrease stock.', 422);
  }
  const stock = await repo.lockAndGetStock(params.branchId, params.inventoryItemId, tx);
  if (!stock) {
    throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', 'No InventoryStock row exists for this branch/item — provisioning has not completed', 404);
  }
  const quantityBefore = stock.quantityOnHand;
  if (params.quantityDelta < 0 && quantityBefore.minus(stock.quantityReserved).plus(params.quantityDelta).lessThan(0)) {
    throw new UniversalInventoryError('INSUFFICIENT_STOCK', 'Adjustment would take available stock below zero (some stock is reserved for pending sales)', 409);
  }
  if (quantityBefore.plus(params.quantityDelta).lessThan(0)) {
    throw new UniversalInventoryError('INSUFFICIENT_STOCK', 'Adjustment would take stock below zero', 409);
  }
  const updated = await repo.incrementStockQuantity(params.branchId, params.inventoryItemId, params.quantityDelta, tx);
  const quantityAfter = updated.quantityOnHand;
  return repo.createStockMovement(
    {
      branchId: params.branchId,
      inventoryItemId: params.inventoryItemId,
      movementType: params.quantityDelta > 0 ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT',
      quantityChange: params.quantityDelta,
      quantityBefore,
      quantityAfter,
      unitId: params.baseUnitId,
      referenceType: pullout ? params.reasonCode : undefined,
      referenceId: pullout ? randomUUID() : undefined,
      unitCost: stock.unitCost ?? undefined,
      totalCost: stock.unitCost?.times(Math.abs(params.quantityDelta)).toDecimalPlaces(4),
      notes: `Reason: ${params.reasonCode}${params.notes ? ` — ${params.notes}` : ''}`,
      performedByUserId: params.performedByUserId,
      performerSnapshot: params.performerSnapshot,
      responsibleUserId: params.responsibleUserId,
      proofKey: params.proofKey,
      proofType: params.proofType,
      recordedAsSupervisorDirect: params.recordedAsSupervisorDirect,
      responsibleStaffName: params.responsibleStaffName,
      pinVerifiedAt: params.pinVerifiedAt,
      staffInvolvedName: params.staffInvolvedName,
    },
    tx,
  );
}

/**
 * POS-PERF-P29 — extracted from wasteStock's transaction body so the same
 * locked-read/validate/write primitive can be reused by the Pending Review
 * approval path (inventory-approval.service.ts#applyWaste) once waste
 * starts routing through approval for branch/staff actors, exactly the way
 * applyReceivingInTx/applyAdjustmentInTx are already shared between direct
 * writes and applyApprovedRequest.
 */
export async function applyWasteInTx(
  tx: Prisma.TransactionClient,
  params: {
    branchId: string;
    inventoryItemId: string;
    baseUnitId: string;
    baseQuantity: Prisma.Decimal;
    reasonCode: string;
    notes?: string;
    performedByUserId: string;
    performerSnapshot?: import('./universal-inventory.repository.js').CreateStockMovementInput['performerSnapshot'];
    responsibleUserId?: string;
    enteredQuantity: number;
    enteredUnitId: string;
    proofKey?: string;
    proofType?: InventoryProofType;
    recordedAsSupervisorDirect?: boolean;
    responsibleStaffName?: string;
    pinVerifiedAt?: Date;
    staffInvolvedName?: string;
  },
) {
  const stock = await repo.lockAndGetStock(params.branchId, params.inventoryItemId, tx);
  if (!stock) {
    throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', 'No InventoryStock row exists for this branch/item — provisioning has not completed', 404);
  }
  const quantityBefore = stock.quantityOnHand;
  if (quantityBefore.minus(stock.quantityReserved).minus(params.baseQuantity).lessThan(0)) {
    throw new UniversalInventoryError('INSUFFICIENT_STOCK', 'Waste quantity exceeds available stock (some stock is reserved for pending sales)', 409);
  }
  if (quantityBefore.minus(params.baseQuantity).lessThan(0)) {
    throw new UniversalInventoryError('INSUFFICIENT_STOCK', 'Waste quantity exceeds current stock', 409);
  }
  const unitCost = stock.unitCost;
  const totalCost = unitCost ? unitCost.mul(params.baseQuantity) : null;
  const updated = await repo.incrementStockQuantity(params.branchId, params.inventoryItemId, params.baseQuantity.negated(), tx);
  const quantityAfter = updated.quantityOnHand;
  return repo.createStockMovement(
    {
      branchId: params.branchId,
      inventoryItemId: params.inventoryItemId,
      movementType: 'WASTE',
      quantityChange: params.baseQuantity.negated(),
      quantityBefore,
      quantityAfter,
      unitId: params.baseUnitId,
      notes: `Reason: ${params.reasonCode}${params.notes ? ` — ${params.notes}` : ''}`,
      performedByUserId: params.performedByUserId,
      performerSnapshot: params.performerSnapshot,
      responsibleUserId: params.responsibleUserId,
      enteredQuantity: params.enteredQuantity,
      enteredUnitId: params.enteredUnitId,
      unitCost: unitCost ?? undefined,
      totalCost: totalCost ?? undefined,
      proofKey: params.proofKey,
      proofType: params.proofType,
      recordedAsSupervisorDirect: params.recordedAsSupervisorDirect,
      responsibleStaffName: params.responsibleStaffName,
      pinVerifiedAt: params.pinVerifiedAt,
      staffInvolvedName: params.staffInvolvedName,
    },
    tx,
  );
}

/**
 * Staleness guard for the approval path only (receiveStock/adjustStock's own
 * direct callers never pass expectedStockVersion — submission didn't exist
 * before approval, so there's nothing to compare against). When provided and
 * it no longer matches the locked row's current version, something else
 * moved this stock after the count was submitted — throws instead of
 * silently overwriting a count taken before those later movements.
 */
export async function applyPhysicalCountLineInTx(
  tx: Prisma.TransactionClient,
  params: {
    branchId: string;
    inventoryItemId: string;
    baseUnitId: string;
    countedQuantity: number;
    notes?: string;
    performedByUserId: string;
    performerSnapshot?: import('./universal-inventory.repository.js').CreateStockMovementInput['performerSnapshot'];
    expectedStockVersion?: number;
  },
) {
  const stock = await repo.lockAndGetStock(params.branchId, params.inventoryItemId, tx);
  if (!stock) {
    throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', `No InventoryStock row exists for branch/item ${params.inventoryItemId}`, 404);
  }
  if (params.expectedStockVersion !== undefined && stock.version !== params.expectedStockVersion) {
    throw new UniversalInventoryError(
      'STALE_PHYSICAL_COUNT',
      'Stock has changed since this count was submitted — a fresh recount is required before it can be approved.',
      409,
    );
  }
  const quantityBefore = stock.quantityOnHand;
  const quantityAfter = new Prisma.Decimal(params.countedQuantity);
  const varianceAmount = quantityAfter.minus(quantityBefore);

  if (quantityAfter.lessThan(stock.quantityReserved)) {
    throw new UniversalInventoryError(
      'PHYSICAL_COUNT_BELOW_RESERVED',
      `Counted quantity (${quantityAfter.toNumber()}) is below the ${stock.quantityReserved.toNumber()} units already reserved for pending sales at this branch. Those sales must complete, be voided, or their jobs retried before this count can be accepted.`,
      409,
    );
  }

  await repo.updateStockQuantity(params.branchId, params.inventoryItemId, quantityAfter, tx);

  let movement = null;
  if (!varianceAmount.isZero()) {
    movement = await repo.createStockMovement(
      {
        branchId: params.branchId,
        inventoryItemId: params.inventoryItemId,
        movementType: 'PHYSICAL_COUNT',
        quantityChange: varianceAmount,
        quantityBefore,
        quantityAfter,
        unitId: params.baseUnitId,
        notes: params.notes,
        performedByUserId: params.performedByUserId,
      performerSnapshot: params.performerSnapshot,
      },
      tx,
    );
  }

  return { previousQuantity: quantityBefore.toNumber(), variance: varianceAmount.toNumber(), movement };
}

async function auditSetupEdit<T extends Record<string, unknown>>(
  entry: { action: string; entityType: string; entityId: string; actor: ActorContext; ipAddress: string | null },
  fields: readonly (keyof T & string)[],
  edit: (tx: Prisma.TransactionClient) => Promise<{ before: T; after: T }>,
) {
  return prisma.$transaction(async (tx) => {
    const { before, after } = await edit(tx);
    const changed = fields.filter((field) => before[field] !== after[field]);
    if (changed.length > 0) {
      const editor = await readPersonDisplay(tx, entry.actor.id);
      await auditOutboxRepository.enqueue(tx, [{
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        actorId: entry.actor.id,
        actorRole: entry.actor.role,
        ipAddress: entry.ipAddress,
        beforeState: Object.fromEntries(changed.map((field) => [field, before[field]])),
        afterState: {
          ...Object.fromEntries(changed.map((field) => [field, after[field]])),
          editor_name: editor?.name ?? null,
        },
      }]);
    }
    return after;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export const universalInventoryService = {
  // --- Categories ---
  async listCategories(includeInactive: boolean) {
    const categories = await repo.listCategories(includeInactive);
    return categories.map(toCategoryResponse);
  },

  async createCategory(data: CreateInventoryCategoryData, actor: ActorContext, ipAddress: string | null) {
    const existing = await repo.findCategoryByName(data.name);
    if (existing) throw new UniversalInventoryError('CATEGORY_NAME_CONFLICT', `A category named "${data.name}" already exists`, 409);

    const category = await repo.createCategory({ ...data, createdBy: actor.id });
    const response = toCategoryResponse(category);

    await recordAuditLog({
      action: 'INVENTORY_CATEGORY_CREATED',
      entityType: 'inventory_category',
      entityId: category.id,
      actorId: actor.id,
      actorRole: actor.role,
      afterState: response,
      ipAddress,
    });

    return response;
  },

  async updateCategory(id: string, data: UpdateInventoryCategoryData, actor: ActorContext, ipAddress: string | null) {
    const before = await repo.findCategoryById(id);
    if (!before) throw new UniversalInventoryError('CATEGORY_NOT_FOUND', 'Inventory category not found', 404);
    // POS-PERF-P35 — a supervisor may edit only a category they themselves
    // created; a shared/historical category (createdBy null, or owned by
    // another supervisor) is not editable here — create a new one instead.
    if (!(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('CATEGORY_UPDATE_FORBIDDEN', 'You may only edit an inventory category an active branch assignment gives you authority over', 403);
    }

    return auditSetupEdit(
      { action: 'INVENTORY_CATEGORY_UPDATED', entityType: 'inventory_category', entityId: id, actor, ipAddress },
      ['name', 'code', 'description', 'is_active'],
      async (tx) => {
        const current = await repo.findCategoryById(id, tx);
        if (!current) throw new UniversalInventoryError('CATEGORY_NOT_FOUND', 'Inventory category not found', 404);
        const updated = await repo.updateCategory(id, data, tx);
        return { before: toCategoryResponse(current), after: toCategoryResponse(updated) };
      },
    );
  },

  // --- Units of measure ---
  async listUnits(includeInactive: boolean) {
    const units = await repo.listUnits(includeInactive);
    return units.map(toUnitResponse);
  },

  async createUnit(data: CreateUnitOfMeasureData, actor: ActorContext, ipAddress: string | null) {
    const existing = await repo.findUnitByCode(data.code);
    if (existing) throw new UniversalInventoryError('UNIT_CODE_CONFLICT', `A unit with code "${data.code}" already exists`, 409);

    const unit = await repo.createUnit({ ...data, createdBy: actor.id });
    const response = toUnitResponse(unit);

    await recordAuditLog({
      action: 'UNIT_OF_MEASURE_CREATED',
      entityType: 'unit_of_measure',
      entityId: unit.id,
      actorId: actor.id,
      actorRole: actor.role,
      afterState: response,
      ipAddress,
    });

    return response;
  },

  async updateUnit(id: string, data: UpdateUnitOfMeasureData, actor: ActorContext, ipAddress: string | null) {
    const before = await repo.findUnitById(id);
    if (!before) throw new UniversalInventoryError('UNIT_NOT_FOUND', 'Unit of measure not found', 404);
    // POS-PERF-P35 — see updateCategory's ownership check above.
    if (!(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('UNIT_UPDATE_FORBIDDEN', 'You may only edit a unit of measure an active branch assignment gives you authority over', 403);
    }

    return auditSetupEdit(
      { action: 'UNIT_OF_MEASURE_UPDATED', entityType: 'unit_of_measure', entityId: id, actor, ipAddress },
      ['name', 'is_active'],
      async (tx) => {
        const current = await repo.findUnitById(id, tx);
        if (!current) throw new UniversalInventoryError('UNIT_NOT_FOUND', 'Unit of measure not found', 404);
        const updated = await repo.updateUnit(id, data, tx);
        return { before: toUnitResponse(current), after: toUnitResponse(updated) };
      },
    );
  },

  // --- Unit conversions ---
  async listConversions() {
    const conversions = await repo.listConversions();
    return conversions.map(toConversionResponse);
  },

  async createConversion(data: CreateUnitConversionData, actor: ActorContext, ipAddress: string | null) {
    if (data.fromUnitId === data.toUnitId) {
      throw new UniversalInventoryError('CONVERSION_SAME_UNIT', 'from_unit_id and to_unit_id must differ', 422);
    }
    const [fromUnit, toUnit] = await Promise.all([repo.findUnitById(data.fromUnitId), repo.findUnitById(data.toUnitId)]);
    if (!fromUnit || !toUnit) throw new UniversalInventoryError('UNIT_NOT_FOUND', 'from_unit_id or to_unit_id does not exist', 404);
    if (fromUnit.dimension !== toUnit.dimension) {
      throw new UniversalInventoryError('CONVERSION_DIMENSION_MISMATCH', 'Units must share the same dimension to convert between them', 422);
    }

    const existing = await repo.findConversion(data.fromUnitId, data.toUnitId);
    if (existing) throw new UniversalInventoryError('CONVERSION_ALREADY_EXISTS', 'A conversion between these units already exists', 409);

    const conversion = await repo.createConversion({ ...data, createdBy: actor.id });
    const response = toConversionResponse(conversion);

    await recordAuditLog({
      action: 'UNIT_CONVERSION_CREATED',
      entityType: 'unit_conversion',
      entityId: conversion.id,
      actorId: actor.id,
      actorRole: actor.role,
      afterState: response,
      ipAddress,
    });

    return response;
  },

  // --- Item-specific unit conversions (TASK 115) ---
  // Dimension is intentionally not checked here (unlike createConversion):
  // item-specific rows exist precisely to encode density conversions across
  // dimensions (e.g. tbsp[VOLUME] -> g[WEIGHT] for a given ingredient), so
  // requiring matching dimensions would defeat the feature.

  async listItemConversions(inventoryItemId: string) {
    const item = await repo.findItemById(inventoryItemId);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    const conversions = await repo.listItemConversions(inventoryItemId);
    return conversions.map(toItemConversionResponse);
  },

  async createItemConversion(data: CreateInventoryItemUnitConversionData, actor: ActorContext, ipAddress: string | null) {
    if (data.fromUnitId === data.toUnitId) {
      throw new UniversalInventoryError('CONVERSION_SAME_UNIT', 'from_unit_id and to_unit_id must differ', 422);
    }
    if (!(data.factor > 0)) {
      throw new UniversalInventoryError('CONVERSION_FACTOR_INVALID', 'factor must be greater than zero', 422);
    }

    const item = await repo.findItemById(data.inventoryItemId);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);
    // POS-PERF-P35 — an item-specific conversion has no owner of its own;
    // it inherits its parent InventoryItem's, same ownership rule as every
    // other catalog write in this file.
    if (!(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('INVENTORY_ITEM_UPDATE_FORBIDDEN', 'You may only add a unit conversion to an inventory item an active branch assignment gives you authority over', 403);
    }

    const [fromUnit, toUnit] = await Promise.all([repo.findUnitById(data.fromUnitId), repo.findUnitById(data.toUnitId)]);
    if (!fromUnit || !toUnit) throw new UniversalInventoryError('UNIT_NOT_FOUND', 'from_unit_id or to_unit_id does not exist', 404);
    if (!fromUnit.isActive || !toUnit.isActive) {
      throw new UniversalInventoryError('UNIT_INACTIVE', 'from_unit_id and to_unit_id must both be active', 422);
    }

    const existing = await repo.findItemConversion(data.inventoryItemId, data.fromUnitId, data.toUnitId);
    if (existing) {
      throw new UniversalInventoryError('ITEM_CONVERSION_ALREADY_EXISTS', 'A conversion between these units already exists for this item', 409);
    }

    const conversion = await repo.createItemConversion(data);
    const response = toItemConversionResponse(conversion);

    await recordAuditLog({
      action: 'INVENTORY_ITEM_UNIT_CONVERSION_CREATED',
      entityType: 'inventory_item_unit_conversion',
      entityId: conversion.id,
      actorId: actor.id,
      actorRole: actor.role,
      afterState: response,
      ipAddress,
    });

    return response;
  },

  async updateItemConversion(
    inventoryItemId: string,
    id: string,
    data: UpdateInventoryItemUnitConversionData,
    actor: ActorContext,
    ipAddress: string | null,
  ) {
    if (!(data.factor > 0)) {
      throw new UniversalInventoryError('CONVERSION_FACTOR_INVALID', 'factor must be greater than zero', 422);
    }

    const before = await repo.findItemConversionById(id);
    if (!before || before.inventoryItemId !== inventoryItemId) {
      throw new UniversalInventoryError('ITEM_CONVERSION_NOT_FOUND', 'Inventory item unit conversion not found', 404);
    }
    // POS-PERF-P35 — see createItemConversion's ownership check above.
    const item = await repo.findItemById(inventoryItemId);
    if (!item || !(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('INVENTORY_ITEM_UPDATE_FORBIDDEN', 'You may only edit a unit conversion on an inventory item an active branch assignment gives you authority over', 403);
    }

    return auditSetupEdit(
      { action: 'INVENTORY_ITEM_UNIT_CONVERSION_UPDATED', entityType: 'inventory_item_unit_conversion', entityId: id, actor, ipAddress },
      ['factor'],
      async (tx) => {
        const current = await repo.findItemConversionById(id, tx);
        if (!current) throw new UniversalInventoryError('ITEM_CONVERSION_NOT_FOUND', 'Inventory item unit conversion not found', 404);
        const updated = await repo.updateItemConversion(id, data, tx);
        return { before: toItemConversionResponse(current), after: toItemConversionResponse(updated) };
      },
    );
  },

  async deleteItemConversion(inventoryItemId: string, id: string, actor: ActorContext, ipAddress: string | null) {
    const before = await repo.findItemConversionById(id);
    if (!before || before.inventoryItemId !== inventoryItemId) {
      throw new UniversalInventoryError('ITEM_CONVERSION_NOT_FOUND', 'Inventory item unit conversion not found', 404);
    }
    // POS-PERF-P35 — see createItemConversion's ownership check above.
    const item = await repo.findItemById(inventoryItemId);
    if (!item || !(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('INVENTORY_ITEM_UPDATE_FORBIDDEN', 'You may only delete a unit conversion on an inventory item an active branch assignment gives you authority over', 403);
    }

    await repo.deleteItemConversion(id);

    await recordAuditLog({
      action: 'INVENTORY_ITEM_UNIT_CONVERSION_DELETED',
      entityType: 'inventory_item_unit_conversion',
      entityId: id,
      actorId: actor.id,
      actorRole: actor.role,
      beforeState: toItemConversionResponse(before),
      ipAddress,
    });

    return { id };
  },

  // --- Inventory items ---
  async listItems(includeInactive: boolean) {
    const items = await repo.listItems(includeInactive);
    return items.map(toItemResponse);
  },

  async getItemById(id: string) {
    const item = await repo.findItemById(id);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    const assignments = await repo.listAssignedBranches(id);
    return {
      ...toItemResponse(item),
      assigned_branches: assignments.map((a) => ({
        branch_id: a.branchId,
        branch_code: a.branch.code,
        branch_name: a.branch.name,
        city: a.branch.city,
        quantity_on_hand: a.quantityOnHand.toNumber(),
      })),
    };
  },

  async createItem(data: CreateInventoryItemData, actor: ActorContext, ipAddress: string | null) {
    const [nameConflict, unit] = await Promise.all([repo.findItemByName(data.name), repo.findUnitById(data.baseUnitId)]);
    if (nameConflict) throw new UniversalInventoryError('INVENTORY_ITEM_NAME_CONFLICT', `An inventory item named "${data.name}" already exists`, 409);
    if (!unit) throw new UniversalInventoryError('UNIT_NOT_FOUND', 'base_unit_id does not exist', 404);

    if (data.sku) {
      const skuConflict = await repo.findItemBySku(data.sku);
      if (skuConflict) throw new UniversalInventoryError('SKU_CONFLICT', `SKU "${data.sku}" is already in use`, 409);
    }
    if (data.barcode) {
      const barcodeConflict = await repo.findItemByBarcode(data.barcode);
      if (barcodeConflict) throw new UniversalInventoryError('BARCODE_CONFLICT', `Barcode "${data.barcode}" is already in use`, 409);
    }
    if (data.categoryId) {
      const category = await repo.findCategoryById(data.categoryId);
      if (!category) throw new UniversalInventoryError('CATEGORY_NOT_FOUND', 'category_id does not exist', 404);
    }

    const item = await repo.createItem({ ...data, createdBy: actor.id });
    const response = toItemResponse(item);

    const activeBranchIds = await branchesRepository.listAllBranchIds();
    if (activeBranchIds.length > 0) {
      await this.provisionItemAcrossBranches(item.id, activeBranchIds);
    }

    await recordAuditLog({
      action: 'INVENTORY_ITEM_CREATED',
      entityType: 'inventory_item',
      entityId: item.id,
      actorId: actor.id,
      actorRole: actor.role,
      afterState: response,
      ipAddress,
    });

    return response;
  },

  /**
   * Fan-out for new branches: every active, tracked InventoryItem gets a
   * zero-stock InventoryStock row in the new branch. Mirrors
   * inventoryService.provisionBranchIngredients for the legacy model.
   * Idempotent via skipDuplicates — safe to re-run.
   */
  async provisionBranchStock(branchId: string, tx?: Prisma.TransactionClient): Promise<void> {
    const items = await repo.listActiveTrackedItemIds(tx);
    if (items.length === 0) return;
    await repo.createStockRows(
      items.map((item) => ({ branchId, inventoryItemId: item.id })),
      tx,
    );
  },

  /**
   * Fan-out for new items: the given InventoryItem gets a zero-stock
   * InventoryStock row in every listed branch. Idempotent via skipDuplicates.
   */
  async provisionItemAcrossBranches(inventoryItemId: string, branchIds: string[]): Promise<void> {
    if (branchIds.length === 0) return;
    await repo.createStockRows(branchIds.map((branchId) => ({ branchId, inventoryItemId })));
  },

  async updateItem(id: string, data: UpdateInventoryItemData, actor: ActorContext, ipAddress: string | null) {
    const before = await repo.findItemById(id);
    if (!before) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);
    // POS-PERF-P35 — see updateCategory's ownership check above.
    if (!(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('INVENTORY_ITEM_UPDATE_FORBIDDEN', 'You may only edit an inventory item an active branch assignment gives you authority over', 403);
    }

    if (data.sku) {
      const skuConflict = await repo.findItemBySku(data.sku);
      if (skuConflict && skuConflict.id !== id) throw new UniversalInventoryError('SKU_CONFLICT', `SKU "${data.sku}" is already in use`, 409);
    }
    if (data.barcode) {
      const barcodeConflict = await repo.findItemByBarcode(data.barcode);
      if (barcodeConflict && barcodeConflict.id !== id) throw new UniversalInventoryError('BARCODE_CONFLICT', `Barcode "${data.barcode}" is already in use`, 409);
    }
    if (data.categoryId) {
      const category = await repo.findCategoryById(data.categoryId);
      if (!category) throw new UniversalInventoryError('CATEGORY_NOT_FOUND', 'category_id does not exist', 404);
    }

    return auditSetupEdit(
      { action: 'INVENTORY_ITEM_UPDATED', entityType: 'inventory_item', entityId: id, actor, ipAddress },
      ['name', 'sku', 'barcode', 'category_id', 'track_inventory'],
      async (tx) => {
        const current = await repo.findItemById(id, tx);
        if (!current) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);
        const updated = await repo.updateItem(id, data, tx);
        return { before: toItemResponse(current), after: toItemResponse(updated) };
      },
    );
  },

  // --- Branch assignment (R2) ---
  async assignToBranches(inventoryItemId: string, branchIds: string[], actor: ActorContext, ipAddress: string | null) {
    const item = await repo.findItemById(inventoryItemId);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);
    // POS-PERF-P35 — see updateCategory's ownership check above.
    if (!(await hasSharedCatalogAuthority(actor.id))) {
      throw new UniversalInventoryError('INVENTORY_ITEM_UPDATE_FORBIDDEN', 'You may only assign branches to an inventory item an active branch assignment gives you authority over', 403);
    }

    const validBranchIds = new Set(await branchesRepository.listAllBranchIds());
    const unknown = branchIds.filter((id) => !validBranchIds.has(id));
    if (unknown.length > 0) {
      throw new UniversalInventoryError('BRANCH_NOT_FOUND', `Unknown branch_id(s): ${unknown.join(', ')}`, 404);
    }

    const created: { branchId: string }[] = [];
    const alreadyAssigned: string[] = [];
    for (const branchId of branchIds) {
      const existing = await repo.findAssignment(branchId, inventoryItemId);
      if (existing) {
        alreadyAssigned.push(branchId);
        continue;
      }
      await repo.assignToBranch(branchId, inventoryItemId);
      created.push({ branchId });
    }

    await recordAuditLog({
      action: 'INVENTORY_ITEM_BRANCH_ASSIGNED',
      entityType: 'inventory_stock',
      entityId: inventoryItemId,
      actorId: actor.id,
      actorRole: actor.role,
      afterState: { inventory_item_id: inventoryItemId, assigned: created.map((c) => c.branchId), already_assigned: alreadyAssigned },
      ipAddress,
    });

    return { assigned: created.map((c) => c.branchId), already_assigned: alreadyAssigned };
  },

  // --- Branch inventory list, alerts, movement history (brief §2, §8) ---

  async getBranchStock(branchId: string) {
    const branch = await branchesRepository.findById(branchId);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);

    const { dayStart, dayEnd } = dayBounds(new Date());
    const [rows, consumedTodayByItem, shortages] = await Promise.all([
      repo.findBranchStockRows(branchId),
      repo.getConsumedTodayByBranch(branchId, dayStart, dayEnd),
      stockAvailabilityService.evaluateBranchRecipeShortages(branchId),
    ]);
    return {
      branch_id: branchId,
      items: rows.map((row) => ({
        ...toStockRowResponse(row),
        consumed_today: Math.round((consumedTodayByItem.get(row.inventoryItemId) ?? 0) * 100) / 100,
        recipe_shortage: toRecipeShortageResponse(shortages.byItem.get(row.inventoryItemId)),
      })),
      setup_issues: toRecipeSetupIssues(shortages),
    };
  },

  async getBranchStockAlerts(branchId: string) {
    const branch = await branchesRepository.findById(branchId);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);

    const [stockRows, shortages] = await Promise.all([repo.findBranchStockRows(branchId), stockAvailabilityService.evaluateBranchRecipeShortages(branchId)]);
    const rows = stockRows.map(toStockRowResponse);
    const common = (r: (typeof rows)[number]) => ({
      inventory_item_id: r.inventory_item_id,
      name: r.name,
      quantity_on_hand: r.quantity_on_hand,
      quantity_reserved: r.quantity_reserved,
      quantity_available: r.quantity_available,
      unit_code: r.base_unit_code,
      recipe_shortage: toRecipeShortageResponse(shortages.byItem.get(r.inventory_item_id)),
    });
    const alerts = rows
      .filter((r) => r.status !== 'healthy')
      .map((r) => ({
        ...common(r),
        threshold: r.status === 'critical' ? (r.critical_threshold ?? 0) : (r.low_stock_threshold ?? 0),
        severity: r.status as 'low' | 'critical',
      }));
    const recipeShortages = rows.filter((r) => r.status === 'healthy' && shortages.byItem.has(r.inventory_item_id)).map(common);
    return { branch_id: branchId, alerts, recipe_shortages: recipeShortages, setup_issues: toRecipeSetupIssues(shortages) };
  },

  async listMovementActors(branchId: string) {
    const actors = await repo.findMovementActorIds(branchId);
    const people = await repo.findUsersByIds(actors.flatMap(({ performedByUserId }) => performedByUserId ? [performedByUserId] : []));
    return people
      .map((person) => ({ id: person.id, name: personDisplayName(person), role: person.role }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  },

  async getStockMovements(
    branchId: string,
    filters: {
      inventoryItemId?: string;
      movementType?: InventoryStockMovementType;
      actorId?: string;
      category?: InventoryStockMovementCategory;
      fromDate?: Date;
      toDate?: Date;
      page: number;
      limit: number;
    },
  ) {
    const { movements, total } = await repo.findStockMovements(branchId, filters);
    const transferIds = [...new Set(movements.flatMap((m) => m.referenceType === 'transfer' && m.referenceId ? [m.referenceId] : []))];
    const transferLegs = transferIds.length > 0 ? await repo.findTransferLegs(transferIds) : [];
    const transferSource = new Map(transferLegs.filter((m) => m.movementType === 'TRANSFER_OUT').map((m) => [m.referenceId, m.branch.name]));
    const transferDestination = new Map(transferLegs.filter((m) => m.movementType === 'TRANSFER_IN').map((m) => [m.referenceId, m.branch.name]));

    // Batch-resolve performer/responsible names and signed proof URLs — only
    // for rows that actually need them, so a page with no photos/no waste
    // rows costs nothing extra.
    const userIds = Array.from(
      new Set(movements.flatMap((m) => [m.performedByUserId, m.responsibleUserId]).filter((id): id is string => id !== null)),
    );
    const users = await repo.findUsersByIds(userIds);
    const nameById = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
    const roleById = new Map(users.map((u) => [u.id, u.role]));

    // Own-proofKey-less TRANSFER legs fall back to their sibling leg's proof
    // (same referenceId, uploaded once against transferOut.id) — see
    // getMovementProofUrl's doc comment for why. Batched across the whole
    // page instead of one lookup per row.
    const transferReferenceIdsNeedingFallback = Array.from(
      new Set(
        movements
          .filter((m) => !m.proofKey && m.referenceType === 'transfer' && m.referenceId)
          .map((m) => m.referenceId as string),
      ),
    );
    const siblingProofKeyByReferenceId = await repo.findSiblingProofKeysByReferenceIds(transferReferenceIdsNeedingFallback);

    // POS-PERF-P25 — batch receipt-number lookup for SALE rows (reference_id
    // is the originating Transaction's id for those). One findMany for the
    // whole page, not one per row.
    const transactionReferenceIds = Array.from(
      new Set(movements.filter((m) => m.referenceType === 'transaction' && m.referenceId).map((m) => m.referenceId as string)),
    );
    const transactionReceipts = await repo.findTransactionReceiptNumbersByIds(transactionReferenceIds);
    const receiptNumberByTransactionId = new Map(transactionReceipts.map((t) => [t.id, t.transactionNumber]));

    // POS-PERF-P31 — reverse lookup to the approval request (if any) that
    // produced each movement. The zero-variance physical-count placeholder
    // (approveAndApply returns movementId: request.id when nothing was
    // applied) must never surface here as a fabricated self-link: filtering
    // to requests whose appliedMovementId matches one of THIS PAGE's actual
    // movement ids already excludes it, since that placeholder id is the
    // request's own id, not a real InventoryStockMovement id in this list.
    const movementIds = movements.map((m) => m.id);
    const linkedRequests = await inventoryApprovalRepository.findByAppliedMovementIds(movementIds);
    const requestIdByMovementId = new Map(linkedRequests.map((r) => [r.appliedMovementId as string, r.id]));
    const requestByMovementId = new Map(linkedRequests.map((r) => [r.appliedMovementId, r]));
    const reviewerIds = Array.from(new Set(linkedRequests.map((r) => r.reviewedByUserId).filter((id): id is string => id !== null)));
    const reviewers = new Map((await repo.findUsersByIds(reviewerIds)).map((u) => [u.id, u]));

    const enrichedMovements = await Promise.all(
      movements.map(async (m) => {
        const proofKey =
          m.proofKey ?? (m.referenceType === 'transfer' && m.referenceId ? (siblingProofKeyByReferenceId.get(m.referenceId) ?? null) : null);
        const request = requestByMovementId.get(m.id);
        const reviewer = request?.reviewedByUserId ? reviewers.get(request.reviewedByUserId) : undefined;
        return toStockMovementResponse(m, {
          reviewedByName: request?.reviewedByName ?? (reviewer ? `${reviewer.firstName} ${reviewer.lastName}` : null),
          reviewedByRole: request?.reviewedByRole ?? reviewer?.role,
          // Same reasoning as inventory-approval.service.ts's toResponse: one
          // row's unsignable proof object must not fail the whole page.
          proofUrl: proofKey ? await getSignedInventoryProofUrl(proofKey).catch(() => null) : null,
          transferSource: m.referenceType === 'transfer' ? transferSource.get(m.referenceId) : undefined,
          transferDestination: m.referenceType === 'transfer' ? transferDestination.get(m.referenceId) : undefined,
          performedByName: m.performedByUserId ? (nameById.get(m.performedByUserId) ?? null) : null,
          performedByRole: m.performedByUserId ? (roleById.get(m.performedByUserId) ?? null) : null,
          responsibleUserName: m.responsibleUserId ? (nameById.get(m.responsibleUserId) ?? null) : null,
          receiptNumber:
            m.referenceType === 'transaction' && m.referenceId ? (receiptNumberByTransactionId.get(m.referenceId) ?? null) : null,
          linkedRequestId: requestIdByMovementId.get(m.id) ?? null,
        });
      }),
    );

    return {
      movements: enrichedMovements,
      total,
      page: filters.page,
      limit: filters.limit,
    };
  },

  // --- Direct receiving / stock-in (brief §3) ---

  async receiveStock(data: ReceiveInventoryStockData, actor: ActorContext, ipAddress: string | null) {
    const [branch, item] = await Promise.all([branchesRepository.findById(data.branchId), repo.findItemById(data.inventoryItemId)]);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    const baseQuantity = await convertQuantity(data.quantity, data.enteredUnitId ?? item.baseUnitId, item.baseUnitId, item.id);
    // total_cost is the whole delivery's peso cost as printed on the
    // receipt (Receiving Simplification V2 §1/§4) — derive the per-base-unit
    // carrying cost with a single division, and persist total_cost verbatim
    // as entered rather than re-deriving it by multiplying back (the
    // previous unit_cost-based contract computed unitCostPerBaseUnit then
    // re-multiplied, an unnecessary round trip through Decimal division
    // twice).
    // P1 cost UI retirement: total_cost is now optional — when omitted, no
    // cost is recorded for this delivery and the carrying-cost average is
    // left untouched (blendWeightedAverageCost is only invoked when a cost
    // was actually supplied).
    const totalCost = data.totalCost !== undefined ? new Prisma.Decimal(data.totalCost) : null;
    const unitCostPerBaseUnit = totalCost !== null ? totalCost.div(baseQuantity) : null;

    const movement = await prisma.$transaction((tx) =>
      applyReceivingInTx(tx, {
        branchId: data.branchId,
        inventoryItemId: data.inventoryItemId,
        baseUnitId: item.baseUnitId,
        baseQuantity,
        unitCostPerBaseUnit,
        totalCost,
        deliveryReference: data.deliveryReference,
        notes: data.notes,
        performedByUserId: actor.id,
        responsibleUserId: data.responsibleUserId,
        enteredQuantity: data.quantity,
        enteredUnitId: data.enteredUnitId ?? item.baseUnitId,
        proofKey: data.proofKey,
        proofType: data.proofType,
        recordedAsSupervisorDirect: data.recordedAsSupervisorDirect,
        responsibleStaffName: data.responsibleStaffName,
        pinVerifiedAt: data.pinVerifiedAt,
      }),
    );

    const response = toStockMovementResponse(movement);

    await recordAuditLog({
      action: 'INVENTORY_STOCK_RECEIVED',
      entityType: 'inventory_stock_movement',
      entityId: movement.id,
      actorId: actor.id,
      actorRole: actor.role,
      branchId: data.branchId,
      afterState: response,
      ipAddress,
    });

    notifyBranch(data.branchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifySuperAdmin(SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);

    return response;
  },

  // --- Stock adjustment (brief §4) ---

  async adjustStock(data: AdjustInventoryStockData, actor: ActorContext, ipAddress: string | null) {
    const [branch, item] = await Promise.all([branchesRepository.findById(data.branchId), repo.findItemById(data.inventoryItemId)]);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    const movement = await prisma.$transaction((tx) =>
      applyAdjustmentInTx(tx, {
        branchId: data.branchId,
        inventoryItemId: data.inventoryItemId,
        baseUnitId: item.baseUnitId,
        quantityDelta: data.quantityDelta,
        reasonCode: data.reasonCode,
        notes: data.notes,
        performedByUserId: actor.id,
        responsibleUserId: data.responsibleUserId,
        proofKey: data.proofKey,
        proofType: data.proofType,
        recordedAsSupervisorDirect: data.recordedAsSupervisorDirect,
        responsibleStaffName: data.responsibleStaffName,
        pinVerifiedAt: data.pinVerifiedAt,
        staffInvolvedName: data.staffInvolvedName,
      }),
    );

    const response = toStockMovementResponse(movement);

    await recordAuditLog({
      action: 'INVENTORY_STOCK_ADJUSTED',
      entityType: 'inventory_stock_movement',
      entityId: movement.id,
      actorId: actor.id,
      actorRole: actor.role,
      branchId: data.branchId,
      afterState: response,
      ipAddress,
    });

    notifyBranch(data.branchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifySuperAdmin(SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);

    const stockAfter = await repo.findStock(data.branchId, data.inventoryItemId);
    await notifyIfLowStock({
      branchId: data.branchId,
      inventoryItemId: data.inventoryItemId,
      itemName: item.name,
      quantityAfter: movement.quantityAfter.toNumber(),
      lowStockThreshold: stockAfter?.lowStockThreshold?.toNumber() ?? null,
      criticalThreshold: stockAfter?.criticalThreshold?.toNumber() ?? null,
    });

    return response;
  },

  // --- Waste management (brief §5) ---

  async wasteStock(data: WasteInventoryStockData, actor: ActorContext, ipAddress: string | null) {
    const [branch, item] = await Promise.all([branchesRepository.findById(data.branchId), repo.findItemById(data.inventoryItemId)]);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    // Responsible Staff must be an active user actually assigned to this
    // branch — never let a caller attribute waste to someone in another
    // branch (or a deactivated account). POS-PERF-P33: only checked when a
    // PIN-resolved responsibleUserId is actually present — supervisor/
    // admin direct writes no longer require PIN identification at all, and
    // the free-text staff_involved_name alternative is never a User id.
    if (data.responsibleUserId) {
      const responsibleUserValid = await repo.isActiveUserInBranch(data.responsibleUserId, data.branchId);
      if (!responsibleUserValid) {
        throw new UniversalInventoryError('INVALID_RESPONSIBLE_USER', 'Responsible staff must be an active user assigned to this branch', 400);
      }
    }

    const baseQuantity = await convertQuantity(data.quantity, data.enteredUnitId ?? item.baseUnitId, item.baseUnitId, item.id);

    const movement = await prisma.$transaction((tx) =>
      applyWasteInTx(tx, {
        branchId: data.branchId,
        inventoryItemId: data.inventoryItemId,
        baseUnitId: item.baseUnitId,
        baseQuantity,
        reasonCode: data.reasonCode,
        notes: data.notes,
        performedByUserId: actor.id,
        responsibleUserId: data.responsibleUserId,
        enteredQuantity: data.quantity,
        enteredUnitId: data.enteredUnitId ?? item.baseUnitId,
        proofKey: data.proofKey,
        proofType: data.proofType,
        recordedAsSupervisorDirect: data.recordedAsSupervisorDirect,
        responsibleStaffName: data.responsibleStaffName,
        pinVerifiedAt: data.pinVerifiedAt,
        staffInvolvedName: data.staffInvolvedName,
      }),
    );

    const response = toStockMovementResponse(movement);

    await recordAuditLog({
      action: 'INVENTORY_WASTE_RECORDED',
      entityType: 'inventory_stock_movement',
      entityId: movement.id,
      actorId: actor.id,
      actorRole: actor.role,
      branchId: data.branchId,
      afterState: response,
      ipAddress,
    });

    notifyBranch(data.branchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifySuperAdmin(SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);

    const stockAfter = await repo.findStock(data.branchId, data.inventoryItemId);
    await notifyIfLowStock({
      branchId: data.branchId,
      inventoryItemId: data.inventoryItemId,
      itemName: item.name,
      quantityAfter: movement.quantityAfter.toNumber(),
      lowStockThreshold: stockAfter?.lowStockThreshold?.toNumber() ?? null,
      criticalThreshold: stockAfter?.criticalThreshold?.toNumber() ?? null,
    });

    return response;
  },

  // --- Branch transfers (brief §6) ---

  async transferStock(data: TransferInventoryStockData, actor: ActorContext, ipAddress: string | null) {
    if (data.fromBranchId === data.toBranchId) {
      throw new UniversalInventoryError('INVALID_TRANSFER', 'Cannot transfer stock to the same branch', 422);
    }

    const [fromBranch, toBranch, item] = await Promise.all([
      branchesRepository.findById(data.fromBranchId),
      branchesRepository.findById(data.toBranchId),
      repo.findItemById(data.inventoryItemId),
    ]);
    if (!fromBranch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Source branch not found', 404);
    if (!toBranch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Destination branch not found', 404);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    // Transfer RBAC policy. Source-branch authorization (own branch for a
    // branch account, an assigned active branch for a supervisor) is already
    // enforced by branchGuard on the route (req.params.branchId) before this
    // service method is ever reached — that also blocks a branch account
    // from spoofing its source branch. Destination authorization has no
    // equivalent route-level guard (to_branch_id is a body field, not a
    // route param), so it's enforced here instead, directly against the
    // database — never trusting that the frontend only offered authorized
    // options, since this same code path is what a direct API call reaches.
    if (toBranch.status !== 'active') {
      throw new UniversalInventoryError('BRANCH_INACTIVE', 'Destination branch is not active', 422);
    }
    const authorizedDestinations = await getTransferDestinationBranchIds(actor);
    if (authorizedDestinations !== 'all' && !authorizedDestinations.includes(data.toBranchId)) {
      throw new UniversalInventoryError('TRANSFER_DESTINATION_DENIED', 'You are not authorized to transfer stock to this branch', 403);
    }

    const transferId = randomUUID();

    const { transferOut, transferIn } = await prisma.$transaction(async (tx) => {
      // Lock both (branch, item) rows in a globally consistent order (by
      // branchId) so two concurrent transfers of the same item in opposite
      // directions between the same two branches can never deadlock.
      const firstBranchId = data.fromBranchId < data.toBranchId ? data.fromBranchId : data.toBranchId;
      const secondBranchId = data.fromBranchId < data.toBranchId ? data.toBranchId : data.fromBranchId;
      const firstStock = await repo.lockAndGetStock(firstBranchId, data.inventoryItemId, tx);
      const secondStock = await repo.lockAndGetStock(secondBranchId, data.inventoryItemId, tx);
      const sourceStock = firstBranchId === data.fromBranchId ? firstStock : secondStock;
      const destStock = firstBranchId === data.fromBranchId ? secondStock : firstStock;

      if (!sourceStock) {
        throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', 'No InventoryStock row exists for the source branch/item', 404);
      }
      if (!destStock) {
        throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', 'No InventoryStock row exists for the destination branch/item', 404);
      }

      const outBefore = sourceStock.quantityOnHand;
      // Same locked-read-then-atomic-write reasoning as adjustStock above.
      // POS-PERF-P15: a transfer-out must not move stock already reserved
      // for a pending sale's inventory deduction job at the source branch
      // (see the same check in adjustStock above).
      if (outBefore.minus(sourceStock.quantityReserved).minus(data.quantity).lessThan(0)) {
        throw new UniversalInventoryError('INSUFFICIENT_STOCK', 'Transfer quantity exceeds available stock at the source branch (some stock is reserved for pending sales)', 409);
      }
      if (outBefore.minus(data.quantity).lessThan(0)) {
        throw new UniversalInventoryError('INSUFFICIENT_STOCK', 'Transfer quantity exceeds current stock at the source branch', 409);
      }
      const inBefore = destStock.quantityOnHand;

      // Transfer preserves cost basis — it's neither a sale (no COGS) nor a
      // purchase/expense. The source's own average cost is untouched (only
      // its quantity drops); the transferred value is carried at the
      // source's current average and blended into the destination's average
      // the same way a costed receiving would be. If the source cost is
      // unknown (null — never costed), there's nothing to carry or blend,
      // so both movements' cost snapshots stay null rather than fabricating
      // one.
      const transferUnitCost = sourceStock.unitCost;
      const transferTotalCost = transferUnitCost ? transferUnitCost.mul(data.quantity) : null;
      const newDestAvgCost = transferUnitCost
        ? blendWeightedAverageCost(inBefore, destStock.unitCost, new Prisma.Decimal(data.quantity), transferUnitCost)
        : undefined;

      const updatedSource = await repo.incrementStockQuantity(data.fromBranchId, data.inventoryItemId, -data.quantity, tx);
      const updatedDest = await repo.incrementStockQuantity(data.toBranchId, data.inventoryItemId, data.quantity, tx, newDestAvgCost);
      const outAfter = updatedSource.quantityOnHand;
      const inAfter = updatedDest.quantityOnHand;

      const out = await repo.createStockMovement(
        {
          branchId: data.fromBranchId,
          inventoryItemId: data.inventoryItemId,
          movementType: 'TRANSFER_OUT',
          quantityChange: new Prisma.Decimal(data.quantity).negated(),
          quantityBefore: outBefore,
          quantityAfter: outAfter,
          unitId: item.baseUnitId,
          referenceType: 'transfer',
          referenceId: transferId,
          notes: data.notes,
          performedByUserId: actor.id,
          unitCost: transferUnitCost ?? undefined,
          totalCost: transferTotalCost ?? undefined,
        },
        tx,
      );
      const inMovement = await repo.createStockMovement(
        {
          branchId: data.toBranchId,
          inventoryItemId: data.inventoryItemId,
          movementType: 'TRANSFER_IN',
          quantityChange: data.quantity,
          quantityBefore: inBefore,
          quantityAfter: inAfter,
          unitId: item.baseUnitId,
          referenceType: 'transfer',
          referenceId: transferId,
          notes: data.notes,
          performedByUserId: actor.id,
          unitCost: transferUnitCost ?? undefined,
          totalCost: transferTotalCost ?? undefined,
        },
        tx,
      );

      return { transferOut: out, transferIn: inMovement };
    });

    const response = {
      inventory_item_id: data.inventoryItemId,
      to_branch_id: data.toBranchId,
      quantity: data.quantity,
      transfer_out: toStockMovementResponse(transferOut),
      transfer_in: toStockMovementResponse(transferIn),
    };

    await recordAuditLog({
      action: 'INVENTORY_STOCK_TRANSFERRED',
      entityType: 'inventory_stock_movement',
      entityId: transferOut.id,
      actorId: actor.id,
      actorRole: actor.role,
      branchId: data.fromBranchId,
      afterState: response,
      ipAddress,
    });

    notifyBranch(data.fromBranchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifyBranch(data.toBranchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifySuperAdmin(SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);

    const [sourceStockAfter, destStockAfter] = await Promise.all([
      repo.findStock(data.fromBranchId, data.inventoryItemId),
      repo.findStock(data.toBranchId, data.inventoryItemId),
    ]);
    await notifyIfLowStock({
      branchId: data.fromBranchId,
      inventoryItemId: data.inventoryItemId,
      itemName: item.name,
      quantityAfter: transferOut.quantityAfter.toNumber(),
      lowStockThreshold: sourceStockAfter?.lowStockThreshold?.toNumber() ?? null,
      criticalThreshold: sourceStockAfter?.criticalThreshold?.toNumber() ?? null,
    });
    await notifyIfLowStock({
      branchId: data.toBranchId,
      inventoryItemId: data.inventoryItemId,
      itemName: item.name,
      quantityAfter: transferIn.quantityAfter.toNumber(),
      lowStockThreshold: destStockAfter?.lowStockThreshold?.toNumber() ?? null,
      criticalThreshold: destStockAfter?.criticalThreshold?.toNumber() ?? null,
    });

    return response;
  },

  /**
   * Transfer-destination candidates for the "Destination Branch" picker —
   * the exact same policy transferStock itself enforces
   * (getTransferDestinationBranchIds), so the dropdown never offers a
   * branch the backend would reject. Excludes the source branch itself.
   */
  async getTransferDestinations(fromBranchId: string, actor: ActorContext) {
    const authorizedDestinations = await getTransferDestinationBranchIds(actor);
    const branches = await branchesRepository.findActiveBranchesForTransfer(
      fromBranchId,
      authorizedDestinations === 'all' ? undefined : authorizedDestinations,
    );
    return { branches };
  },

  // --- Physical count (brief §7) ---

  async submitPhysicalCount(data: PhysicalCountInventoryStockData, actor: ActorContext, ipAddress: string | null) {
    const branch = await branchesRepository.findById(data.branchId);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);

    // Sequential, not Promise.all — each count row both reads and writes the
    // same InventoryStock row, matching legacy submitPhysicalCount's reasoning.
    const results = [];
    for (const count of data.counts) {
      const item = await repo.findItemById(count.inventoryItemId);
      if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', `Inventory item ${count.inventoryItemId} not found`, 404);

      const variance = await prisma.$transaction((tx) =>
        applyPhysicalCountLineInTx(tx, {
          branchId: data.branchId,
          inventoryItemId: count.inventoryItemId,
          baseUnitId: item.baseUnitId,
          countedQuantity: count.countedQuantity,
          notes: data.notes,
          performedByUserId: actor.id,
        }),
      );

      results.push({
        inventory_item_id: count.inventoryItemId,
        previous_quantity: variance.previousQuantity,
        counted_quantity: count.countedQuantity,
        variance: variance.variance,
      });
    }

    const response = { branch_id: data.branchId, results, submitted_at: new Date().toISOString() };

    await recordAuditLog({
      action: 'INVENTORY_PHYSICAL_COUNT_SUBMITTED',
      entityType: 'inventory_stock_movement',
      actorId: actor.id,
      actorRole: actor.role,
      branchId: data.branchId,
      afterState: response,
      ipAddress,
    });

    notifyBranch(data.branchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifySuperAdmin(SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);

    return response;
  },

  // --- Receipt/waste photo proof (Receiving Simplification V2 §7-8) ---
  // Two-step, mirrors expensesService.uploadReceipt: the movement is created
  // first (JSON), then the photo is attached in a separate multipart call
  // referencing the movement id. Optional for both RECEIVING and WASTE —
  // there is no existing "photo required" policy in this codebase to
  // preserve (payment-proof requires only non-cash; discount-proof has no
  // required policy at all), so none is invented here.

  async uploadMovementProof(
    branchId: string,
    movementId: string,
    file: { buffer: Buffer; originalname: string },
    actor: ActorContext,
    ipAddress: string | null,
  ) {
    const movement = await repo.findMovementById(movementId);
    if (!movement || movement.branchId !== branchId) {
      throw new UniversalInventoryError('MOVEMENT_NOT_FOUND', 'Inventory stock movement not found', 404);
    }

    const path = await uploadInventoryProofImage(`movements/${branchId}/${movementId}`, file, movement.proofKey);
    const updated = await repo.updateMovementProof(movementId, path, 'gallery_upload');
    const proofUrl = await getSignedInventoryProofUrl(path);
    const response = toStockMovementResponse(updated, { proofUrl });

    await recordAuditLog({
      action: 'INVENTORY_MOVEMENT_PROOF_UPLOADED',
      entityType: 'inventory_stock_movement',
      entityId: movementId,
      actorId: actor.id,
      actorRole: actor.role,
      branchId,
      afterState: response,
      ipAddress,
    });

    return response;
  },

  async getMovementProofUrl(branchId: string, movementId: string) {
    const movement = await repo.findMovementById(movementId);
    if (!movement || movement.branchId !== branchId) {
      throw new UniversalInventoryError('MOVEMENT_NOT_FOUND', 'Inventory stock movement not found', 404);
    }
    let proofKey = movement.proofKey;
    // TRANSFER_OUT/TRANSFER_IN share one business event — proof is uploaded
    // once, against transferOut.id, so the other leg falls back to its
    // sibling's proof instead of reporting "no proof" for a transfer that
    // does have one.
    if (!proofKey && movement.referenceType === 'transfer' && movement.referenceId) {
      const siblingKeys = await repo.findSiblingProofKeysByReferenceIds([movement.referenceId]);
      proofKey = siblingKeys.get(movement.referenceId) ?? null;
    }
    if (!proofKey) return { proof_url: null };
    return { proof_url: await getSignedInventoryProofUrl(proofKey) };
  },

  // --- Cost correction (Receiving Simplification V2 §12-15) ---
  // The one sanctioned direct-mutation path for InventoryStock.unitCost
  // outside the RECEIVING/TRANSFER_IN weighted-average blend. Deliberately
  // separate from InventoryStockMovement (a correction has no quantity
  // change) and NEVER touches COGS, historical waste snapshots, or past
  // movements — only the branch's current carrying cost, prospectively.

  async correctCost(data: CreateInventoryCostCorrectionData, actor: ActorContext, ipAddress: string | null) {
    const [branch, item] = await Promise.all([branchesRepository.findById(data.branchId), repo.findItemById(data.inventoryItemId)]);
    if (!branch) throw new UniversalInventoryError('BRANCH_NOT_FOUND', 'Branch not found', 404);
    if (!item) throw new UniversalInventoryError('INVENTORY_ITEM_NOT_FOUND', 'Inventory item not found', 404);

    const newUnitCost = new Prisma.Decimal(data.newUnitCost);

    const correction = await prisma.$transaction(async (tx) => {
      const stock = await repo.lockAndGetStock(data.branchId, data.inventoryItemId, tx);
      if (!stock) {
        throw new UniversalInventoryError('STOCK_ROW_NOT_FOUND', 'No InventoryStock row exists for this branch/item — provisioning has not completed', 404);
      }
      const oldUnitCost = stock.unitCost;
      // Null oldUnitCost means "cost not initialized" — nothing to compare
      // against yet, so the valuation adjustment is 0, never fabricated.
      const valuationDifference = oldUnitCost ? stock.quantityOnHand.mul(newUnitCost.minus(oldUnitCost)) : new Prisma.Decimal(0);

      await repo.setStockUnitCost(data.branchId, data.inventoryItemId, newUnitCost, tx);

      return repo.createCostCorrection(
        {
          branchId: data.branchId,
          inventoryItemId: data.inventoryItemId,
          newUnitCost: data.newUnitCost,
          reasonCode: data.reasonCode,
          notes: data.notes,
          oldUnitCost,
          quantityOnHand: stock.quantityOnHand,
          valuationDifference,
          correctedByUserId: actor.id,
        },
        tx,
      );
    });

    const [correctorUser] = await repo.findUsersByIds([actor.id]);
    const response = toCostCorrectionResponse(correction, {
      correctedByName: correctorUser ? personDisplayName(correctorUser) : null,
      correctedByRole: correctorUser?.role,
      proofUrl: null,
    });

    await recordAuditLog({
      action: 'INVENTORY_COST_CORRECTED',
      entityType: 'inventory_cost_correction',
      entityId: correction.id,
      actorId: actor.id,
      actorRole: actor.role,
      branchId: data.branchId,
      afterState: response,
      ipAddress,
    });

    notifyBranch(data.branchId, SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);
    notifySuperAdmin(SOCKET_EVENTS.INVENTORY_MOVEMENT_RECORDED, response);

    return response;
  },

  async listCostCorrections(branchId: string, filters: { inventoryItemId?: string; page: number; limit: number }) {
    const { corrections, total } = await repo.findCostCorrections(branchId, filters);

    const userIds = Array.from(new Set(corrections.map((c) => c.correctedByUserId)));
    const users = await repo.findUsersByIds(userIds);
    const roleById = new Map(users.map((user) => [user.id, user.role]));
    const nameById = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));

    const enriched = await Promise.all(
      corrections.map(async (c) =>
        toCostCorrectionResponse(c, {
          correctedByName: nameById.get(c.correctedByUserId) ?? null,
          correctedByRole: roleById.get(c.correctedByUserId),
          proofUrl: c.proofKey ? await getSignedInventoryProofUrl(c.proofKey).catch(() => null) : null,
        }),
      ),
    );

    return { corrections: enriched, total, page: filters.page, limit: filters.limit };
  },

  async uploadCostCorrectionProof(
    branchId: string,
    correctionId: string,
    file: { buffer: Buffer; originalname: string },
    actor: ActorContext,
    ipAddress: string | null,
  ) {
    const correction = await repo.findCostCorrectionById(correctionId);
    if (!correction || correction.branchId !== branchId) {
      throw new UniversalInventoryError('CORRECTION_NOT_FOUND', 'Inventory cost correction not found', 404);
    }

    const path = await uploadInventoryProofImage(`cost-corrections/${branchId}/${correctionId}`, file, correction.proofKey);
    const updated = await repo.updateCostCorrectionProof(correctionId, path, 'gallery_upload');
    const proofUrl = await getSignedInventoryProofUrl(path);
    const users = await repo.findUsersByIds([updated.correctedByUserId]);
    const response = toCostCorrectionResponse(updated, {
      correctedByName: users[0] ? personDisplayName(users[0]) : null,
      correctedByRole: users[0]?.role,
      proofUrl,
    });

    await recordAuditLog({
      action: 'INVENTORY_COST_CORRECTION_PROOF_UPLOADED',
      entityType: 'inventory_cost_correction',
      entityId: correctionId,
      actorId: actor.id,
      actorRole: actor.role,
      branchId,
      afterState: response,
      ipAddress,
    });

    return response;
  },
};
