import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { isDeletedBranchWrite, isDeletedProductWrite, isFencedBranchWrite } from './lib/foreign-key-restriction.js';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import * as Sentry from '@sentry/node';
import { config } from './config/index.js';
import { apiLimiter } from './middleware/rate-limiter.js';
import { csrfGuard } from './middleware/csrf-guard.js';
import { writeGate } from './middleware/write-gate.js';

import { authRouter } from './modules/auth/auth.router.js';
import { branchesRouter } from './modules/branches/branches.router.js';
import { productsRouter } from './modules/products/products.router.js';
import { flavorsRouter } from './modules/flavors/flavors.router.js';
import { inventoryRouter, inventoryBranchRouter } from './modules/inventory/inventory.router.js';
import { transactionsRouter } from './modules/transactions/transactions.router.js';
import { discountsRouter } from './modules/discounts/discounts.router.js';
import { receiptsRouter } from './modules/receipts/receipts.router.js';
import { employeesRouter } from './modules/employees/employees.router.js';
import { attendanceRouter } from './modules/attendance/attendance.router.js';
import { payrollRouter } from './modules/payroll/payroll.router.js';
import { cashRouter } from './modules/cash/cash.router.js';
import { reportsRouter } from './modules/reports/reports.router.js';
import { dsrRouter } from './modules/dsr/dsr.router.js';
import { notificationsRouter } from './modules/notifications/notifications.router.js';
import { auditRouter } from './modules/audit/audit.router.js';
import { fraudRouter } from './modules/fraud/fraud.router.js';
import { expensesRouter } from './modules/expenses/expenses.router.js';
import { expenseTypesRouter } from './modules/expense-types/expense-types.router.js';
import { extraSuppliesRouter } from './modules/extra-supplies/extra-supplies.router.js';
import { settingsRouter, branchReceiptConfigRouter } from './modules/settings/settings.router.js';
import { productInventoryRouter } from './modules/product-inventory/product-inventory.router.js';
import { universalInventoryRouter, inventoryStockBranchRouter } from './modules/universal-inventory/universal-inventory.router.js';
import { inventoryApprovalRouter } from './modules/inventory-approval/inventory-approval.router.js';
import { staffPinRouter } from './modules/staff-pin/staff-pin.router.js';
import { productComponentsRouter } from './modules/product-components/product-components.router.js';
import { recipeReadinessRouter } from './modules/recipe-readiness/recipe-readiness.router.js';
import { shadowBomDeductionRouter } from './modules/shadow-bom-deduction/shadow-bom-deduction.router.js';
import { productCategoriesRouter } from './modules/product-categories/product-categories.router.js';
import { productTypesRouter } from './modules/product-types/product-types.router.js';
import { productOptionsRouter } from './modules/product-options/product-options.router.js';
import { catalogAssignmentRouter } from './modules/catalog-assignment/catalog-assignment.router.js';
import { AuthError } from './modules/auth/auth.types.js';
import { PdfRenderError } from './lib/reports/pdf-render-pool.js';

export const app: Express = express();

// Render puts the app behind exactly one reverse proxy hop — trusting
// only that hop (not `true`, which trusts the whole chain) keeps
// X-Forwarded-For spoofable-client-side while still letting
// express-rate-limit read the real client IP.
app.set('trust proxy', 1);

app.use(helmet());
app.use(cors({ origin: config.frontendUrl, credentials: true, exposedHeaders: ['Content-Disposition', 'Content-Type', 'Content-Length'] }));
app.use(express.json());
app.use(cookieParser());
app.use(morgan(config.isProduction ? 'combined' : 'dev'));

// Liveness check must never depend on Redis (rate limiting's backing
// store) — an uptime monitor or orchestrator's health probe should
// succeed even during a Redis outage, which is exactly the situation
// where you most need to know the API process itself is still up.
app.get('/health', (_req: Request, res: Response) => {
  res.json({ data: { status: 'ok' }, error: null, meta: null });
});

app.use(apiLimiter);

// Double-submit cookie CSRF check for state-changing requests — see
// middleware/csrf-guard.ts for the exemption rationale.
app.use(csrfGuard);

// POS-PERF-P16 — server-enforced maintenance/write gate. Runs before every
// router below, so checkout and inventory-mutating routes are blocked
// (503) the instant the gate is closed, with no per-router wiring to keep
// in sync — see middleware/write-gate.ts for exactly which paths/methods
// are in scope and the narrowly-authorized bypass.
app.use(writeGate);

app.use('/api/auth', authRouter);
app.use('/api/branches', branchesRouter);
// Same prefix as branchesRouter — no path collision (branchesRouter owns
// /:branchId and its assignments/status/stats sub-paths; this one only
// matches /:branchId/inventory*), Express tries each mounted router in order.
app.use('/api/branches', inventoryBranchRouter);
app.use('/api/products', productsRouter);
app.use('/api/flavors', flavorsRouter);
app.use('/api/inventory', inventoryRouter);
app.use('/api/transactions', transactionsRouter);
app.use('/api/discounts', discountsRouter);
app.use('/api/receipts', receiptsRouter);
app.use('/api/employees', employeesRouter);
app.use('/api/attendance', attendanceRouter);
app.use('/api/payroll', payrollRouter);
app.use('/api/cash', cashRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/dsr', dsrRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/audit', auditRouter);
app.use('/api/fraud', fraudRouter);
app.use('/api/expenses', expensesRouter);
app.use('/api/expense-types', expenseTypesRouter);
app.use('/api/extra-supplies', extraSuppliesRouter);
app.use('/api/settings', settingsRouter);
// Same prefix as branchesRouter — no path collision (branchesRouter owns
// /:branchId; this owns /:branchId/receipt-config).
app.use('/api/branches', branchReceiptConfigRouter);
app.use('/api/product-inventory', productInventoryRouter);
app.use('/api/universal-inventory', universalInventoryRouter);
app.use('/api/branches', inventoryStockBranchRouter);
app.use('/api/product-components', productComponentsRouter);
app.use('/api/recipe-readiness', recipeReadinessRouter);
app.use('/api/shadow-bom-deduction', shadowBomDeductionRouter);
app.use('/api/product-categories', productCategoriesRouter);
app.use('/api/product-types', productTypesRouter);
app.use('/api/product-options', productOptionsRouter);
app.use('/api/inventory-approvals', inventoryApprovalRouter);
app.use('/api/staff-pin', staffPinRouter);
app.use('/api/catalog-assignments', catalogAssignmentRouter);

// Express 5 catch-all syntax (path-to-regexp v8) — '*' alone is no longer valid.
app.use('/{*splat}', (_req: Request, res: Response) => {
  res.status(404).json({ data: null, error: { code: 'NOT_FOUND' }, meta: null });
});

// Global error handler — must be registered last, with all four params, for
// Express to recognize it as an error handler rather than a normal route.
app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof AuthError) {
    res.status(error.statusCode).json({ data: null, error: { code: error.code, message: error.message }, meta: null });
    return;
  }

  // POS-PERF-P62 — a refused or stopped PDF is an answer, never an empty download.
  if (error instanceof PdfRenderError) {
    if (res.writableEnded || res.destroyed) return;
    if (error.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(error.retryAfterSeconds));
    res.status(error.statusCode).json({ data: null, error: { code: error.code, message: error.message }, meta: null });
    return;
  }

  // POS-PERF-P68 — the branch is being force-deleted; the operation may still be stopped, so this is retryable.
  if (isFencedBranchWrite(error)) {
    if (res.headersSent) return;
    res.status(409).json({
      data: null,
      error: {
        code: 'BRANCH_DELETION_IN_PROGRESS',
        message: 'This branch is being deleted. Nothing was saved.',
      },
      meta: null,
    });
    return;
  }

  // POS-PERF-P67 — a write for a branch that was deleted meanwhile is refused by the database; say so.
  if (isDeletedBranchWrite(error)) {
    if (res.headersSent) return;
    res.status(409).json({
      data: null,
      error: { code: 'BRANCH_DELETED', message: 'This branch has been deleted. Nothing was saved.' },
      meta: null,
    });
    return;
  }

  // Product permanent delete — a write naming a product deleted meanwhile is refused by the database; say so.
  if (isDeletedProductWrite(error)) {
    if (res.headersSent) return;
    res.status(409).json({
      data: null,
      error: { code: 'PRODUCT_DELETED', message: 'This product was permanently deleted. Nothing was saved.' },
      meta: null,
    });
    return;
  }

  Sentry.captureException(error, {
    tags: { path: req.path, method: req.method },
    user: req.user ? { id: req.user.user_id } : undefined,
  });
  console.error('Unhandled error:', error);

  // Never leak internals to the client — generic message only.
  res.status(500).json({ data: null, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' }, meta: null });
});
