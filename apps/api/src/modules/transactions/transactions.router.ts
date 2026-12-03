import { Router, type NextFunction, type Request, type Response } from 'express';
import { cancelPdfWhenClientLeaves } from '../../lib/reports/pdf-render-pool.js';
import multer from 'multer';
import {
  createTransactionSchema,
  voidTransactionRequestSchema,
  refundTransactionRequestSchema,
  transactionListQuerySchema,
  discountAuditQuerySchema,
  transactionExportQuerySchema,
  createHoldOrderSchema,
  syncOfflineTransactionsSchema,
  paymentProofUploadRequestSchema,
  discountProofUploadRequestSchema,
  ROLES,
  MANUAL_TOTAL_CALCULATION,
  type CartItem,
  type OfflineTransactionItem,
  type ImageProofType,
  type PaymentMethod,
  type TaxBasisInput,
  type CheckoutManualDiscountInput,
  type DiscountFlow,
} from '@potato-corner/shared';
import { transactionsService } from './transactions.service.js';
import { TransactionError, type CartItemInput, type ManualDiscountInput, type TaxBasis } from './transactions.types.js';
import { authenticate } from '../../middleware/authenticate.js';
import { adminOrSupervisor, adminSupervisorOrBranch, allRoles } from '../../middleware/authorize.js';
import { branchGuard } from '../../middleware/branch-guard.js';
import { shiftGuard } from '../../middleware/shift-guard.js';
import { requireActiveEmployee } from '../../middleware/require-active-employee.js';
import { requirePasswordChange } from '../../middleware/require-password-change.js';
import { validate } from '../../middleware/validate.js';
import { getAccessibleBranchIds, hasBranchAccess } from '../../lib/branch-access.js';
import { config } from '../../config/index.js';

const router: Router = Router();

const paymentProofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(new TransactionError('INVALID_IMAGE_TYPE', 'Image must be JPEG, PNG, or WebP', 422));
      return;
    }
    callback(null, true);
  },
});

/** Task 209.5 — same limits/mime allowlist as paymentProofUpload above, kept as its own multer instance since it backs a separate route/bucket. */
const discountProofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(new TransactionError('INVALID_IMAGE_TYPE', 'Image must be JPEG, PNG, or WebP', 422));
      return;
    }
    callback(null, true);
  },
});

/** Task 209.47 — same X-Device-ID header auth.router.ts already reads for session listing; apps/web/lib/api-client.ts attaches it to every request. */
function getDeviceIdHeader(req: Request): string | null {
  const header = req.headers['x-device-id'];
  return typeof header === 'string' ? header : null;
}

function requireUser(req: Request, res: Response): req is Request & { user: NonNullable<Request['user']> } {
  if (!req.user) {
    res.status(401).json({ data: null, error: { code: 'TOKEN_MISSING' }, meta: null });
    return false;
  }
  return true;
}

/**
 * POS-PERF-P49 — keeps the absent/null distinction createTransaction relies
 * on: absent (older client) -> undefined, null -> null ("no promotion shown").
 */
function toPromotionAck(promotion: CartItem['promotion']): CartItemInput['promotionAck'] {
  if (promotion === undefined) return undefined;
  if (promotion === null) return null;
  return { promotionId: promotion.promotion_id, unitDiscount: promotion.unit_discount };
}

/**
 * POS-PERF-P50 — absent (older client / pre-P50 queued sale) stays undefined: no tax-basis check.
 * POS-PERF-P55R2 — a manual-total basis carries no rates, so it is not a TaxBasis (see toCalculationMode).
 */
function toTaxBasis(basis: TaxBasisInput | undefined): TaxBasis | undefined {
  if (!basis || basis.calculation_mode === MANUAL_TOTAL_CALCULATION || basis.vat_rate === null) return undefined;
  return { vatRate: basis.vat_rate, discountRate: basis.discount_rate };
}

/** POS-PERF-P55R2 — the calculation the screen used, when it is the manual total (no VAT). */
function toCalculationMode(basis: TaxBasisInput | undefined): typeof MANUAL_TOTAL_CALCULATION | undefined {
  return basis?.calculation_mode === MANUAL_TOTAL_CALCULATION ? MANUAL_TOTAL_CALCULATION : undefined;
}

/** POS-PERF-P55 — snake_case request shape -> service input; absent stays undefined. */
function toManualDiscount(manual: CheckoutManualDiscountInput | undefined): ManualDiscountInput | undefined {
  if (!manual) return undefined;
  return {
    discountTypeId: manual.discount_type_id,
    typeVersion: manual.type_version,
    amount: manual.amount,
    amountMode: manual.amount_mode,
    proofUploadId: manual.proof_upload_id,
    expectedTotalAmount: manual.expected_total_amount,
  };
}

function handleModuleError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof TransactionError) {
    res.status(error.statusCode).json({ data: null, error: { code: error.code, message: error.message, details: error.details }, meta: null });
    return;
  }
  next(error);
}

interface CreateTransactionBody {
  sales_channel?: 'pos' | 'foodpanda' | 'grab' | 'other';
  branch_id: string;
  shift_id: string;
  items: CartItem[];
  payment_method: PaymentMethod;
  discount_type?: 'pwd' | 'senior_citizen' | 'employee' | 'manager_override' | 'promotional' | 'manual';
  discount_id_reference?: string;
  discount_amount?: number;
  cash_tendered?: number;
  gcash_reference_number?: string;
  gcash_manually_verified?: boolean;
  other_reference_note?: string;
  payment_proof_key?: string;
  payment_proof_type?: ImageProofType;
  discount_proof_key?: string;
  discount_proof_type?: ImageProofType;
  is_offline_transaction: boolean;
  offline_provisional_number?: string;
  idempotency_key?: string;
  notes?: string;
  tax_basis?: TaxBasisInput;
  selected_discount?: { promotion_id: string; version: number };
  discount_choice?: 'selected' | 'none_applicable';
  discount_flow?: DiscountFlow;
  manual_discount?: CheckoutManualDiscountInput;
}

// authenticate -> authorize -> requirePasswordChange -> branchGuard -> shiftGuard -> validate -> handler.
// shiftGuard was implemented in Phase 2 but never mounted on a real route
// until this one — this is the activation point (staff must have an active
// shift; supervisor/super_admin are exempt, per shift-guard.ts).
router.post(
  '/',
  // POS-PERF-P2R — records the request's entry time for the opt-in
  // middlewareAndGuards diagnostic stage (see transactions.service.ts
  // createTransaction). Stored on res.locals (request-scoped, not a module
  // global) and only ever read, never used for any auth/validation decision,
  // so this can't change guard behavior or ordering. Gated on the same flag
  // as the rest of the diagnostics so a disabled deployment never takes a
  // performance.now() call on this hot path.
  (_req: Request, res: Response, next: NextFunction) => {
    // res.locals is always present on a real Express Response; guarded here
    // only because this lightweight timing shim must never be able to throw
    // and break the request.
    if (config.checkoutLatencyDiagnosticsEnabled) {
      (res.locals ??= {}).diagMiddlewareStartedAt = performance.now();
    }
    next();
  },
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  branchGuard,
  shiftGuard,
  validate(createTransactionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    // Total request-to-response wall time for checkout — deliberately just
    // one number logged around the existing call, not per-stage checkpoints
    // inside transactionsService.createTransaction. That function is the
    // single most financial-critical path in the app (recipe deduction,
    // payment validation, receipt numbering); splicing timing checkpoints
    // through its ~280 lines would risk the exact "altered validation
    // order" the audit warns against for no proven bottleneck. No request
    // body/payment data is logged — branchId only, same as this module's
    // existing console.error calls.
    const checkoutStartedAt = performance.now();
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as CreateTransactionBody;
      // Staff tokens pin exactly one branch_id — use it, never the client body.
      // jwtPayloadSchema requires staff branch_ids to have length 1, but guard
      // defensively rather than asserting non-null.
      let branchId: string;
      if (req.user.role === ROLES.STAFF) {
        const staffBranchId = req.user.branch_ids[0];
        if (!staffBranchId) {
          res.status(403).json({ data: null, error: { code: 'BRANCH_NOT_ASSIGNED' }, meta: null });
          return;
        }
        branchId = staffBranchId;
      } else {
        branchId = body.branch_id;
      }
      const transaction = await transactionsService.createTransaction(
        {
          branchId,
          // shiftGuard already resolved the authenticated cashier's own
          // active shift onto req.activeShift (for staff/branch) — trust
          // that over a client-supplied shift_id so checkout can never be
          // pointed at a shift belonging to someone else. Only
          // admin/supervisor (exempt from shiftGuard, so req.activeShift is
          // unset) fall back to the body value.
          shiftId: req.activeShift?.id ?? body.shift_id,
          cashierId: req.user.user_id,
          items: body.items.map((item) => ({
            productId: item.product_id,
            productVariantId: item.product_variant_id,
            flavorId: item.flavor_id,
            selectedFlavors: item.selected_flavors?.map((sf) => ({ slotIndex: sf.slot_index, snackProductVariantId: sf.snack_product_variant_id, flavorId: sf.flavor_id })),
            selectedOptionIds: item.selected_option_ids,
            quantity: item.quantity,
            promotionAck: toPromotionAck(item.promotion),
          })),
          paymentMethod: body.payment_method,
          discountType: body.discount_type,
          discountIdReference: body.discount_id_reference,
          discountAmount: body.discount_amount,
          cashTendered: body.cash_tendered,
          gcashReferenceNumber: body.gcash_reference_number,
          gcashManuallyVerified: body.gcash_manually_verified,
          otherReferenceNote: body.other_reference_note,
          paymentProofKey: body.payment_proof_key,
          paymentProofType: body.payment_proof_type,
          discountProofKey: body.discount_proof_key,
          discountProofType: body.discount_proof_type,
          isOfflineTransaction: body.is_offline_transaction,
          salesChannel: body.sales_channel,
          offlineProvisionalNumber: body.offline_provisional_number,
          deviceId: getDeviceIdHeader(req),
          idempotencyKey: body.idempotency_key ?? null,
          notes: body.notes,
          taxBasis: toTaxBasis(body.tax_basis),
          calculationMode: toCalculationMode(body.tax_basis),
          selectedDiscount: body.selected_discount
            ? { promotionId: body.selected_discount.promotion_id, version: body.selected_discount.version }
            : undefined,
          discountChoice: body.discount_choice,
          discountFlow: body.discount_flow,
          manualDiscount: toManualDiscount(body.manual_discount),
        },
        req.ip ?? null,
        typeof res.locals?.diagMiddlewareStartedAt === 'number' ? performance.now() - res.locals.diagMiddlewareStartedAt : undefined,
      );
      // console.warn, not .log — this module's eslint config only allows warn/error.
      console.warn('POS checkout completed', { branchId, durationMs: Math.round(performance.now() - checkoutStartedAt) });
      res.status(201).json({ data: transaction, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

interface SyncOfflineTransactionsBody {
  branch_id: string;
  transactions: OfflineTransactionItem[];
}

// Registered before /:transactionId — same reasoning as /hold above. Phase
// 20 Task 4: reconnect-sync reconciliation endpoint (Architecture doc §Part
// 10). branchGuard/shiftGuard read branch_id off the top-level body field —
// every queued offline transaction in the batch belongs to the same device,
// hence the same branch and (for staff) the same currently-active shift.
router.post(
  '/sync-offline',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  branchGuard,
  shiftGuard,
  validate(syncOfflineTransactionsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as SyncOfflineTransactionsBody;
      const result = await transactionsService.syncOfflineTransactions(
        {
          branchId: body.branch_id,
          cashierId: req.user.user_id,
          deviceId: getDeviceIdHeader(req),
          transactions: body.transactions.map((item) => ({
            offlineProvisionalNumber: item.offline_provisional_number,
            // P46R3 — the shift the sale was rung under when the client knew
            // it, otherwise the one shiftGuard resolved for this cashier (the
            // shift live checkout would have used).
            shiftId: item.shift_id ?? req.activeShift?.id,
            items: item.items.map((cartItem) => ({
              productId: cartItem.product_id,
              productVariantId: cartItem.product_variant_id,
              flavorId: cartItem.flavor_id,
              selectedFlavors: cartItem.selected_flavors?.map((sf) => ({ slotIndex: sf.slot_index, snackProductVariantId: sf.snack_product_variant_id, flavorId: sf.flavor_id })),
              // P46R3 — was dropped here (live checkout above always forwarded
              // it), so a queued sale synced without its options: unpriced and
              // undeducted before P46R2, PRODUCT_OPTION_REQUIRED after it.
              selectedOptionIds: cartItem.selected_option_ids,
              quantity: cartItem.quantity,
              // P49 — forwarded only so createTransaction can refuse a queued
              // sale that claims a promotion (offline sales never apply one).
              promotionAck: toPromotionAck(cartItem.promotion),
            })),
            paymentMethod: item.payment_method,
            discountType: item.discount_type,
            discountIdReference: item.discount_id_reference,
            discountAmount: item.discount_amount,
            cashTendered: item.cash_tendered,
            gcashReferenceNumber: item.gcash_reference_number,
            gcashManuallyVerified: item.gcash_manually_verified,
            taxBasis: toTaxBasis(item.tax_basis),
            calculationMode: toCalculationMode(item.tax_basis),
            discountChoice: item.discount_choice,
            discountFlow: item.discount_flow,
            manualDiscount: toManualDiscount(item.manual_discount),
            clientCreatedAt: item.client_created_at,
            salesChannel: item.sales_channel,
          })),
        },
        req.ip ?? null,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// Registered before /:transactionId — same reasoning as /hold below. Multer
// must run before branchGuard/shiftGuard here (unlike the JSON routes above):
// those two middlewares read branch_id/shift_id off req.body via
// extractBranchId, which is only populated once multer finishes parsing the
// multipart payload. validate() runs immediately after multer so the guards
// see the parsed/coerced body, not raw multipart strings.
router.post(
  '/payment-proof',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  (req: Request, res: Response, next: NextFunction) => {
    paymentProofUpload.single('proof')(req, res, (error: unknown) => {
      if (error) {
        handleModuleError(
          error instanceof multer.MulterError
            ? new TransactionError('IMAGE_TOO_LARGE', 'Image must be 5MB or smaller', 422)
            : error,
          res,
          next,
        );
        return;
      }
      next();
    });
  },
  validate(paymentProofUploadRequestSchema),
  branchGuard,
  shiftGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      if (!req.file) {
        res.status(422).json({ data: null, error: { code: 'IMAGE_REQUIRED', message: 'A payment proof image file is required' }, meta: null });
        return;
      }
      const body = req.body as { branch_id: string; shift_id?: string; type: ImageProofType };
      // Same trust pattern as POST / above — shiftGuard already resolved
      // (and auto-opened, if needed) the authenticated cashier's own active
      // shift onto req.activeShift, so the cashier never needs to have a
      // shift id loaded client-side before capturing payment proof.
      const shiftId = req.activeShift?.id ?? body.shift_id;
      if (!shiftId) {
        res.status(422).json({ data: null, error: { code: 'INVALID_SHIFT', message: 'No active shift could be resolved for this upload' }, meta: null });
        return;
      }
      const result = await transactionsService.uploadPaymentProof(
        { branchId: body.branch_id, shiftId, type: body.type },
        { buffer: req.file.buffer, originalname: req.file.originalname },
        { id: req.user.user_id, role: req.user.role },
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// Task 209.5 — PWD/Senior Citizen discount-proof upload. Same middleware
// order and shift-resolution trust pattern as POST /payment-proof above.
router.post(
  '/discount-proof',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  (req: Request, res: Response, next: NextFunction) => {
    discountProofUpload.single('proof')(req, res, (error: unknown) => {
      if (error) {
        handleModuleError(
          error instanceof multer.MulterError
            ? new TransactionError('IMAGE_TOO_LARGE', 'Image must be 5MB or smaller', 422)
            : error,
          res,
          next,
        );
        return;
      }
      next();
    });
  },
  validate(discountProofUploadRequestSchema),
  branchGuard,
  shiftGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      if (!req.file) {
        res.status(422).json({ data: null, error: { code: 'IMAGE_REQUIRED', message: 'A discount proof image file is required' }, meta: null });
        return;
      }
      const body = req.body as { branch_id: string; shift_id?: string; type: ImageProofType };
      const shiftId = req.activeShift?.id ?? body.shift_id;
      if (!shiftId) {
        res.status(422).json({ data: null, error: { code: 'INVALID_SHIFT', message: 'No active shift could be resolved for this upload' }, meta: null });
        return;
      }
      const result = await transactionsService.uploadDiscountProof(
        { branchId: body.branch_id, shiftId, type: body.type },
        { buffer: req.file.buffer, originalname: req.file.originalname },
        { id: req.user.user_id, role: req.user.role },
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

interface CreateHoldOrderBody {
  branch_id: string;
  shift_id: string;
  items: CartItem[];
}

// Registered before /:transactionId — same reasoning as products.router.ts's
// GET /catalog: Express matches routes in order, and "/hold" would otherwise
// be captured as a :transactionId param.
router.post(
  '/hold',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  branchGuard,
  shiftGuard,
  validate(createHoldOrderSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as CreateHoldOrderBody;
      const holdOrder = await transactionsService.holdOrder(
        {
          branchId: body.branch_id,
          shiftId: body.shift_id,
          cashierId: req.user.user_id,
          items: body.items.map((item) => ({
            productId: item.product_id,
            productVariantId: item.product_variant_id,
            flavorId: item.flavor_id,
            selectedFlavors: item.selected_flavors?.map((sf) => ({ slotIndex: sf.slot_index, snackProductVariantId: sf.snack_product_variant_id, flavorId: sf.flavor_id })),
            quantity: item.quantity,
          })),
        },
        req.ip ?? null,
      );
      res.status(201).json({ data: holdOrder, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

// Task 209.51 audit finding — branchGuard here only ever validated the
// branch_id query param against the caller's own scope; it never checked
// that shift_id (the value the handler actually queries by) belongs to that
// same branch. A branch/staff actor could pass their own valid branch_id
// alongside an arbitrary foreign shift_id and list another branch's held
// carts. listHoldOrders now takes branch_id too and verifies the shift
// resolves to it (same check already done in POST /hold's holdOrder()).
router.get('/hold', authenticate, allRoles, requireActiveEmployee, requirePasswordChange, branchGuard, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const shiftId = req.query.shift_id as string | undefined;
    if (!shiftId) {
      res.status(400).json({ data: null, error: { code: 'SHIFT_ID_REQUIRED' }, meta: null });
      return;
    }
    const branchId = (req.query.branch_id as string | undefined) ?? (req.query.branchId as string | undefined);
    if (!branchId) {
      res.status(400).json({ data: null, error: { code: 'BRANCH_ID_REQUIRED' }, meta: null });
      return;
    }
    const result = await transactionsService.listHoldOrders(shiftId, branchId);
    res.status(200).json({ data: result, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

// Task 209.51 audit finding — this route previously had no branch check at
// all (not even an inline one): any authenticated, active employee/branch
// account could release (and thereby view + effectively cancel) another
// branch's held order by ID. Same inline fetch-then-check pattern as
// POST /:transactionId/void and /refund below.
router.post(
  '/hold/:holdOrderId/release',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const holdOrder = await transactionsService.getHoldOrderById(req.params.holdOrderId as string);
      if (!(await hasBranchAccess(req.user, holdOrder.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      const released = await transactionsService.releaseHoldOrder(
        req.params.holdOrderId as string,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: released, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.get('/', authenticate, allRoles, requireActiveEmployee, requirePasswordChange, branchGuard, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const parsed = transactionListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({
        data: null,
        error: { code: 'VALIDATION_ERROR', fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
        meta: null,
      });
      return;
    }
    const result = await transactionsService.listTransactions({
      branchId: parsed.data.branch_id,
      shiftId: parsed.data.shift_id,
      status: parsed.data.status,
      paymentMethod: parsed.data.payment_method,
      dateFrom: parsed.data.date_from,
      dateTo: parsed.data.date_to,
      receiptSearch: parsed.data.receipt_search,
      discountedOnly: parsed.data.discounted_only === 'true',
      discountKey: parsed.data.discount_key,
      cashierId: parsed.data.cashier_id,
      productName: parsed.data.product_name,
      statusGroup: parsed.data.status_group,
      page: parsed.data.page,
      limit: parsed.data.limit,
    });
    res.status(200).json({ data: result, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

// POS-PERF-P40 — Download Transaction PDF (Reports transaction panel).
// adminOrSupervisor: the same roles that can see Customer ID in the panel.
// A chosen branch must be accessible; without one, the export is limited to
// the caller's accessible branches. A single transaction_id is checked
// against its own branch. Declared before '/:transactionId'.
router.get('/export/pdf', authenticate, adminOrSupervisor, requirePasswordChange, cancelPdfWhenClientLeaves, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const parsed = transactionExportQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({
        data: null,
        error: { code: 'VALIDATION_ERROR', fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
        meta: null,
      });
      return;
    }
    const query = parsed.data;
    let branchIds: string[] | undefined;
    let branchName: string | null = null;
    if (query.transaction_id) {
      const transaction = await transactionsService.getTransactionById(query.transaction_id);
      if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
    } else if (query.branch_id) {
      if (!(await hasBranchAccess(req.user, query.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      branchName = await transactionsService.getBranchName(query.branch_id);
    } else {
      const accessible = await getAccessibleBranchIds(req.user);
      branchIds = accessible === 'all' ? undefined : accessible;
    }
    const result = await transactionsService.exportTransactionsPdf(
      {
        transactionId: query.transaction_id,
        branchId: query.transaction_id ? undefined : query.branch_id,
        branchIds,
        status: query.transaction_id ? undefined : query.status,
        paymentMethod: query.transaction_id ? undefined : query.payment_method,
        dateFrom: query.transaction_id ? undefined : query.date_from,
        dateTo: query.transaction_id ? undefined : query.date_to,
        receiptSearch: query.transaction_id ? undefined : query.receipt_search,
      },
      { branchName },
      { id: req.user.user_id, role: req.user.role },
      req.ip ?? null,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(result.buffer);
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.get('/discount-audit', authenticate, adminOrSupervisor, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const parsed = discountAuditQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({
        data: null,
        error: { code: 'VALIDATION_ERROR', fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
        meta: null,
      });
      return;
    }
    let branchIds: 'all' | string[];
    if (parsed.data.branch_id) {
      if (!(await hasBranchAccess(req.user, parsed.data.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      branchIds = [parsed.data.branch_id];
    } else {
      branchIds = await getAccessibleBranchIds(req.user);
    }
    const result = await transactionsService.getDiscountAuditTrail(
      {
        branchIds,
        discountType: parsed.data.discount_type,
        dateFrom: parsed.data.date_from,
        dateTo: parsed.data.date_to,
        discountKey: parsed.data.discount_key,
        transactionIds: parsed.data.transaction_ids,
        page: parsed.data.page,
        limit: parsed.data.limit,
      },
      { id: req.user.user_id, role: req.user.role },
      req.ip ?? null,
    );
    res.status(200).json({ data: result, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

// POS-PERF-P15R3 — lets the terminal UI resolve a checkout attempt whose
// HTTP response was lost (timeout, dropped connection, reload/browser-close
// mid-request) against the database itself, instead of treating "I never
// got a response" as proof the sale never happened. Must be declared before
// the generic '/:transactionId' GET below — Express matches routes in
// registration order, and 'by-idempotency-key' would otherwise be consumed
// as a (nonexistent) transactionId. allRoles, same as the plain
// GET /:transactionId right below: a cashier/branch account needs to resolve
// its own uncertain attempt just as much as an admin reviewing one later.
//
// POS-PERF-P15R5 — this handler is now PURELY READ-ONLY: it used to also
// durably fence a never-claimed key as a side effect of this GET (see the
// removed call to claimCheckoutAttempt in the old resolveCheckoutAttempt),
// which meant a plain status check could itself change server state. That
// write — permanently abandoning a key so a replacement is actually safe to
// mint — now only ever happens via the explicit POST
// /by-idempotency-key/:key/abandon below, which requires its own branch
// authorization exactly like this GET does, but is a deliberate action a
// client takes, never a side effect of checking status.
//
// Response shapes (replacing the old plain transaction-or-404):
//   200 { status: 'committed', transaction }  — sale exists, safe to show it
//   200 { status: 'failed' }                  — original attempt confirmed
//                                                its own pre-commit rollback;
//                                                safe to mint a replacement
//                                                key now, no abandon call
//                                                needed
//   200 { status: 'abandoned' }               — a client already durably
//                                                abandoned this key via the
//                                                POST action; permanently
//                                                dead, safe to mint a
//                                                replacement
//   200 { status: 'in_progress' }             — original attempt is still
//                                                live; caller MUST keep the
//                                                same key and recheck
//   404 { code: 'IDEMPOTENCY_KEY_NOT_FOUND' }  — no CheckoutAttempt row
//                                                exists yet (purely factual
//                                                — NOT a signal that it is
//                                                safe to remint; the claiming
//                                                request may simply be
//                                                delayed. The caller MUST
//                                                call the abandon action and
//                                                act on ITS result, never on
//                                                this absence alone)
// branchId authorization is enforced against whichever record actually
// carries it (the Transaction for 'committed', the CheckoutAttempt
// otherwise) — hasBranchAccess still gates which branch's attempt/sale a
// caller is allowed to see or learn is in progress, exactly as before.
//
// ?branch_id= stays required even though this handler no longer writes:
// callers always already know their own branch, and keeping the same
// required param as the abandon POST below means one query-string
// convention for both halves of this recovery flow.
router.get(
  '/by-idempotency-key/:key',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const branchId = typeof req.query.branch_id === 'string' ? req.query.branch_id : null;
      if (!branchId) {
        res.status(400).json({ data: null, error: { code: 'VALIDATION_ERROR', message: 'branch_id query parameter is required' }, meta: null });
        return;
      }
      if (!(await hasBranchAccess(req.user, branchId))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      const resolution = await transactionsService.resolveCheckoutAttempt(req.params.key as string, branchId, req.user.user_id);
      if (resolution.status === 'not_found') {
        res.status(404).json({ data: null, error: { code: 'IDEMPOTENCY_KEY_NOT_FOUND' }, meta: null });
        return;
      }
      if (!(await hasBranchAccess(req.user, resolution.branchId))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      if (resolution.status === 'committed') {
        res.status(200).json({ data: { status: 'committed', transaction: resolution.transaction }, error: null, meta: null });
        return;
      }
      res.status(200).json({ data: { status: resolution.status }, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

interface AbandonCheckoutAttemptBody {
  branch_id: string;
}

// POS-PERF-P15R5 — the explicit, authenticated write the GET above used to
// perform as a read side effect. A client that has decided to give up on an
// idempotency key (the GET above came back 'not_found' or it has simply
// decided not to wait any longer) calls this BEFORE minting and submitting
// a replacement key, so the old key is durably, permanently fenced first.
// Requires its own branch authorization (hasBranchAccess), exactly like the
// GET above and every other branch-scoped mutation in this API — body
// branch_id, not query, since this is a POST.
//
// Response shapes:
//   200 { status: 'abandoned' }    — this key is now permanently dead
//                                     (fenced by this call or an earlier
//                                     one); safe to mint a replacement
//   200 { status: 'committed', transaction } — a sale already exists under
//                                     this key; show it, do not abandon
//   200 { status: 'in_progress' }  — a genuinely live attempt (an
//                                     already-issued same-key retry, or the
//                                     real original request) won the race
//                                     for this key; NOT safe to mint a
//                                     replacement — keep waiting
router.post(
  '/by-idempotency-key/:key/abandon',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as AbandonCheckoutAttemptBody;
      const branchId = typeof body.branch_id === 'string' ? body.branch_id : null;
      if (!branchId) {
        res.status(400).json({ data: null, error: { code: 'VALIDATION_ERROR', message: 'branch_id is required' }, meta: null });
        return;
      }
      if (!(await hasBranchAccess(req.user, branchId))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      const result = await transactionsService.abandonCheckoutAttempt(req.params.key as string, branchId, req.user.user_id);
      if (result.status === 'committed') {
        res.status(200).json({ data: { status: 'committed', transaction: result.transaction }, error: null, meta: null });
        return;
      }
      res.status(200).json({ data: { status: result.status }, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.get('/:transactionId', authenticate, allRoles, requireActiveEmployee, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
    // branchGuard can't run here — it extracts branch_id from params/query/
    // body, and this route only has a transaction id in the URL. Same inline
    // pattern as GET /ingredients/:id and GET /shifts/:shiftId.
    if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
      res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
      return;
    }
    res.status(200).json({ data: transaction, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

router.get('/:transactionId/payment-proof', authenticate, allRoles, requireActiveEmployee, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
    // Same inline branch-scope check as GET /:transactionId — branchGuard
    // can't run here, there's only a transaction id in the URL.
    if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
      res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
      return;
    }
    // POS-PERF-P40 — ?download=1 returns a fresh attachment-disposition URL instead of the inline one.
    const result =
      req.query.download === '1'
        ? await transactionsService.getPaymentProofDownload(req.params.transactionId as string)
        : await transactionsService.getPaymentProofUrl(req.params.transactionId as string);
    res.status(200).json({ data: result, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

// Task 209.5 — signed discount-proof URL. Same authorization stack and
// branch-scope check as GET /:transactionId/payment-proof above: any
// authenticated, active employee with access to the transaction's branch
// (the Discount Compliance report's View Proof dialog is the caller).
router.get('/:transactionId/discount-proof', authenticate, allRoles, requireActiveEmployee, requirePasswordChange, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!requireUser(req, res)) return;
    const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
    if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
      res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
      return;
    }
    const result =
      req.query.download === '1'
        ? await transactionsService.getDiscountProofDownload(req.params.transactionId as string)
        : await transactionsService.getDiscountProofUrl(req.params.transactionId as string);
    res.status(200).json({ data: result, error: null, meta: null });
  } catch (error) {
    handleModuleError(error, res, next);
  }
});

// POS-PERF-P15R — admin-actionable recovery for a sale whose background
// inventory deduction exhausted its retries ('failed'): requeue the job
// without touching the sale itself. adminOrSupervisor only, same as the
// other inventory-correcting actions in this file — a cashier/branch
// account cannot force a reprocessing attempt.
router.post(
  '/:transactionId/retry-inventory-deduction',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
      if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      const result = await transactionsService.retryInventoryDeduction(
        req.params.transactionId as string,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.post(
  '/:transactionId/void',
  authenticate,
  // CR-003: a branch account may approve its own branch's void requests.
  adminSupervisorOrBranch,
  requirePasswordChange,
  validate(voidTransactionRequestSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
      if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      const body = req.body as { void_reason: string };
      const updated = await transactionsService.voidTransaction(
        req.params.transactionId as string,
        body.void_reason,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: updated, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.post(
  '/:transactionId/refund',
  authenticate,
  // CR-003: same reasoning as void above — structurally identical
  // branch-scoped exception-approval action, not explicitly named by the
  // task but following the same pattern (judgment call, see report).
  adminSupervisorOrBranch,
  requirePasswordChange,
  validate(refundTransactionRequestSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
      if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      const body = req.body as { refund_reason: string };
      const updated = await transactionsService.refundTransaction(
        req.params.transactionId as string,
        body.refund_reason,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: updated, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

router.post(
  '/:transactionId/receipt-printed',
  authenticate,
  allRoles,
  requireActiveEmployee,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const transaction = await transactionsService.getTransactionById(req.params.transactionId as string);
      if (!(await hasBranchAccess(req.user, transaction.branch_id))) {
        res.status(403).json({ data: null, error: { code: 'BRANCH_ACCESS_DENIED' }, meta: null });
        return;
      }
      await transactionsService.markReceiptPrinted(
        req.params.transactionId as string,
        { id: req.user.user_id, role: req.user.role },
        req.ip ?? null,
      );
      res.status(200).json({ data: { success: true }, error: null, meta: null });
    } catch (error) {
      handleModuleError(error, res, next);
    }
  },
);

export { router as transactionsRouter };
