import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  createInventoryCategorySchema,
  updateInventoryCategorySchema,
  createUnitOfMeasureSchema,
  updateUnitOfMeasureSchema,
  createUnitConversionSchema,
  createInventoryItemUnitConversionSchema,
  updateInventoryItemUnitConversionSchema,
  createInventoryItemSchema,
  updateInventoryItemSchema,
  assignInventoryItemToBranchesSchema,
  receiveInventoryStockSchema,
  adjustInventoryStockSchema,
  wasteInventoryStockSchema,
  transferInventoryStockSchema,
  physicalCountInventoryStockSchema,
  createInventoryCostCorrectionSchema,
} from '@potato-corner/shared';
import { universalInventoryService, uploadInventoryEvidence, consumeInventoryEvidence } from './universal-inventory.service.js';
import { UniversalInventoryError } from './universal-inventory.types.js';
import type { InventoryStockMovementType, InventoryStockMovementCategory } from './universal-inventory.types.js';
import { runMigrationDryRun } from '../inventory-migration/dry-run.service.js';
import { inventoryApprovalService } from '../inventory-approval/inventory-approval.service.js';
import { InventoryApprovalError } from '../inventory-approval/inventory-approval.types.js';
import { staffPinService } from '../staff-pin/staff-pin.service.js';
import { StaffPinError } from '../staff-pin/staff-pin.types.js';
import { config } from '../../config/index.js';
import { ROLES } from '@potato-corner/shared';
import { authenticate } from '../../middleware/authenticate.js';
import { adminOnly, adminOrSupervisor, adminSupervisorOrBranch, supervisorOnly } from '../../middleware/authorize.js';
import { branchGuard } from '../../middleware/branch-guard.js';
import { requirePasswordChange } from '../../middleware/require-password-change.js';
import { requireActiveSupervisor } from '../../middleware/require-active-employee.js';
import { validate } from '../../middleware/validate.js';
import { resolveDateRangeBoundary } from '../../lib/manila-time.js';
import { sha256Hex } from '../../lib/hash.js';
import { checkIdempotency, recordIdempotencyResult, InventoryIdempotencyConflictError, InventoryIdempotencyInProgressError } from '../../lib/inventory-idempotency.js';

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(new UniversalInventoryError('INVALID_IMAGE_TYPE', 'Image must be JPEG, PNG, or WebP', 422));
      return;
    }
    callback(null, true);
  },
});

/** Shared multer-error-to-JSON translation for the proof-upload routes below — mirrors expensesRouter's receiptUpload wiring. */
function handleUpload(uploader: (req: Request, res: Response, callback: (error?: unknown) => void) => void) {
  return (req: Request, res: Response, next: NextFunction) => {
    uploader(req, res, (error: unknown) => {
      if (error) {
        handleModuleError(
          error instanceof multer.MulterError ? new UniversalInventoryError('IMAGE_TOO_LARGE', 'Image must be 5MB or smaller', 422) : error,
          res,
          next,
        );
        return;
      }
      next();
    });
  };
}

const router: Router = Router();

const includeInactiveQuerySchema = z.object({
  include_inactive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

function requireUser(req: Request, res: Response): req is Request & { user: NonNullable<Request['user']> } {
  if (!req.user) {
    res.status(401).json({ data: null, error: { code: 'TOKEN_MISSING' }, meta: null });
    return false;
  }
  return true;
}

/** Routes UniversalInventoryError/StaffPinError/InventoryApprovalError/idempotency-conflict to their declared status codes; unexpected errors fall through to the global handler. */
function handleModuleError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof UniversalInventoryError || error instanceof StaffPinError || error instanceof InventoryApprovalError) {
    res.status(error.statusCode).json({ data: null, error: { code: error.code, message: error.message, details: error.details }, meta: null });
    return;
  }
  if (error instanceof InventoryIdempotencyConflictError) {
    res.status(409).json({ data: null, error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: error.message }, meta: null });
    return;
  }
  if (error instanceof InventoryIdempotencyInProgressError) {
    res.status(409).json({ data: null, error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: error.message }, meta: null });
    return;
  }
  next(error);
}

// R9/POS-PERF-P35 — Universal Inventory identity (categories/units/
// conversions/items, and which branches an item is assigned to) is
// Supervisor-owned now, ownership-scoped (see universal-inventory.service.ts).
// Super Admin keeps read access for reporting. Branches have no access
// here — CR-010 keeps branch stock operations on the existing legacy
// Ingredient endpoints (apps/api/src/modules/inventory) unchanged.

// --- Inventory Categories ---

router.get('/categories', authenticate, adminOrSupervisor, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const parsed = includeInactiveQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({ data: null, error: { code: 'VALIDATION_ERROR' }, meta: null });
      return;
    }
    const categories = await universalInventoryService.listCategories(parsed.data.include_inactive ?? false);
    res.status(200).json({ data: { categories }, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.post(
  '/categories',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(createInventoryCategorySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const category = await universalInventoryService.createCategory(req.body, { id: req.user.user_id, role: req.user.role }, req.ip ?? null);
      res.status(201).json({ data: category, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.patch(
  '/categories/:categoryId',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(updateInventoryCategorySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const category = await universalInventoryService.updateCategory(
        req.params.categoryId as string,
        req.body,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: category, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// --- Units of measure ---

router.get('/units', authenticate, adminOrSupervisor, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const parsed = includeInactiveQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({ data: null, error: { code: 'VALIDATION_ERROR' }, meta: null });
      return;
    }
    const units = await universalInventoryService.listUnits(parsed.data.include_inactive ?? false);
    res.status(200).json({ data: { units }, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.post(
  '/units',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(createUnitOfMeasureSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const unit = await universalInventoryService.createUnit(req.body, { id: req.user.user_id, role: req.user.role }, req.ip ?? null);
      res.status(201).json({ data: unit, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.patch(
  '/units/:unitId',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(updateUnitOfMeasureSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const unit = await universalInventoryService.updateUnit(
        req.params.unitId as string,
        req.body,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: unit, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// --- Unit conversions ---

router.get('/conversions', authenticate, adminOrSupervisor, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const conversions = await universalInventoryService.listConversions();
    res.status(200).json({ data: { conversions }, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.post(
  '/conversions',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(createUnitConversionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const conversion = await universalInventoryService.createConversion(req.body, { id: req.user.user_id, role: req.user.role }, req.ip ?? null);
      res.status(201).json({ data: conversion, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// --- Inventory items (universal identity) ---

router.get('/items', authenticate, adminOrSupervisor, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const parsed = includeInactiveQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({ data: null, error: { code: 'VALIDATION_ERROR' }, meta: null });
      return;
    }
    const items = await universalInventoryService.listItems(parsed.data.include_inactive ?? false);
    res.status(200).json({ data: { items }, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.get('/items/:itemId', authenticate, adminOrSupervisor, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const item = await universalInventoryService.getItemById(req.params.itemId as string);
    res.status(200).json({ data: item, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.post(
  '/items',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(createInventoryItemSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof createInventoryItemSchema>;
      const item = await universalInventoryService.createItem(
        {
          name: body.name,
          sku: body.sku,
          barcode: body.barcode,
          categoryId: body.category_id,
          baseUnitId: body.base_unit_id,
          trackInventory: body.track_inventory,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(201).json({ data: item, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.patch(
  '/items/:itemId',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(updateInventoryItemSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof updateInventoryItemSchema>;
      const item = await universalInventoryService.updateItem(
        req.params.itemId as string,
        {
          name: body.name,
          sku: body.sku,
          barcode: body.barcode,
          categoryId: body.category_id,
          trackInventory: body.track_inventory,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: item, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// --- Branch assignment (R2/POS-PERF-P35 — Supervisor assigns which branches carry an item) ---

router.post(
  '/items/:itemId/branches',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(assignInventoryItemToBranchesSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await universalInventoryService.assignToBranches(
        req.params.itemId as string,
        req.body.branch_ids,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// --- Item-specific unit conversions (TASK 121 — reuses TASK 115's service/repository) ---

// Receiving Simplification V2 §3: branch staff need read (never write)
// access to an item's configured purchase-unit conversions to populate the
// receiving form's Purchase Unit dropdown. POS-PERF-P35: write endpoints
// below are supervisor-only now, ownership-scoped to the parent item's
// creator (see universal-inventory.service.ts).
router.get(
  '/items/:itemId/conversions',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const conversions = await universalInventoryService.listItemConversions(req.params.itemId as string);
      res.status(200).json({ data: { conversions }, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.post(
  '/items/:itemId/conversions',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(createInventoryItemUnitConversionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof createInventoryItemUnitConversionSchema>;
      const conversion = await universalInventoryService.createItemConversion(
        {
          inventoryItemId: req.params.itemId as string,
          fromUnitId: body.from_unit_id,
          toUnitId: body.to_unit_id,
          factor: body.factor,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(201).json({ data: conversion, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.patch(
  '/items/:itemId/conversions/:conversionId',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  validate(updateInventoryItemUnitConversionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof updateInventoryItemUnitConversionSchema>;
      const conversion = await universalInventoryService.updateItemConversion(
        req.params.itemId as string,
        req.params.conversionId as string,
        { factor: body.factor },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: conversion, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.delete(
  '/items/:itemId/conversions/:conversionId',
  authenticate,
  supervisorOnly,
  requireActiveSupervisor,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await universalInventoryService.deleteItemConversion(
        req.params.itemId as string,
        req.params.conversionId as string,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// --- Legacy migration report (R6/R11 — read-only, no auto-migration/apply) ---

router.get('/migration-report', authenticate, adminOnly, requirePasswordChange, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const report = await runMigrationDryRun();
    res.status(200).json({ data: report, error: null, meta: null });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Branch inventory cutover — direct InventoryStock read/write, replacing the
// legacy Ingredient-based branch inventory endpoints (apps/api/src/modules/
// inventory) as the active branch supply-side workflow. Mounted at
// /api/branches, alongside inventoryBranchRouter (which is left in place,
// unmodified, for historical/back-compat reads only — see the migration
// cutover report for what still calls it).
// ---------------------------------------------------------------------------

const stockBranchRouter: Router = Router();

const stockMovementTypeValues = [
  'RECEIVING',
  'ADJUSTMENT_IN',
  'ADJUSTMENT_OUT',
  'WASTE',
  'TRANSFER_IN',
  'TRANSFER_OUT',
  'PHYSICAL_COUNT',
  'SALE',
  'SALE_REVERSAL',
] as const;

// from_date/to_date accept either a bare Manila business date (YYYY-MM-DD,
// widened server-side via resolveDateRangeBoundary) or an already-precise
// ISO datetime — same union as inventory.router.ts's movementsQuerySchema
// and reports.schema.ts's ReportFiltersSchema. Previously z.iso.datetime()-only,
// which rejected the bare date the Stock Movement page's date filter sends,
// surfacing as a 422 ("Something went wrong") whenever a date range was set.
const stockMovementCategoryValues = ['order_deductions', 'adjustments', 'stock_in', 'waste', 'transfers', 'extra_supplies'] as const;

const stockMovementsQuerySchema = z.object({
  inventory_item_id: z.uuid().optional(),
  actor_id: z.uuid().optional(),
  movement_type: z.enum(stockMovementTypeValues).optional(),
  // POS-PERF-P27 — restricts the result to the movement types behind one of
  // the two branch-facing history screens (Order Deductions / Stock
  // Adjustments history). Omitted by the Admin/Supervisor full-ledger view,
  // which still sees every movement type.
  category: z.enum(stockMovementCategoryValues).optional(),
  from_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .or(z.iso.datetime())
    .optional(),
  to_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .or(z.iso.datetime())
    .optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
});

stockBranchRouter.get(
  '/:branchId/inventory-stock',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await universalInventoryService.getBranchStock(req.params.branchId as string);
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.get(
  '/:branchId/inventory-stock/alerts',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await universalInventoryService.getBranchStockAlerts(req.params.branchId as string);
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.get(
  '/:branchId/inventory-stock/movement-actors',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  branchGuard,
  async (req, res, next) => {
    try {
      const actors = await universalInventoryService.listMovementActors(req.params.branchId as string);
      res.status(200).json({ data: actors, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.get(
  '/:branchId/inventory-stock/movements',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const parsed = stockMovementsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(422).json({
          data: null,
          error: { code: 'VALIDATION_ERROR', fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
          meta: null,
        });
        return;
      }
      const result = await universalInventoryService.getStockMovements(req.params.branchId as string, {
        inventoryItemId: parsed.data.inventory_item_id,
        actorId: parsed.data.actor_id,
        movementType: parsed.data.movement_type as InventoryStockMovementType | undefined,
        category: parsed.data.category as InventoryStockMovementCategory | undefined,
        fromDate: parsed.data.from_date ? resolveDateRangeBoundary(parsed.data.from_date, 'start') : undefined,
        toDate: parsed.data.to_date ? resolveDateRangeBoundary(parsed.data.to_date, 'end') : undefined,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

/**
 * POS-PERF-P29 — shared by receive/adjust/waste below. Resolves and
 * atomically consumes the verification_token (responsible staff identity,
 * never trusted from the client) and evidence_key (proof photo, uploaded
 * via the mandatory pre-submit /evidence endpoint above). Both are consumed
 * exactly once; a caller that fails after this point must not retry with
 * the same token/key — that's exactly what Idempotency-Key + a fresh
 * verify+upload round trip is for.
 *
 * POS-PERF-P33 — `token` is now optional: supervisor/admin-only routes no
 * longer require inventory-PIN identification (that policy only ever made
 * sense for the generic, shared Branch Account login). When omitted,
 * `staffPin` resolves to `undefined` and PIN consumption is skipped
 * entirely — evidence is still always mandatory and always consumed. Any
 * caller that does still supply a token (back-compat for an old cached
 * client) gets the exact original behavior.
 */
export async function resolveStaffPinAndEvidence(params: {
  token?: string;
  evidenceKey: string;
  actorUserId: string;
  branchId: string;
  operation: 'RECEIVING' | 'ADJUSTMENT' | 'WASTE';
  inventoryItemId: string;
  quantity?: number;
  unitId?: string;
  reasonCode?: string;
  notes?: string;
}) {
  const staffPin = params.token
    ? await staffPinService.consumeVerification({
        token: params.token,
        actorUserId: params.actorUserId,
        branchId: params.branchId,
        operation: params.operation,
        inventoryItemId: params.inventoryItemId,
        quantity: params.quantity,
        unitId: params.unitId,
        reasonCode: params.reasonCode,
        notes: params.notes,
      })
    : undefined;
  const evidence = await consumeInventoryEvidence(params.evidenceKey, params.actorUserId, params.branchId);
  return { staffPin, evidence };
}

/** Role branching (role-policy correction): branch/staff always go through Pending Review regardless of who is PIN-identified as responsible; supervisor/super_admin write immediately, labeled. The MANUAL_INVENTORY_APPROVAL_REQUIRED kill switch overrides this entirely — when off, every role writes immediately exactly as before P28 (recordedAsSupervisorDirect is still set purely by actor role, independent of the flag, since it only ever describes "who authored this movement directly"). */
function requiresPendingReview(actorRole: string): boolean {
  return config.manualInventoryApprovalRequired && actorRole === ROLES.BRANCH;
}

stockBranchRouter.post(
  '/:branchId/inventory-stock/:inventoryItemId/receive',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  validate(receiveInventoryStockSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof receiveInventoryStockSchema>;
      const branchId = req.params.branchId as string;
      const inventoryItemId = req.params.inventoryItemId as string;
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const payloadHash = sha256Hex(JSON.stringify({ quantity: body.quantity, unitId: body.entered_unit_id, totalCost: body.total_cost, deliveryReference: body.delivery_reference, notes: body.notes }));
      const idem = await checkIdempotency({ idempotencyKey, actorUserId: req.user.user_id, branchId, operation: 'RECEIVING', payloadHash });
      if (idem.cachedResultId) {
        res.status(200).json({ data: { id: idem.cachedResultId, replayed: true }, error: null, meta: null });
        return;
      }

      const { staffPin, evidence } = await resolveStaffPinAndEvidence({
        token: body.verification_token,
        evidenceKey: body.evidence_key,
        actorUserId: req.user.user_id,
        branchId,
        operation: 'RECEIVING',
        inventoryItemId,
        quantity: body.quantity,
        unitId: body.entered_unit_id,
        notes: body.notes,
      });

      let resultId: string;
      if (requiresPendingReview(req.user.role)) {
        const result = await inventoryApprovalService.submitReceiving(
          {
            target: 'UNIVERSAL_ITEM',
            branchId,
            inventoryItemId,
            enteredQuantity: body.quantity,
            totalCost: body.total_cost,
            enteredUnitId: body.entered_unit_id,
            deliveryReference: body.delivery_reference,
            notes: body.notes,
            staffPin,
            evidence,
          },
          req.user,
        );
        resultId = result.id;
        await recordIdempotencyResult(idempotencyKey, req.user.user_id, resultId);
        res.status(201).json({ data: result, error: null, meta: null });
        return;
      }
      const result = await universalInventoryService.receiveStock(
        {
          branchId,
          inventoryItemId,
          quantity: body.quantity,
          totalCost: body.total_cost,
          enteredUnitId: body.entered_unit_id,
          deliveryReference: body.delivery_reference,
          notes: body.notes,
          proofKey: evidence.proofKey,
          proofType: evidence.proofType,
          recordedAsSupervisorDirect: req.user.role === ROLES.SUPERVISOR || req.user.role === ROLES.SUPER_ADMIN,
          responsibleUserId: staffPin?.responsibleStaffUserId,
          responsibleStaffName: staffPin?.responsibleStaffName ?? undefined,
          pinVerifiedAt: staffPin?.pinVerifiedAt ?? undefined,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      resultId = result.id;
      await recordIdempotencyResult(idempotencyKey, req.user.user_id, resultId);
      res.status(201).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.post(
  '/:branchId/inventory-stock/:inventoryItemId/adjust',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  validate(adjustInventoryStockSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof adjustInventoryStockSchema>;
      const branchId = req.params.branchId as string;
      const inventoryItemId = req.params.inventoryItemId as string;
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const payloadHash = sha256Hex(JSON.stringify({ quantityDelta: body.quantity_delta, reasonCode: body.reason_code, notes: body.notes }));
      const idem = await checkIdempotency({ idempotencyKey, actorUserId: req.user.user_id, branchId, operation: 'ADJUSTMENT', payloadHash });
      if (idem.cachedResultId) {
        res.status(200).json({ data: { id: idem.cachedResultId, replayed: true }, error: null, meta: null });
        return;
      }

      const { staffPin, evidence } = await resolveStaffPinAndEvidence({
        token: body.verification_token,
        evidenceKey: body.evidence_key,
        actorUserId: req.user.user_id,
        branchId,
        operation: 'ADJUSTMENT',
        inventoryItemId,
        quantity: body.quantity_delta,
        reasonCode: body.reason_code,
        notes: body.notes,
      });

      let resultId: string;
      if (requiresPendingReview(req.user.role)) {
        const result = await inventoryApprovalService.submitAdjustment(
          {
            target: 'UNIVERSAL_ITEM',
            branchId,
            inventoryItemId,
            quantityDelta: body.quantity_delta,
            reasonCode: body.reason_code,
            notes: body.notes,
            staffPin,
            staffInvolvedName: body.staff_involved_name,
            evidence,
          },
          req.user,
        );
        resultId = result.id;
        await recordIdempotencyResult(idempotencyKey, req.user.user_id, resultId);
        res.status(201).json({ data: result, error: null, meta: null });
        return;
      }
      const result = await universalInventoryService.adjustStock(
        {
          branchId,
          inventoryItemId,
          quantityDelta: body.quantity_delta,
          reasonCode: body.reason_code,
          notes: body.notes,
          proofKey: evidence.proofKey,
          proofType: evidence.proofType,
          recordedAsSupervisorDirect: req.user.role === ROLES.SUPERVISOR || req.user.role === ROLES.SUPER_ADMIN,
          responsibleUserId: staffPin?.responsibleStaffUserId,
          responsibleStaffName: staffPin?.responsibleStaffName ?? undefined,
          pinVerifiedAt: staffPin?.pinVerifiedAt ?? undefined,
          staffInvolvedName: body.staff_involved_name,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      resultId = result.id;
      await recordIdempotencyResult(idempotencyKey, req.user.user_id, resultId);
      res.status(201).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.post(
  '/:branchId/inventory-stock/:inventoryItemId/waste',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  validate(wasteInventoryStockSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof wasteInventoryStockSchema>;
      const branchId = req.params.branchId as string;
      const inventoryItemId = req.params.inventoryItemId as string;
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const payloadHash = sha256Hex(JSON.stringify({ quantity: body.quantity, unitId: body.entered_unit_id, reasonCode: body.reason_code, notes: body.notes }));
      const idem = await checkIdempotency({ idempotencyKey, actorUserId: req.user.user_id, branchId, operation: 'WASTE', payloadHash });
      if (idem.cachedResultId) {
        res.status(200).json({ data: { id: idem.cachedResultId, replayed: true }, error: null, meta: null });
        return;
      }

      const { staffPin, evidence } = await resolveStaffPinAndEvidence({
        token: body.verification_token,
        evidenceKey: body.evidence_key,
        actorUserId: req.user.user_id,
        branchId,
        operation: 'WASTE',
        inventoryItemId,
        quantity: body.quantity,
        unitId: body.entered_unit_id,
        reasonCode: body.reason_code,
        notes: body.notes,
      });

      let resultId: string;
      if (requiresPendingReview(req.user.role)) {
        const result = await inventoryApprovalService.submitWaste(
          {
            target: 'UNIVERSAL_ITEM',
            branchId,
            inventoryItemId,
            quantity: body.quantity,
            enteredUnitId: body.entered_unit_id,
            reasonCode: body.reason_code,
            notes: body.notes,
            staffPin,
            staffInvolvedName: body.staff_involved_name,
            evidence,
          },
          req.user,
        );
        resultId = result.id;
        await recordIdempotencyResult(idempotencyKey, req.user.user_id, resultId);
        res.status(201).json({ data: result, error: null, meta: null });
        return;
      }
      const result = await universalInventoryService.wasteStock(
        {
          branchId,
          inventoryItemId,
          quantity: body.quantity,
          enteredUnitId: body.entered_unit_id,
          reasonCode: body.reason_code,
          responsibleUserId: staffPin?.responsibleStaffUserId,
          notes: body.notes,
          proofKey: evidence.proofKey,
          proofType: evidence.proofType,
          recordedAsSupervisorDirect: req.user.role === ROLES.SUPERVISOR || req.user.role === ROLES.SUPER_ADMIN,
          responsibleStaffName: staffPin?.responsibleStaffName ?? undefined,
          pinVerifiedAt: staffPin?.pinVerifiedAt ?? undefined,
          staffInvolvedName: body.staff_involved_name,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      resultId = result.id;
      await recordIdempotencyResult(idempotencyKey, req.user.user_id, resultId);
      res.status(201).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.get(
  '/:branchId/inventory-stock/transfer-destinations',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await universalInventoryService.getTransferDestinations(req.params.branchId as string, {
        id: req.user.user_id,
        role: req.user.role,
      });
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.post(
  '/:branchId/inventory-stock/transfer',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  validate(transferInventoryStockSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof transferInventoryStockSchema>;
      const result = await universalInventoryService.transferStock(
        {
          fromBranchId: req.params.branchId as string,
          toBranchId: body.to_branch_id,
          inventoryItemId: body.inventory_item_id,
          quantity: body.quantity,
          notes: body.notes,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(201).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.post(
  '/:branchId/inventory-stock/count',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  validate(physicalCountInventoryStockSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof physicalCountInventoryStockSchema>;
      if (config.manualInventoryApprovalRequired) {
        const requests = await inventoryApprovalService.submitPhysicalCount(
          {
            target: 'UNIVERSAL_ITEM',
            branchId: req.params.branchId as string,
            counts: body.counts.map((c) => ({ inventoryItemId: c.inventory_item_id, countedQuantity: c.counted_quantity })),
            notes: body.notes,
          },
          req.user,
        );
        res.status(201).json({ data: { requests }, error: null, meta: null });
        return;
      }
      const result = await universalInventoryService.submitPhysicalCount(
        {
          branchId: req.params.branchId as string,
          counts: body.counts.map((c) => ({ inventoryItemId: c.inventory_item_id, countedQuantity: c.counted_quantity })),
          notes: body.notes,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(201).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// ---------------------------------------------------------------------------
// POS-PERF-P29 — mandatory pre-submit evidence upload for receive/adjust/
// waste. Unlike the proof-photo endpoint below (optional, attached AFTER a
// movement/request already exists), this uploads FIRST and returns an
// opaque evidenceKey reference that /receive, /adjust, /waste then require
// and validate server-side before the write happens at all.
// ---------------------------------------------------------------------------

stockBranchRouter.post(
  '/:branchId/inventory-stock/evidence',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  handleUpload(proofUpload.single('proof')),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      if (!req.file) {
        res.status(422).json({ data: null, error: { code: 'IMAGE_REQUIRED', message: 'A proof image file is required' }, meta: null });
        return;
      }
      const proofType = req.body.proof_type === 'live_capture' ? 'live_capture' : 'gallery_upload';
      const result = await uploadInventoryEvidence(
        req.params.branchId as string,
        req.user.user_id,
        { buffer: req.file.buffer, originalname: req.file.originalname },
        proofType,
      );
      res.status(201).json({
        data: { evidence_key: result.evidenceKey, expires_at: result.expiresAt },
        error: null,
        meta: null,
      });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// ---------------------------------------------------------------------------
// Receiving/waste proof photo (Receiving Simplification V2 §7-8). Two-step,
// mirrors expensesRouter's POST /:expenseId/receipt: the movement already
// exists (created by /receive or /waste above) before a photo is attached.
// Optional on both RECEIVING and WASTE — no upload-required check here.
// ---------------------------------------------------------------------------

stockBranchRouter.post(
  '/:branchId/inventory-stock/movements/:movementId/proof',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  handleUpload(proofUpload.single('proof')),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      if (!req.file) {
        res.status(422).json({ data: null, error: { code: 'IMAGE_REQUIRED', message: 'A proof image file is required' }, meta: null });
        return;
      }
      const result = await universalInventoryService.uploadMovementProof(
        req.params.branchId as string,
        req.params.movementId as string,
        { buffer: req.file.buffer, originalname: req.file.originalname },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.get(
  '/:branchId/inventory-stock/movements/:movementId/proof-url',
  authenticate,
  adminSupervisorOrBranch,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await universalInventoryService.getMovementProofUrl(req.params.branchId as string, req.params.movementId as string);
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// ---------------------------------------------------------------------------
// Cost correction (Receiving Simplification V2 §12-15). adminOrSupervisor
// only — Branch Accounts get no access to any correction route, matching
// "Branch Account: NO cost correction permission unless current RBAC
// explicitly allows it" (it doesn't). branchGuard still applies so a
// supervisor is limited to their assigned branches, same as every other
// stockBranchRouter route.
// ---------------------------------------------------------------------------

stockBranchRouter.post(
  '/:branchId/inventory-stock/:inventoryItemId/cost-corrections',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  validate(createInventoryCostCorrectionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as z.infer<typeof createInventoryCostCorrectionSchema>;
      const result = await universalInventoryService.correctCost(
        {
          branchId: req.params.branchId as string,
          inventoryItemId: req.params.inventoryItemId as string,
          newUnitCost: body.new_unit_cost,
          reasonCode: body.reason_code,
          notes: body.notes,
        },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(201).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

const costCorrectionQuerySchema = z.object({
  inventory_item_id: z.uuid().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
});

stockBranchRouter.get(
  '/:branchId/inventory-stock/cost-corrections',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const parsed = costCorrectionQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(422).json({
          data: null,
          error: { code: 'VALIDATION_ERROR', fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
          meta: null,
        });
        return;
      }
      const result = await universalInventoryService.listCostCorrections(req.params.branchId as string, {
        inventoryItemId: parsed.data.inventory_item_id,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

stockBranchRouter.post(
  '/:branchId/inventory-stock/cost-corrections/:correctionId/proof',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  handleUpload(proofUpload.single('proof')),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      if (!req.file) {
        res.status(422).json({ data: null, error: { code: 'IMAGE_REQUIRED', message: 'A proof image file is required' }, meta: null });
        return;
      }
      const result = await universalInventoryService.uploadCostCorrectionProof(
        req.params.branchId as string,
        req.params.correctionId as string,
        { buffer: req.file.buffer, originalname: req.file.originalname },
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

export { router as universalInventoryRouter, stockBranchRouter as inventoryStockBranchRouter };
