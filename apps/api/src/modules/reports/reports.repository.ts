import { Prisma, type $Enums } from '@prisma/client';
import {
  discountDisplayName,
  discountIdentityKey,
  discountProofRequirement,
  DISCOUNT_PROOF_REQUIREMENT_LABELS,
  isVatExemptDiscountType,
  proofCompletionPercent,
  readManualDiscountEvidence,
  resolveCalculationMode,
  MANUAL_DISCOUNT_TYPE,
  MANUAL_TOTAL_CALCULATION,
  TAX_NOT_CALCULATED_LABEL,
  type ReportPeriodSummary,
  type SaleCalculationMode,
} from '@potato-corner/shared';
import { prisma } from '../../lib/prisma.js';
import { manilaDateKey, dayBounds, monthBounds } from '../../lib/manila-time.js';
import { availableStock, classifyStockStatus } from '../universal-inventory/stock-classification.js';
import { universalInventoryRepository } from '../universal-inventory/universal-inventory.repository.js';
import { EXTRA_SUPPLY_MOVEMENT_REFERENCE } from '../universal-inventory/universal-inventory.types.js';
import { convertQuantity, UnitConversionError } from '../product-components/unit-conversion.util.js';
import { computeFinancialMetrics } from '../../lib/financial-metrics.js';
import { decryptField } from '../../lib/encryption.js';
import { discountKeyWhere } from '../../lib/discount-key-where.js';
import type {
  ReportFilters,
  ReportType,
  DailySalesReportRow,
  DailySalesTransactionRow,
  ShiftSummaryReportRow,
  CashReconciliationReportRow,
  VoidRefundReportRow,
  DiscountComplianceReportRow,
  PaymentMethodMixReportRow,
  InventoryMovementReportRow,
  InventoryValueSummary,
  InventoryConsumptionSummaryReportRow,
  IngredientWeightKgRow,
  PackagingPcRow,
  IngredientWeightTotalsKg,
  PackagingTotalsPc,
  AttendanceSummaryReportRow,
  FraudAlertSummaryReportRow,
  ProductPerformanceReportRow,
  FlavorPerformanceReportRow,
  EmployeePerformanceReportRow,
  InventoryValuationReportRow,
  AdminInventoryValuationRollupResponse,
  BranchComparisonReportRow,
  InventoryAnalyticsReport,
} from './reports.types.js';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// Matches InventoryStockMovement.unitCost's @db.Decimal(10, 4) precision —
// round2 would visibly truncate a sub-peso unit cost (e.g. ₱0.4023/g).
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

// TASK 149 — kg totals need more precision than the native-unit round2 (2dp):
// a tbsp/tsp-derived factor can land on a value like 23.5 tbsp x 7g / 1000 =
// 0.1645kg, which round2 (or even 3dp rounding) would visibly truncate.
// Rounds to 6dp purely to strip floating-point dust, never the value itself.
function round3(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Reports repository. All Prisma calls for this module live here — the
 * router and service layers never call Prisma directly.
 */
function inventoryMovementWhere(filters: ReportFilters) {
  return {
    branchId: filters.branchId,
    performedByUserId: filters.actorId,
    movementType: filters.movementType,
    createdAt: dateRangeFilter(filters),
  };
}

function dateRangeFilter(filters: ReportFilters): { gte?: Date; lte?: Date } | undefined {
  if (!filters.dateFrom && !filters.dateTo) return undefined;
  return {
    ...(filters.dateFrom && { gte: filters.dateFrom }),
    ...(filters.dateTo && { lte: filters.dateTo }),
  };
}

type VoidRefundTransaction = Prisma.TransactionGetPayload<{
  include: {
    branch: { select: { name: true } };
    cashier: { select: { firstName: true; lastName: true } };
    voidedBy: { select: { firstName: true; lastName: true } };
    refundedBy: { select: { firstName: true; lastName: true } };
  };
}>;

function mapVoidRefundRow(tx: VoidRefundTransaction): VoidRefundReportRow {
  const isVoided = tx.status === 'voided';
  const actionedBy = isVoided ? tx.voidedBy : tx.refundedBy;
  return {
    transaction_id: tx.id,
    transaction_number: tx.transactionNumber,
    branch_id: tx.branchId,
    branch_name: tx.branch.name,
    cashier_name: `${tx.cashier.firstName} ${tx.cashier.lastName}`,
    status: tx.status as 'voided' | 'refunded',
    total_amount: tx.totalAmount.toNumber(),
    reason: isVoided ? tx.voidReason : tx.refundReason,
    actioned_by_name: actionedBy ? `${actionedBy.firstName} ${actionedBy.lastName}` : null,
    actioned_at: (isVoided ? tx.voidedAt : tx.refundedAt)?.toISOString() ?? null,
    created_at: tx.createdAt.toISOString(),
  };
}

interface InventorySnapshotRow {
  branchId: string;
  branchName: string;
  inventoryItemId: string;
  itemName: string;
  unitId: string;
  unitCode: string;
  unitDimension: $Enums.UnitDimension;
  opening: number;
  consumedToday: number;
  consumedMonth: number;
  remaining: number;
}

// Shared by getInventorySummarySplit below — same stock/movement query
// TASK 144 established, extended (TASK 149) to also select the base unit's
// id/dimension so the KG roll-up can resolve conversions and exclude
// COUNT-dimension (packaging) items without a second round-trip per item.
async function fetchInventorySnapshot(filters: ReportFilters): Promise<InventorySnapshotRow[]> {
  const now = new Date();
  const { dayStart, dayEnd } = dayBounds(now);
  const { monthStart, monthEnd } = monthBounds(now);

  const stocks = await prisma.inventoryStock.findMany({
    where: {
      ...(filters.branchId && { branchId: filters.branchId }),
      inventoryItem: { deletedAt: null, trackInventory: true },
    },
    select: {
      branchId: true,
      inventoryItemId: true,
      quantityOnHand: true,
      branch: { select: { name: true } },
      inventoryItem: { select: { name: true, baseUnit: { select: { id: true, code: true, dimension: true } } } },
    },
    orderBy: { inventoryItem: { name: 'asc' } },
  });
  if (stocks.length === 0) return [];

  const itemIds = Array.from(new Set(stocks.map((s) => s.inventoryItemId)));
  const branchIds = Array.from(new Set(stocks.map((s) => s.branchId)));
  const movementScope = { inventoryItemId: { in: itemIds }, branchId: { in: branchIds } };

  const [todayNet, todaySales, monthSales] = await Promise.all([
    prisma.inventoryStockMovement.groupBy({
      by: ['branchId', 'inventoryItemId'],
      where: { ...movementScope, createdAt: { gte: dayStart, lte: dayEnd } },
      _sum: { quantityChange: true },
    }),
    prisma.inventoryStockMovement.groupBy({
      by: ['branchId', 'inventoryItemId'],
      where: { ...movementScope, movementType: 'SALE', createdAt: { gte: dayStart, lte: dayEnd } },
      _sum: { quantityChange: true },
    }),
    prisma.inventoryStockMovement.groupBy({
      by: ['branchId', 'inventoryItemId'],
      where: { ...movementScope, movementType: 'SALE', createdAt: { gte: monthStart, lte: monthEnd } },
      _sum: { quantityChange: true },
    }),
  ]);

  const toMap = (rows: typeof todayNet, abs: boolean) =>
    new Map(rows.map((r) => [`${r.branchId}:${r.inventoryItemId}`, abs ? Math.abs(r._sum.quantityChange?.toNumber() ?? 0) : (r._sum.quantityChange?.toNumber() ?? 0)]));
  const todayNetMap = toMap(todayNet, false);
  const todaySalesMap = toMap(todaySales, true);
  const monthSalesMap = toMap(monthSales, true);

  return stocks.map((s) => {
    const key = `${s.branchId}:${s.inventoryItemId}`;
    const remaining = s.quantityOnHand.toNumber();
    const opening = remaining - (todayNetMap.get(key) ?? 0);
    const consumedToday = todaySalesMap.get(key) ?? 0;
    const consumedMonth = monthSalesMap.get(key) ?? 0;

    return {
      branchId: s.branchId,
      branchName: s.branch.name,
      inventoryItemId: s.inventoryItemId,
      itemName: s.inventoryItem.name,
      unitId: s.inventoryItem.baseUnit.id,
      unitCode: s.inventoryItem.baseUnit.code,
      unitDimension: s.inventoryItem.baseUnit.dimension,
      opening: round2(opening),
      consumedToday: round2(consumedToday),
      consumedMonth: round2(consumedMonth),
      remaining: round2(remaining),
    };
  });
}

// TASK 149 conversion precedence: an item's base unit already being kg/g is
// checked first (no DB call needed), then a kg-targeted lookup (which
// convertQuantity itself resolves item-specific before global), then a
// g-targeted lookup on the same item/global precedence, converted to kg.
// This collapses the spec's 6-step item/global x kg/g precedence into two
// convertQuantity calls; the only scenario it orders differently from a
// strict per-step reading is an item having a g-specific override while a
// *different*, global kg conversion also exists for the same unit — not a
// real configuration in this system's seed/admin data. Returns null (never
// throws) when no conversion path exists, so the item is excluded from the
// KG total only, never from the native-unit report.
async function resolveKgFactor(
  fromUnitId: string,
  inventoryItemId: string,
  kgUnitId: string | undefined,
  gUnitId: string | undefined,
): Promise<Prisma.Decimal | null> {
  if (kgUnitId && fromUnitId === kgUnitId) return new Prisma.Decimal(1);
  if (gUnitId && fromUnitId === gUnitId) return new Prisma.Decimal(0.001);

  if (kgUnitId) {
    try {
      return await convertQuantity(1, fromUnitId, kgUnitId, inventoryItemId);
    } catch (err) {
      if (!(err instanceof UnitConversionError)) throw err;
    }
  }

  if (gUnitId) {
    try {
      const grams = await convertQuantity(1, fromUnitId, gUnitId, inventoryItemId);
      return grams.mul(0.001);
    } catch (err) {
      if (!(err instanceof UnitConversionError)) throw err;
    }
  }

  return null;
}

export const reportsRepository = {
  async getDailySales(filters: ReportFilters): Promise<DailySalesReportRow[]> {
    const createdAt = dateRangeFilter(filters);
    const where: Prisma.TransactionWhereInput = {
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(createdAt && { createdAt }),
    };
    const [rows, branches, expenseRows] = await Promise.all([
      prisma.transaction.findMany({
        where,
        select: { branchId: true, status: true, subtotal: true, totalAmount: true, discountAmount: true, vatAmount: true, calculationMode: true, createdAt: true },
      }),
      prisma.branch.findMany({ select: { id: true, name: true } }),
      prisma.expense.findMany({
        where: { deletedAt: null, ...(filters.branchId && { branchId: filters.branchId }), ...(createdAt && { incurredAt: createdAt }) },
        select: { branchId: true, amount: true, incurredAt: true },
      }),
    ]);
    const branchNameById = new Map(branches.map((b) => [b.id, b.name]));

    const bucketKey = (date: Date, branchId: string) => `${manilaDateKey(date)}_${branchId}`;

    const expenseByBucket = new Map<string, number>();
    for (const expense of expenseRows) {
      const key = bucketKey(expense.incurredAt, expense.branchId);
      expenseByBucket.set(key, (expenseByBucket.get(key) ?? 0) + expense.amount.toNumber());
    }

    interface Bucket {
      reportDate: string;
      branchId: string;
      branchName: string;
      grossSales: number;
      discountTotal: number;
      vatTotal: number;
      refundTotal: number;
      completedCount: number;
      voidedCount: number;
      refundedCount: number;
      taxNotCalculatedCount: number;
      taxNotCalculatedSales: number;
    }
    const buckets = new Map<string, Bucket>();
    for (const row of rows) {
      const reportDate = manilaDateKey(row.createdAt);
      const key = `${reportDate}_${row.branchId}`;
      const existing = buckets.get(key) ?? {
        reportDate,
        branchId: row.branchId,
        branchName: branchNameById.get(row.branchId) ?? 'Unknown Branch',
        grossSales: 0,
        discountTotal: 0,
        vatTotal: 0,
        refundTotal: 0,
        completedCount: 0,
        voidedCount: 0,
        refundedCount: 0,
        taxNotCalculatedCount: 0,
        taxNotCalculatedSales: 0,
      };
      if (row.status === 'completed') {
        // gross_sales is the pre-discount line-item total (Transaction.subtotal),
        // matching lib/financial-metrics.ts's canonical grossSales definition —
        // Transaction.totalAmount is post-discount and would silently understate
        // gross sales for any discounted transaction (PWD/Senior, promos, etc.).
        existing.grossSales += row.subtotal.toNumber();
        existing.discountTotal += row.discountAmount.toNumber();
        // POS-PERF-P55R2 — a manual-total sale has no VAT figure: it is
        // counted separately, never as ₱0 VAT.
        if (resolveCalculationMode(row.calculationMode) === MANUAL_TOTAL_CALCULATION) {
          existing.taxNotCalculatedCount += 1;
          existing.taxNotCalculatedSales += row.totalAmount.toNumber();
        } else {
          existing.vatTotal += row.vatAmount.toNumber();
        }
        existing.completedCount += 1;
      } else if (row.status === 'voided') {
        existing.voidedCount += 1;
      } else if (row.status === 'refunded') {
        // net_sales below (via computeFinancialMetrics) must subtract this,
        // the same way branchStats' todayNetSales does — otherwise a
        // refunded sale's revenue would silently stay counted as net,
        // diverging from the dashboard's figure for the same branch/day.
        existing.refundTotal += row.totalAmount.toNumber();
        existing.refundedCount += 1;
      }
      buckets.set(key, existing);
    }
    return [...buckets.values()]
      .map((b) => {
        const key = `${b.reportDate}_${b.branchId}`;
        const expenseTotal = expenseByBucket.get(key) ?? 0;
        // computeFinancialMetrics is the one formula every dashboard/report
        // reads from — reusing it here (rather than re-deriving net_sales as
        // totalAmount - vatAmount) keeps this report's net_sales identical to
        // the dashboard's todayNetSales/monthly-sum for the same branch/range,
        // per the "zero calculation differences" reconciliation requirement.
        // P2 Canonical Finance Simplification: no COGS/waste input — inventory
        // cost is not part of this financial model (see lib/financial-metrics.ts).
        const metrics = computeFinancialMetrics({
          grossSales: b.grossSales,
          discountTotal: b.discountTotal,
          refundTotal: b.refundTotal,
          expenseTotal,
        });
        return {
          report_date: b.reportDate,
          branch_id: b.branchId,
          branch_name: b.branchName,
          gross_sales: metrics.grossSales,
          discount_total: metrics.discountTotal,
          refund_total: metrics.refundTotal,
          vat_total: round2(b.vatTotal),
          net_sales: metrics.netSales,
          expense_total: round2(expenseTotal),
          net_operating_result: metrics.netOperatingResult,
          completed_count: b.completedCount,
          voided_count: b.voidedCount,
          refunded_count: b.refundedCount,
          tax_not_calculated_count: b.taxNotCalculatedCount,
          tax_not_calculated_sales: round2(b.taxNotCalculatedSales),
        };
      })
      .sort((a, b) => a.report_date.localeCompare(b.report_date) || a.branch_name.localeCompare(b.branch_name));
  },

  /**
   * One row per transaction, same where-clause shape as
   * transactions.repository.ts's buildListWhere — matches exactly what the
   * Supervisor/Branch Reports page's Daily Sales tab renders (see
   * reports.types.ts's DailySalesTransactionRow doc comment). Used by
   * DAILY_SALES's CSV/PDF export for that tab, and (Task 209.10) also
   * backs the Sold Product Transactions tab's export, which shares the same
   * DAILY_SALES report_type (no dedicated backend ReportType exists for it —
   * see TAB_TO_REPORT_TYPE's comment in reports-view.tsx) and needs
   * cashier/payment method/search/status filtering to match its own
   * on-screen filter bar.
   *
   * status defaults to 'completed' when the caller doesn't pass one —
   * preserving the Daily Sales tab's exact original export contract. The
   * Sold Product Transactions tab only overrides it when its own Status
   * filter is narrowed to one value; left on "All" it still exports
   * completed-only (a known gap: fully closing it needs a dedicated
   * ReportType so the two tabs' exports can be told apart server-side,
   * which is a schema-adjacent change out of this task's scope).
   */
  async getDailySalesTransactions(filters: ReportFilters): Promise<DailySalesTransactionRow[]> {
    const createdAt = dateRangeFilter(filters);
    const rows = await prisma.transaction.findMany({
      where: {
        ...(filters.status ? { status: filters.status } : filters.anyStatus ? {} : { status: 'completed' as const }),
        ...(filters.productName && { items: { some: { productNameSnapshot: filters.productName } } }),
        ...(filters.branchId && { branchId: filters.branchId }),
        ...(createdAt && { createdAt }),
        ...(filters.cashierId && { cashierId: filters.cashierId }),
        ...(filters.paymentMethod && { paymentMethod: filters.paymentMethod }),
        ...(filters.search && { transactionNumber: { contains: filters.search, mode: 'insensitive' } }),
        ...(filters.discountedOnly && { discountType: { not: null } }),
        ...discountKeyWhere(filters.discountKey),
      },
      select: {
        id: true,
        transactionNumber: true,
        status: true,
        paymentMethod: true,
        totalAmount: true,
        vatAmount: true,
        calculationMode: true,
        discountAmount: true,
        discountType: true,
        discountRateUsed: true,
        manualDiscountTypeId: true,
        manualDiscountSnapshot: true,
        createdAt: true,
        cashier: { select: { firstName: true, lastName: true } },
        branch: { select: { name: true } },
        // Task 209.5 — carried on every row (Daily Sales included) but only
        // ever rendered via DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS below,
        // which is the only column set that references transaction_id/
        // branch_name/discount_proof_available — DAILY_SALES_TRANSACTION_COLUMNS
        // is untouched, so the Daily Sales tab's PDF/CSV is unaffected.
        discountProofKey: true,
        // Same encrypted field transactions.service.ts's getDiscountAuditTrail
        // decrypts for the screen. Carried on every row; reports.service.ts's
        // requestExport strips the discount_id_reference column for the
        // 'branch' role before rendering, for both the Daily Sales and
        // Discount Compliance exports that read from this function.
        discountCustomerIdEncrypted: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filters.limit,
    });
    return rows.map((row) => {
      let discountIdReference: string | null = null;
      if (row.discountCustomerIdEncrypted) {
        try {
          discountIdReference = decryptField(row.discountCustomerIdEncrypted);
        } catch (error) {
          // Same fail-safe as getDiscountAuditTrail: a legacy/rotated-key
          // ciphertext must never 500 the export — fall through to null.
          console.error('[reports] failed to decrypt discount_id_reference', {
            transactionId: row.id,
            error: error instanceof Error ? error.message : error,
          });
        }
      }
      // POS-PERF-P55R2 — no VAT figure for a manual-total sale (blank, not 0).
      const isManualTotal = resolveCalculationMode(row.calculationMode) === MANUAL_TOTAL_CALCULATION;
      const evidence = readManualDiscountEvidence(row.manualDiscountSnapshot);
      return {
        transaction_id: row.id,
        receipt_number: row.transactionNumber,
        status: row.status,
        payment_method: row.paymentMethod,
        total_amount: row.totalAmount.toNumber(),
        vat_amount: isManualTotal ? null : row.vatAmount.toNumber(),
        tax_calculation: isManualTotal ? TAX_NOT_CALCULATED_LABEL : null,
        discount_amount: row.discountAmount.toNumber(),
        discount_type: row.discountType,
        // POS-PERF-P59 — from the saved sale only, never the current type.
        discount_name: discountDisplayName(row.discountType, evidence.name),
        discount_key: row.discountType ? discountIdentityKey(row.discountType, row.manualDiscountTypeId) : null,
        discount_proof_requirement: row.discountType ? DISCOUNT_PROOF_REQUIREMENT_LABELS[discountProofRequirement(row.discountType, evidence.require_proof)] : null,
        discount_rate_used: row.discountRateUsed?.toNumber() ?? null,
        discount_id_reference: discountIdReference,
        created_at: row.createdAt.toISOString(),
        cashier_name: `${row.cashier.firstName} ${row.cashier.lastName}`,
        branch_name: row.branch.name,
        discount_proof_available: row.discountProofKey !== null ? 'Yes' : 'No',
      };
    });
  },

  async getShiftSummary(filters: ReportFilters): Promise<ShiftSummaryReportRow[]> {
    const startedAt = dateRangeFilter(filters);
    const shifts = await prisma.shift.findMany({
      where: { ...(filters.branchId && { branchId: filters.branchId }), ...(startedAt && { startedAt }) },
      include: { branch: { select: { name: true } }, cashier: { select: { firstName: true, lastName: true } } },
      orderBy: { startedAt: 'desc' },
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    return shifts.map((shift) => ({
      shift_id: shift.id,
      branch_id: shift.branchId,
      branch_name: shift.branch.name,
      cashier_id: shift.cashierId,
      cashier_name: `${shift.cashier.firstName} ${shift.cashier.lastName}`,
      status: shift.status,
      started_at: shift.startedAt.toISOString(),
      closed_at: shift.closedAt ? shift.closedAt.toISOString() : null,
      opening_cash_amount: shift.openingCashAmount.toNumber(),
      closing_cash_amount: shift.closingCashAmount ? shift.closingCashAmount.toNumber() : null,
      expected_closing_cash: shift.expectedClosingCash ? shift.expectedClosingCash.toNumber() : null,
      cash_variance: shift.cashVariance ? shift.cashVariance.toNumber() : null,
      variance_approved: shift.varianceApproved,
      cash_sales_total: shift.cashSalesTotal.toNumber(),
      gcash_sales_total: shift.gcashSalesTotal.toNumber(),
      total_transaction_count: shift.totalTransactionCount,
      voided_count: shift.voidedCount,
      refunded_count: shift.refundedCount,
      total_discount_amount: shift.totalDiscountAmount.toNumber(),
      pwd_sc_transaction_count: shift.pwdScTransactionCount,
    }));
  },

  async getCashReconciliation(filters: ReportFilters): Promise<CashReconciliationReportRow[]> {
    const startedAt = dateRangeFilter(filters);
    const shifts = await prisma.shift.findMany({
      where: { status: { in: ['closed', 'flagged'] }, ...(filters.branchId && { branchId: filters.branchId }), ...(startedAt && { startedAt }) },
      include: { branch: { select: { name: true } }, cashier: { select: { firstName: true, lastName: true } }, denominations: true },
      orderBy: { startedAt: 'desc' },
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    return shifts.map((shift) => {
      const openingCountedTotal = shift.denominations
        .filter((d) => d.countType === 'opening')
        .reduce((sum, d) => sum + d.totalValue.toNumber(), 0);
      const closingCountedTotal = shift.denominations
        .filter((d) => d.countType === 'closing')
        .reduce((sum, d) => sum + d.totalValue.toNumber(), 0);
      return {
        shift_id: shift.id,
        branch_id: shift.branchId,
        branch_name: shift.branch.name,
        cashier_name: `${shift.cashier.firstName} ${shift.cashier.lastName}`,
        status: shift.status,
        opening_counted_total: openingCountedTotal,
        closing_counted_total: shift.denominations.some((d) => d.countType === 'closing') ? closingCountedTotal : null,
        expected_closing_cash: shift.expectedClosingCash ? shift.expectedClosingCash.toNumber() : null,
        cash_variance: shift.cashVariance ? shift.cashVariance.toNumber() : null,
        variance_approved: shift.varianceApproved,
        variance_explanation: shift.varianceExplanation,
      };
    });
  },

  async getVoidRefund(filters: ReportFilters): Promise<VoidRefundReportRow[]> {
    const range = dateRangeFilter(filters);
    const transactions = await prisma.transaction.findMany({
      where: { status: { in: ['voided', 'refunded'] }, ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
      include: {
        branch: { select: { name: true } },
        cashier: { select: { firstName: true, lastName: true } },
        voidedBy: { select: { firstName: true, lastName: true } },
        refundedBy: { select: { firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    return transactions.map(mapVoidRefundRow);
  },

  // Supervisor/Branch Void/Refund export. POS-PERF-P59 — one newest-first query,
  // matching that tab's table, which now pages through the same combined rows.
  // getVoidRefund above stays for Admin. filters.limit is the caller's bound.
  async getVoidRefundForExport(filters: ReportFilters): Promise<VoidRefundReportRow[]> {
    const range = dateRangeFilter(filters);
    const rows = await prisma.transaction.findMany({
      where: { status: { in: ['voided', 'refunded'] }, ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
      include: {
        branch: { select: { name: true } },
        cashier: { select: { firstName: true, lastName: true } },
        voidedBy: { select: { firstName: true, lastName: true } },
        refundedBy: { select: { firstName: true, lastName: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filters.limit,
    });
    return rows.map(mapVoidRefundRow);
  },

  async getDiscountCompliance(filters: ReportFilters): Promise<Array<DiscountComplianceReportRow & { proof_completion_label: string }>> {
    const range = dateRangeFilter(filters);
    // POS-PERF-P59 — read per sale, not a groupBy: the name and the proof
    // requirement are inside the saved JSON snapshot. Newest first, so the first
    // name seen for a type is the one its row shows.
    const [rows, branches] = await Promise.all([
      prisma.transaction.findMany({
        where: {
          discountType: { not: null },
          status: 'completed',
          ...(filters.branchId && { branchId: filters.branchId }),
          ...(range && { createdAt: range }),
          ...discountKeyWhere(filters.discountKey),
        },
        select: {
          branchId: true,
          discountType: true,
          calculationMode: true,
          manualDiscountTypeId: true,
          manualDiscountSnapshot: true,
          discountProofKey: true,
          discountAmount: true,
          vatExemptAmount: true,
          totalAmount: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.branch.findMany({ select: { id: true, name: true } }),
    ]);
    const branchNameById = new Map(branches.map((b) => [b.id, b.name]));
    // One row per branch, discount identity and calculation (POS-PERF-P55R2).
    // NULL (recorded before P55R2) and 'legacy_vat_v1' are the same VAT
    // calculation, so they are merged and historical rows read as before.
    const merged = new Map<string, DiscountComplianceReportRow & { calculation_mode: SaleCalculationMode; discount_other_names: string[] }>();
    for (const row of rows) {
      if (row.discountType === null) continue;
      const calculationMode = resolveCalculationMode(row.calculationMode);
      const discountKey = discountIdentityKey(row.discountType, row.manualDiscountTypeId);
      const key = `${row.branchId}|${discountKey}|${calculationMode}`;
      const evidence = readManualDiscountEvidence(row.manualDiscountSnapshot);
      const name = discountDisplayName(row.discountType, evidence.name) ?? '';
      const existing = merged.get(key) ?? {
        branch_id: row.branchId,
        branch_name: branchNameById.get(row.branchId) ?? 'Unknown Branch',
        discount_type: row.discountType,
        discount_key: discountKey,
        discount_type_id: row.discountType === MANUAL_DISCOUNT_TYPE ? row.manualDiscountTypeId : null,
        discount_name: name,
        discount_other_names: [],
        calculation_mode: calculationMode,
        transaction_count: 0,
        total_discount_amount: 0,
        total_vat_exempt_amount: 0,
        total_vat_exempt_sales: 0,
        proof_required_count: 0,
        proof_available_count: 0,
        proof_missing_count: 0,
        proof_unknown_count: 0,
      };
      if (name !== existing.discount_name && !existing.discount_other_names.includes(name)) existing.discount_other_names.push(name);
      existing.transaction_count += 1;
      existing.total_discount_amount = round2(existing.total_discount_amount + row.discountAmount.toNumber());
      const hasProof = row.discountProofKey !== null;
      const requirement = discountProofRequirement(row.discountType, evidence.require_proof);
      if (requirement === 'required') {
        existing.proof_required_count = (existing.proof_required_count ?? 0) + 1;
        if (hasProof) existing.proof_available_count = (existing.proof_available_count ?? 0) + 1;
        else existing.proof_missing_count = (existing.proof_missing_count ?? 0) + 1;
      } else if (requirement === 'unknown') {
        existing.proof_unknown_count = (existing.proof_unknown_count ?? 0) + 1;
      }
      if (calculationMode === MANUAL_TOTAL_CALCULATION) {
        // VAT was not calculated: no non-VATable or VAT-exempt figure exists.
        existing.total_vat_exempt_amount = null;
        existing.total_vat_exempt_sales = null;
      } else {
        existing.total_vat_exempt_amount = round2((existing.total_vat_exempt_amount ?? 0) + row.vatExemptAmount.toNumber());
        // POS-PERF-P50 — a PWD/Senior sale is VAT-exempt in full, but its
        // vatExemptAmount only holds the VAT-cap overflow (usually 0), so the
        // exempt-sales figure comes from the stored totals instead. Stored
        // amounts only — never recomputed from current settings.
        existing.total_vat_exempt_sales = isVatExemptDiscountType(row.discountType)
          ? round2((existing.total_vat_exempt_sales ?? 0) + row.totalAmount.toNumber())
          : 0;
      }
      merged.set(key, existing);
    }
    return [...merged.values()]
      .map((row) => {
        const completion = proofCompletionPercent(row.proof_required_count ?? 0, row.proof_available_count ?? 0);
        return {
          ...row,
          tax_calculation: row.calculation_mode === MANUAL_TOTAL_CALCULATION ? TAX_NOT_CALCULATED_LABEL : null,
          proof_completion_percent: completion,
          proof_completion_label: completion === null ? 'N/A' : `${completion}%`,
        };
      })
      .sort((x, y) => x.branch_name.localeCompare(y.branch_name) || (x.discount_name ?? '').localeCompare(y.discount_name ?? ''));
  },

  async getPaymentMethodMix(filters: ReportFilters): Promise<PaymentMethodMixReportRow[]> {
    const range = dateRangeFilter(filters);
    const rows = await prisma.transaction.groupBy({
      by: ['paymentMethod'],
      where: { status: 'completed', ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
      _count: { _all: true },
      _sum: { totalAmount: true },
    });
    return rows.map((row) => ({
      payment_method: row.paymentMethod,
      transaction_count: row._count._all,
      total_amount: row._sum.totalAmount?.toNumber() ?? 0,
    }));
  },

  // Final reporting cutover (CR-007 §20): sourced from InventoryStockMovement/
  // InventoryItem only — never InventoryMovement or Ingredient. Field names
  // (ingredient_id, ingredient_name, ...) are kept for API/CSV/PDF compatibility
  // even though the source is now InventoryItem, not Ingredient.
  async getInventoryMovement(filters: ReportFilters): Promise<InventoryMovementReportRow[]> {
    const movements = await prisma.inventoryStockMovement.findMany({
      where: inventoryMovementWhere(filters),
      include: { branch: { select: { name: true } }, inventoryItem: { select: { name: true } }, unit: { select: { code: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    const recorderIds = [...new Set(movements.map((m) => m.performedByUserId).filter((id): id is string => id != null))];
    const responsibleIds = [...new Set(movements.map((m) => m.responsibleUserId).filter((id): id is string => id != null))];
    const approvals = movements.length ? await prisma.inventoryApprovalRequest.findMany({
      where: { appliedMovementId: { in: movements.map((m) => m.id) }, target: 'UNIVERSAL_ITEM' },
      select: { appliedMovementId: true, reviewedByUserId: true, reviewedByName: true, reviewedByRole: true },
    }) : [];
    const approvalByMovement = new Map(approvals.map((approval) => [approval.appliedMovementId, approval]));
    const reviewerIds = approvals.flatMap((approval) => approval.reviewedByUserId ? [approval.reviewedByUserId] : []);
    const userIdsToLoad = [...new Set([...recorderIds, ...responsibleIds, ...reviewerIds])];
    const users = userIdsToLoad.length
      ? await prisma.person.findMany({ where: { id: { in: userIdsToLoad } }, select: { id: true, firstName: true, lastName: true, role: true } })
      : [];
    const userNameById = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));

    const userRoleById = new Map(users.map((u) => [u.id, u.role]));

    // TRANSFER_OUT/TRANSFER_IN share one business event and one proof
    // upload (against transferOut.id) — a row with no proof_key of its own
    // still reports Yes when its sibling leg (same reference_id) has one,
    // mirroring universalInventoryRepository.findSiblingProofKeysByReferenceIds.
    // Never inferred from movement_type alone — only an actual sibling
    // proof_key match counts.
    const transferReferenceIdsNeedingFallback = [
      ...new Set(
        movements.filter((m) => !m.proofKey && m.referenceType === 'transfer' && m.referenceId).map((m) => m.referenceId as string),
      ),
    ];
    const siblingProofRows = transferReferenceIdsNeedingFallback.length
      ? await prisma.inventoryStockMovement.findMany({
          where: { referenceId: { in: transferReferenceIdsNeedingFallback }, proofKey: { not: null } },
          select: { referenceId: true },
        })
      : [];
    const referenceIdsWithProof = new Set(siblingProofRows.map((r) => r.referenceId));

    return movements.map((m) => {
      const approval = approvalByMovement.get(m.id);
      const reviewerId = approval?.reviewedByUserId;
      return {
        movement_id: m.id,
        branch_id: m.branchId,
        branch_name: m.branch.name,
        ingredient_id: m.inventoryItemId,
        ingredient_name: m.inventoryItem.name,
        // The movement's own recorded unit (e.g. a delivery logged in boxes),
        // not the ingredient's base unit — those can differ, and the
        // Inventory Movement screen (reports-view.tsx) reads unit_id off the
        // movement itself, so the CSV must match it row-for-row.
        unit: m.unit ? m.unit.code : '—',
        movement_type: m.movementType,
        quantity_change: m.quantityChange.toNumber(),
        quantity_before: m.quantityBefore.toNumber(),
        quantity_after: m.quantityAfter.toNumber(),
        reference_type: m.referenceType,
        reference_id: m.referenceId,
        notes: m.notes,
        recorded_by_name: m.performedByName ?? (m.performedByUserId ? userNameById.get(m.performedByUserId) : null) ?? null,
        recorded_by_role: m.performedByRole ?? (m.performedByUserId ? userRoleById.get(m.performedByUserId) : null) ?? null,
        approved_by_name: approval?.reviewedByName ?? (reviewerId ? userNameById.get(reviewerId) : null) ?? null,
        approved_by_role: approval?.reviewedByRole ?? (reviewerId ? userRoleById.get(reviewerId) : null) ?? null,
        responsible_user_name: (m.pinVerifiedAt ? m.responsibleStaffName : null)
          ?? (m.responsibleUserId ? userNameById.get(m.responsibleUserId) : null)
          ?? null,
        unit_cost: m.unitCost ? m.unitCost.toNumber() : null,
        total_cost: m.totalCost ? m.totalCost.toNumber() : null,
        proof_available: m.proofKey || (m.referenceId && referenceIdsWithProof.has(m.referenceId)) ? 'Yes' : 'No',
        created_at: m.createdAt.toISOString(),
      };
    });
  },

  // POS-PERF-P59 — the Supervisor/Branch Reports figures, as database aggregates
  // over every matching record, however many rows a table is showing. Same
  // filters as those tables and their exports. Product names are bounded: they
  // only fill a filter menu.
  async getReportPeriodSummary(filters: ReportFilters): Promise<ReportPeriodSummary> {
    const range = dateRangeFilter(filters);
    const branchWhere = filters.branchId ? { branchId: filters.branchId } : {};
    const createdWhere = { ...branchWhere, ...(range && { createdAt: range }) };
    const attendanceWhere = { deletedAt: null, ...branchWhere, ...(range && { clockInServerTime: range }) };

    const [sales, movements, attendance, openCount, products] = await Promise.all([
      prisma.transaction.groupBy({
        by: ['status'],
        where: createdWhere,
        _count: { _all: true },
        _sum: { totalAmount: true, discountAmount: true },
      }),
      prisma.inventoryStockMovement.groupBy({
        by: ['movementType', 'referenceType'],
        where: createdWhere,
        _count: { _all: true },
      }),
      prisma.attendanceRecord.aggregate({
        where: attendanceWhere,
        _count: { _all: true },
        _sum: { actualWorkMinutes: true, overtimeMinutes: true },
      }),
      prisma.attendanceRecord.count({
        where: { ...attendanceWhere, clockOutServerTime: null, administrativelyTerminatedAt: null },
      }),
      prisma.transactionItem.findMany({
        where: { transaction: createdWhere },
        distinct: ['productNameSnapshot'],
        select: { productNameSnapshot: true },
        orderBy: { productNameSnapshot: 'asc' },
        take: 500,
      }),
    ]);

    const sale = (status: string) => sales.find((row) => row.status === status);
    const extraSupplyMovements = movements.filter((row) => row.referenceType === EXTRA_SUPPLY_MOVEMENT_REFERENCE).reduce((sum, row) => sum + row._count._all, 0);
    const movementCount = (...types: string[]) => movements.filter((row) => types.includes(row.movementType)).reduce((sum, row) => sum + row._count._all, 0);
    return {
      sales: {
        completed_count: sale('completed')?._count._all ?? 0,
        completed_total_amount: sale('completed')?._sum.totalAmount?.toNumber() ?? 0,
        completed_discount_amount: sale('completed')?._sum.discountAmount?.toNumber() ?? 0,
        voided_count: sale('voided')?._count._all ?? 0,
        voided_total_amount: sale('voided')?._sum.totalAmount?.toNumber() ?? 0,
        refunded_count: sale('refunded')?._count._all ?? 0,
        refunded_total_amount: sale('refunded')?._sum.totalAmount?.toNumber() ?? 0,
      },
      movements: {
        total_count: movements.reduce((sum, row) => sum + row._count._all, 0),
        receiving_count: movementCount('RECEIVING'),
        waste_count: movementCount('WASTE'),
        adjustment_count: movementCount('ADJUSTMENT_IN', 'ADJUSTMENT_OUT') - extraSupplyMovements,
        extra_supply_count: extraSupplyMovements,
        sale_count: movementCount('SALE'),
      },
      attendance: {
        record_count: attendance._count._all,
        open_count: openCount,
        work_minutes: attendance._sum.actualWorkMinutes ?? 0,
        overtime_minutes: attendance._sum.overtimeMinutes ?? 0,
      },
      sold_product_names: products.map((row) => row.productNameSnapshot),
    };
  },

  // Value-based summary cards for the Inventory Activity/Audit hub (Business
  // Accountability V2 §B1). current_inventory_value is a point-in-time
  // snapshot (branch-filtered only, not date-filtered -- stock on hand
  // today isn't meaningful "as of" a past date). The rest sum
  // InventoryStockMovement.totalCost by type over the same branch/date
  // filters as getInventoryMovement. "Out" flavored buckets are reported as
  // positive magnitudes (Math.abs), matching the existing per-row display
  // convention in reports-view.tsx/page.tsx.
  async getInventoryValueSummary(filters: ReportFilters): Promise<InventoryValueSummary> {
    const range = dateRangeFilter(filters);
    const branchWhere = filters.branchId ? { branchId: filters.branchId } : {};

    const [movementSums, extraSupplySum, stockRows] = await Promise.all([
      prisma.inventoryStockMovement.groupBy({
        by: ['movementType'],
        where: { ...branchWhere, ...(range && { createdAt: range }) },
        _sum: { totalCost: true },
      }),
      // POS-PERF-P61 — stored as ADJUSTMENT_OUT for old-API compatibility, reported apart from manual adjustments.
      prisma.inventoryStockMovement.aggregate({
        where: { ...branchWhere, ...(range && { createdAt: range }), referenceType: EXTRA_SUPPLY_MOVEMENT_REFERENCE },
        _sum: { totalCost: true },
      }),
      prisma.inventoryStock.findMany({
        where: branchWhere,
        select: { quantityOnHand: true, unitCost: true, inventoryItem: { select: { unitCost: true } } },
      }),
    ]);

    const sumFor = (type: string) => movementSums.find((m) => m.movementType === type)?._sum.totalCost?.toNumber() ?? 0;

    const currentInventoryValue = stockRows.reduce((sum, s) => {
      const cost = s.unitCost?.toNumber() ?? s.inventoryItem.unitCost?.toNumber() ?? 0;
      return sum + s.quantityOnHand.toNumber() * cost;
    }, 0);

    return {
      current_inventory_value: round2(currentInventoryValue),
      stock_received_value: round2(sumFor('RECEIVING')),
      waste_cost: round2(Math.abs(sumFor('WASTE'))),
      adjustment_in_value: round2(sumFor('ADJUSTMENT_IN')),
      adjustment_out_value: round2(Math.abs(sumFor('ADJUSTMENT_OUT')) - Math.abs(extraSupplySum?._sum.totalCost?.toNumber() ?? 0)),
      extra_supply_value: round2(Math.abs(extraSupplySum?._sum.totalCost?.toNumber() ?? 0)),
      transfer_in_value: round2(sumFor('TRANSFER_IN')),
      transfer_out_value: round2(Math.abs(sumFor('TRANSFER_OUT'))),
    };
  },

  // Aggregated sale-driven consumption (movement_type SALE only), grouped by
  // ingredient + branch over the filtered range. Distinct from
  // getInventoryMovement above (the raw per-movement ledger, every movement
  // type) — this rolls SALE deductions up into one row per ingredient/branch.
  //
  // Cost comes from each movement's own unit_cost/total_cost snapshot
  // (captured at deduction time by deductInventoryForSale) — never from
  // InventoryItem/InventoryStock's *current* cost, which would let a later
  // receiving silently reprice an already-reported historical consumption
  // total. Legacy movements predating cost capture have unit_cost/total_cost
  // = null; a bucket that mixes known- and unknown-cost movements reports
  // has_unknown_cost = true and consumption_value/unit_cost reflect only the
  // known portion, never a fabricated zero standing in for the unknown one.
  async getInventoryConsumptionSummary(filters: ReportFilters): Promise<InventoryConsumptionSummaryReportRow[]> {
    const range = dateRangeFilter(filters);
    const movements = await prisma.inventoryStockMovement.findMany({
      where: { movementType: 'SALE', ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
      select: {
        branchId: true,
        inventoryItemId: true,
        quantityChange: true,
        unitCost: true,
        totalCost: true,
        branch: { select: { name: true } },
        inventoryItem: { select: { name: true, baseUnit: { select: { code: true } } } },
      },
    });

    interface Bucket {
      branchName: string;
      ingredientName: string;
      unit: string;
      quantityConsumed: number;
      knownCostTotal: number;
      hasUnknownCost: boolean;
      movementCount: number;
    }
    const buckets = new Map<string, Bucket>();
    for (const m of movements) {
      const key = `${m.branchId}:${m.inventoryItemId}`;
      const consumed = Math.abs(m.quantityChange.toNumber());
      const movementCost = m.totalCost ? Math.abs(m.totalCost.toNumber()) : null;
      const existing = buckets.get(key);
      if (existing) {
        existing.quantityConsumed += consumed;
        existing.movementCount += 1;
        if (movementCost !== null) existing.knownCostTotal += movementCost;
        else existing.hasUnknownCost = true;
      } else {
        buckets.set(key, {
          branchName: m.branch.name,
          ingredientName: m.inventoryItem.name,
          unit: m.inventoryItem.baseUnit.code,
          quantityConsumed: consumed,
          knownCostTotal: movementCost ?? 0,
          hasUnknownCost: movementCost === null,
          movementCount: 1,
        });
      }
    }

    return Array.from(buckets.entries())
      .map(([key, b]) => {
        const [branchId, ingredientId] = key.split(':') as [string, string];
        // knownCostTotal covers only the movements with a captured cost — an
        // unknown-cost movement contributes its quantity (counted above) but
        // never a cost, known or assumed. consumption_value surfaces that
        // known-only partial total (flagged via has_unknown_cost) rather than
        // hiding it; unit_cost, though, is only ever a *true* per-unit rate —
        // never a known-cost-over-mixed-quantity blend, which would quietly
        // understate the real rate and imply false precision.
        const hasAnyKnownCost = b.knownCostTotal > 0 || !b.hasUnknownCost;
        const consumptionValue = hasAnyKnownCost ? round2(b.knownCostTotal) : null;
        return {
          ingredient_id: ingredientId,
          ingredient_name: b.ingredientName,
          branch_id: branchId,
          branch_name: b.branchName,
          unit: b.unit,
          quantity_consumed: round2(b.quantityConsumed),
          unit_cost: !b.hasUnknownCost && b.quantityConsumed > 0 ? round4(b.knownCostTotal / b.quantityConsumed) : null,
          consumption_value: consumptionValue,
          has_unknown_cost: b.hasUnknownCost,
          movement_count: b.movementCount,
        };
      })
      .sort((a, b) => (b.consumption_value ?? 0) - (a.consumption_value ?? 0));
  },

  // Per-ingredient live stock snapshot — deliberately ignores filters.dateFrom/
  // dateTo (unlike every other realtime report here): "opening stock today",
  // "consumed today/this month" and "remaining" are always anchored to *now*,
  // not an arbitrary selected range. opening_stock is derived, not stored —
  // current InventoryStock.quantityOnHand minus every movement (any type)
  // recorded today, which algebraically reconstructs the balance as it stood
  // at today's Manila midnight. consumed_today/consumed_this_month count only
  // SALE movements, matching the Branch Inventory list's "Consumed Today"
  // column (getConsumedTodayByBranch) for consistency across the app.
  //
  // TASK 157/165 — splits the snapshot into two independently-dimensioned
  // tables instead of one mixed-unit list (TASK 144/149's getInventorySummary/
  // getInventorySummaryWeightKg pair, now merged into this one call):
  //   - ingredientWeightKg: every non-COUNT-dimension item, always shown, in
  //     its native base unit. When a kg conversion resolves (identity for
  //     kg, /1000 for g, item-specific-then-global conversion for everything
  //     else via resolveKgFactor) the row also carries kg columns and
  //     status: 'converted'. When no factor resolves, the row still appears
  //     (native columns only, kg columns null, status: 'conversion_needed')
  //     — never hidden, never shown with an invented kg value — and counts
  //     toward excludedIngredientCount, which means "excluded from the KG
  //     totals", not "excluded from the table".
  //   - packagingPc: every COUNT-dimension item, in its native quantity —
  //     COUNT items never query a conversion, never contribute to the KG
  //     table, and never count toward excludedIngredientCount.
  // Totals are the sum of each table's own (already-rounded) visible rows,
  // so UI/CSV/PDF totals can never drift from what's actually rendered.
  async getInventorySummarySplit(filters: ReportFilters): Promise<{
    ingredientWeightKg: IngredientWeightKgRow[];
    packagingPc: PackagingPcRow[];
    ingredientWeightTotalsKg: IngredientWeightTotalsKg;
    packagingTotalsPc: PackagingTotalsPc;
    excludedIngredientCount: number;
  }> {
    const snapshot = await fetchInventorySnapshot(filters);
    const [kgUnit, gUnit] = await Promise.all([
      universalInventoryRepository.findUnitByCode('kg'),
      universalInventoryRepository.findUnitByCode('g'),
    ]);

    const ingredientWeightKg: IngredientWeightKgRow[] = [];
    const packagingPc: PackagingPcRow[] = [];
    let excludedIngredientCount = 0;

    const weightSums = { opening: 0, today: 0, month: 0, remaining: 0 };
    const pcSums = { opening: 0, today: 0, month: 0, remaining: 0 };

    // Same-item stock rows (multiple branches) share one conversion factor —
    // resolve it once per inventoryItemId, not once per row.
    const factorCache = new Map<string, Prisma.Decimal | null>();

    for (const s of snapshot) {
      if (s.unitDimension === 'COUNT') {
        packagingPc.push({
          ingredient_id: s.inventoryItemId,
          ingredient_name: s.itemName,
          branch_id: s.branchId,
          branch_name: s.branchName,
          opening_stock_pc: s.opening,
          consumed_today_pc: s.consumedToday,
          consumed_this_month_pc: s.consumedMonth,
          remaining_pc: s.remaining,
        });
        pcSums.opening += s.opening;
        pcSums.today += s.consumedToday;
        pcSums.month += s.consumedMonth;
        pcSums.remaining += s.remaining;
        continue;
      }

      let factor = factorCache.get(s.inventoryItemId);
      if (factor === undefined) {
        factor = await resolveKgFactor(s.unitId, s.inventoryItemId, kgUnit?.id, gUnit?.id);
        factorCache.set(s.inventoryItemId, factor);
      }

      if (factor === null) {
        excludedIngredientCount += 1;
        ingredientWeightKg.push({
          ingredient_id: s.inventoryItemId,
          ingredient_name: s.itemName,
          branch_id: s.branchId,
          branch_name: s.branchName,
          unit_code: s.unitCode,
          opening_stock: s.opening,
          consumed_today: s.consumedToday,
          consumed_this_month: s.consumedMonth,
          remaining: s.remaining,
          opening_stock_kg: null,
          consumed_today_kg: null,
          consumed_this_month_kg: null,
          remaining_kg: null,
          status: 'conversion_needed',
        });
        continue;
      }

      const openingKg = round3(new Prisma.Decimal(s.opening).mul(factor).toNumber());
      const consumedTodayKg = round3(new Prisma.Decimal(s.consumedToday).mul(factor).toNumber());
      const consumedMonthKg = round3(new Prisma.Decimal(s.consumedMonth).mul(factor).toNumber());
      const remainingKg = round3(new Prisma.Decimal(s.remaining).mul(factor).toNumber());

      ingredientWeightKg.push({
        ingredient_id: s.inventoryItemId,
        ingredient_name: s.itemName,
        branch_id: s.branchId,
        branch_name: s.branchName,
        unit_code: s.unitCode,
        opening_stock: s.opening,
        consumed_today: s.consumedToday,
        consumed_this_month: s.consumedMonth,
        remaining: s.remaining,
        opening_stock_kg: openingKg,
        consumed_today_kg: consumedTodayKg,
        consumed_this_month_kg: consumedMonthKg,
        remaining_kg: remainingKg,
        status: 'converted',
      });
      weightSums.opening += openingKg;
      weightSums.today += consumedTodayKg;
      weightSums.month += consumedMonthKg;
      weightSums.remaining += remainingKg;
    }

    return {
      ingredientWeightKg,
      packagingPc,
      ingredientWeightTotalsKg: {
        opening_stock_kg: round3(weightSums.opening),
        consumed_today_kg: round3(weightSums.today),
        consumed_this_month_kg: round3(weightSums.month),
        remaining_kg: round3(weightSums.remaining),
      },
      packagingTotalsPc: {
        opening_stock_pc: round2(pcSums.opening),
        consumed_today_pc: round2(pcSums.today),
        consumed_this_month_pc: round2(pcSums.month),
        remaining_pc: round2(pcSums.remaining),
      },
      excludedIngredientCount,
    };
  },

  async getAttendanceSummary(filters: ReportFilters): Promise<AttendanceSummaryReportRow[]> {
    const range = dateRangeFilter(filters);
    const records = await prisma.attendanceRecord.findMany({
      where: { deletedAt: null, ...(filters.branchId && { branchId: filters.branchId }), ...(range && { clockInServerTime: range }) },
      include: { employee: { select: { firstName: true, lastName: true } }, branch: { select: { name: true } } },
      orderBy: [{ clockInServerTime: 'desc' }, { id: 'desc' }],
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    return records.map((r) => ({
      employee_id: r.employeeId,
      employee_name: `${r.employee.firstName} ${r.employee.lastName}`,
      branch_id: r.branchId,
      branch_name: r.branch.name,
      clock_in: r.clockInServerTime.toISOString(),
      clock_out: r.clockOutServerTime ? r.clockOutServerTime.toISOString() : null,
      actual_work_minutes: r.actualWorkMinutes,
      overtime_minutes: r.overtimeMinutes,
      break_minutes: r.breakMinutes,
      status: r.status,
    }));
  },

  async getFraudAlertSummary(filters: ReportFilters): Promise<FraudAlertSummaryReportRow[]> {
    const range = dateRangeFilter(filters);
    const alerts = await prisma.fraudAlert.findMany({
      where: { ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
      include: { branch: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    return alerts.map((a) => ({
      alert_id: a.id,
      alert_type: a.alertType,
      severity: a.severity,
      employee_id: a.employeeId,
      branch_id: a.branchId,
      branch_name: a.branch?.name ?? null,
      status: a.status,
      created_at: a.createdAt.toISOString(),
      updated_at: a.updatedAt.toISOString(),
    }));
  },

  async getProductPerformance(filters: ReportFilters): Promise<ProductPerformanceReportRow[]> {
    const range = dateRangeFilter(filters);
    const completedTransactionIds = await prisma.transaction
      .findMany({
        where: { status: 'completed', ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
        select: { id: true },
      })
      .then((rows) => rows.map((r) => r.id));
    if (completedTransactionIds.length === 0) return [];

    const grouped = await prisma.transactionItem.groupBy({
      by: ['productVariantId'],
      where: { transactionId: { in: completedTransactionIds } },
      _sum: { quantity: true, lineTotal: true },
      _count: { id: true },
    });
    const variants = await prisma.productVariant.findMany({
      where: { id: { in: grouped.map((g) => g.productVariantId) } },
      include: { product: { select: { name: true } } },
    });
    const variantById = new Map(variants.map((v) => [v.id, v]));
    // Product permanent delete — a deleted product's sales stay in the report
    // under the name and size they were sold with (the line snapshots), never
    // "Unknown Product". Live products keep showing their current name.
    const missingIds = grouped.map((g) => g.productVariantId).filter((id) => !variantById.has(id));
    const snapshotNames = new Map<string, { product: string; variant: string }>();
    if (missingIds.length > 0) {
      const latest = await prisma.transactionItem.findMany({
        where: { productVariantId: { in: missingIds }, transactionId: { in: completedTransactionIds } },
        orderBy: { transaction: { createdAt: 'desc' } },
        distinct: ['productVariantId'],
        select: { productVariantId: true, productNameSnapshot: true, variantNameSnapshot: true },
      });
      for (const row of latest) snapshotNames.set(row.productVariantId, { product: row.productNameSnapshot, variant: row.variantNameSnapshot });
    }

    return grouped
      .map((g) => {
        const variant = variantById.get(g.productVariantId);
        const snapshot = snapshotNames.get(g.productVariantId);
        return {
          product_variant_id: g.productVariantId,
          product_name: variant?.product.name ?? snapshot?.product ?? 'Unknown Product',
          variant_name: variant?.name ?? snapshot?.variant ?? 'Unknown Variant',
          units_sold: g._sum.quantity ?? 0,
          gross_revenue: g._sum.lineTotal?.toNumber() ?? 0,
          transaction_count: g._count.id,
        };
      })
      .sort((a, b) => b.gross_revenue - a.gross_revenue);
  },

  async getFlavorPerformance(filters: ReportFilters): Promise<FlavorPerformanceReportRow[]> {
    const range = dateRangeFilter(filters);
    const completedTransactionIds = await prisma.transaction
      .findMany({
        where: { status: 'completed', ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
        select: { id: true },
      })
      .then((rows) => rows.map((r) => r.id));
    if (completedTransactionIds.length === 0) return [];

    const grouped = await prisma.transactionItem.groupBy({
      by: ['flavorId'],
      where: { transactionId: { in: completedTransactionIds }, flavorId: { not: null } },
      _sum: { quantity: true, lineTotal: true },
    });
    const flavorIds = grouped.map((g) => g.flavorId).filter((id): id is string => id !== null);
    const flavors = await prisma.flavor.findMany({ where: { id: { in: flavorIds } }, select: { id: true, name: true } });
    const flavorNameById = new Map(flavors.map((f) => [f.id, f.name]));

    return grouped
      .filter((g): g is typeof g & { flavorId: string } => g.flavorId !== null)
      .map((g) => ({
        flavor_id: g.flavorId,
        flavor_name: flavorNameById.get(g.flavorId) ?? 'Unknown Flavor',
        units_sold: g._sum.quantity ?? 0,
        gross_revenue: g._sum.lineTotal?.toNumber() ?? 0,
      }))
      .sort((a, b) => b.gross_revenue - a.gross_revenue);
  },

  async getEmployeePerformance(filters: ReportFilters): Promise<EmployeePerformanceReportRow[]> {
    const range = dateRangeFilter(filters);
    const salesGrouped = await prisma.transaction.groupBy({
      by: ['cashierId', 'branchId'],
      where: { status: 'completed', ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) },
      // _sum.subtotal (pre-discount) — matches lib/financial-metrics.ts's
      // canonical grossSales definition, see getDailySales.
      _sum: { subtotal: true },
      _count: { _all: true },
    });
    if (salesGrouped.length === 0) return [];

    const employeeIds = [...new Set(salesGrouped.map((g) => g.cashierId))];
    const [employees, attendanceRecords, branches] = await Promise.all([
      prisma.person.findMany({ where: { id: { in: employeeIds } }, select: { id: true, firstName: true, lastName: true } }),
      prisma.attendanceRecord.findMany({
        where: { employeeId: { in: employeeIds }, deletedAt: null, ...(range && { clockInServerTime: range }) },
        select: { employeeId: true, actualWorkMinutes: true },
      }),
      prisma.branch.findMany({ select: { id: true, name: true } }),
    ]);
    const employeeById = new Map(employees.map((e) => [e.id, e]));
    const branchNameById = new Map(branches.map((b) => [b.id, b.name]));
    const minutesByEmployee = new Map<string, number>();
    for (const record of attendanceRecords) {
      minutesByEmployee.set(record.employeeId, (minutesByEmployee.get(record.employeeId) ?? 0) + (record.actualWorkMinutes ?? 0));
    }

    return salesGrouped
      .map((g) => {
        const employee = employeeById.get(g.cashierId);
        return {
          employee_id: g.cashierId,
          employee_name: employee ? `${employee.firstName} ${employee.lastName}` : 'Unknown Employee',
          branch_id: g.branchId,
          branch_name: branchNameById.get(g.branchId) ?? 'Unknown Branch',
          transaction_count: g._count._all,
          gross_sales: g._sum.subtotal?.toNumber() ?? 0,
          hours_worked: Math.round(((minutesByEmployee.get(g.cashierId) ?? 0) / 60) * 100) / 100,
        };
      })
      .sort((a, b) => b.gross_sales - a.gross_sales);
  },

  // Final reporting cutover (CR-007 §20): sourced from InventoryStock/InventoryItem
  // only — never Ingredient or InventoryMovement. Row shape (ingredient_id,
  // ingredient_name, ..., status: 'ok'|'low'|'critical') is unchanged for the
  // branch-analytics tab and CSV/PDF export; classifyStockStatus's 'healthy' is
  // mapped back to the existing 'ok' literal to preserve that contract.
  async getInventoryValuation(filters: ReportFilters): Promise<InventoryValuationReportRow[]> {
    const stocks = await prisma.inventoryStock.findMany({
      where: { inventoryItem: { deletedAt: null }, ...(filters.branchId && { branchId: filters.branchId }) },
      select: {
        branchId: true,
        inventoryItemId: true,
        quantityOnHand: true,
        quantityReserved: true,
        lowStockThreshold: true,
        criticalThreshold: true,
        unitCost: true,
        inventoryItem: { select: { name: true, unitCost: true, trackInventory: true, baseUnit: { select: { code: true } } } },
      },
    });

    return stocks
      .map((stock) => {
        const currentStock = stock.quantityOnHand.toNumber();
        const lowThreshold = stock.lowStockThreshold?.toNumber() ?? null;
        const criticalThreshold = stock.criticalThreshold?.toNumber() ?? null;
        const unitCost = stock.unitCost?.toNumber() ?? stock.inventoryItem.unitCost?.toNumber() ?? null;
        // POS-PERF-P56 — same rule as the inventory page: judged on available stock, and an untracked item is never flagged.
        const status = stock.inventoryItem.trackInventory ? classifyStockStatus(availableStock(currentStock, stock.quantityReserved.toNumber()), lowThreshold, criticalThreshold) : 'healthy';
        return {
          ingredient_id: stock.inventoryItemId,
          ingredient_name: stock.inventoryItem.name,
          branch_id: stock.branchId,
          unit: stock.inventoryItem.baseUnit.code,
          current_stock: currentStock,
          unit_cost: unitCost,
          total_value: unitCost !== null ? Math.round(currentStock * unitCost * 100) / 100 : 0,
          status: (status === 'healthy' ? 'ok' : status) as 'ok' | 'low' | 'critical',
        };
      })
      .sort((a, b) => b.total_value - a.total_value);
  },

  // Admin Inventory Valuation rollup: sourced from InventoryStock/InventoryItem/Branch only
  // — never Ingredient or InventoryMovement. Distinct from getInventoryValuation above
  // (also InventoryStock-sourced post-cutover) by response shape and scope: this rollup
  // is always org-wide with no branchId filter/pagination (mirrors the existing "admin
  // rollup, no branch_id" semantics) and returns the AdminInventoryValuation* shape,
  // while getInventoryValuation supports branchId/pagination and the ok/low/critical
  // per-item row shape for the branch-analytics tab and CSV/PDF export.
  async getInventoryValuationRollup(): Promise<AdminInventoryValuationRollupResponse> {
    const [branches, stockRows, activeItemCount, movementMaxByBranch] = await Promise.all([
      // Phase 4 dashboard KPI reconciliation: active branches only, matching
      // branchesRepository.findAllStatsGrouped's sibling "Low Stock Items"
      // card — an inactive/closed branch's stale stock rows must not
      // inflate the Admin dashboard's alert count.
      prisma.branch.findMany({ where: { status: 'active' }, select: { id: true, name: true } }),
      prisma.inventoryStock.findMany({
        where: { inventoryItem: { deletedAt: null } },
        select: {
          branchId: true,
          quantityOnHand: true,
          quantityReserved: true,
          lowStockThreshold: true,
          criticalThreshold: true,
          unitCost: true,
          inventoryItem: { select: { unitCost: true, trackInventory: true } },
        },
      }),
      prisma.inventoryItem.count({ where: { deletedAt: null, trackInventory: true } }),
      prisma.inventoryStockMovement.groupBy({ by: ['branchId'], _max: { createdAt: true } }),
    ]);

    const lastMovementByBranch = new Map(movementMaxByBranch.map((m) => [m.branchId, m._max.createdAt]));

    interface BranchAccumulator {
      itemCount: number;
      totalValue: number;
      lowStockCount: number;
      criticalStockCount: number;
      outOfStockCount: number;
    }
    const accByBranch = new Map<string, BranchAccumulator>();

    for (const row of stockRows) {
      const acc = accByBranch.get(row.branchId) ?? { itemCount: 0, totalValue: 0, lowStockCount: 0, criticalStockCount: 0, outOfStockCount: 0 };
      const quantity = row.quantityOnHand.toNumber();
      const lowThreshold = row.lowStockThreshold?.toNumber() ?? null;
      const criticalThreshold = row.criticalThreshold?.toNumber() ?? null;
      const effectiveUnitCost = row.unitCost?.toNumber() ?? row.inventoryItem.unitCost?.toNumber() ?? null;
      const available = availableStock(quantity, row.quantityReserved.toNumber());
      const status = classifyStockStatus(available, lowThreshold, criticalThreshold);

      acc.itemCount += 1;
      acc.totalValue += effectiveUnitCost !== null ? quantity * effectiveUnitCost : 0;
      // Mutually exclusive buckets (Phase 4: avoid double-counting a single
      // item as both critical AND out-of-stock) — out-of-stock takes
      // priority over critical/low, mirroring notification.queue.ts's
      // existing severity ternary for the same InventoryStock data.
      //
      // POS-PERF-P56 — replaces the Cross-Dashboard Correctness rule that
      // treated zero stock without thresholds as an unconfigured placeholder:
      // the POS refuses to sell those items, so this count now agrees with it.
      // Untracked items still add to value and item count, never to an alert.
      if (row.inventoryItem.trackInventory) {
        if (available <= 0) {
          acc.outOfStockCount += 1;
        } else if (status === 'critical') {
          acc.criticalStockCount += 1;
        } else if (status === 'low') {
          acc.lowStockCount += 1;
        }
      }

      accByBranch.set(row.branchId, acc);
    }

    const branchRows = branches
      .map((branch) => {
        const acc = accByBranch.get(branch.id) ?? { itemCount: 0, totalValue: 0, lowStockCount: 0, criticalStockCount: 0, outOfStockCount: 0 };
        return {
          branch_id: branch.id,
          branch_name: branch.name,
          inventory_item_count: acc.itemCount,
          total_inventory_value: round2(acc.totalValue),
          low_stock_count: acc.lowStockCount,
          critical_stock_count: acc.criticalStockCount,
          out_of_stock_count: acc.outOfStockCount,
          last_movement_at: lastMovementByBranch.get(branch.id)?.toISOString() ?? null,
        };
      })
      .sort((a, b) => b.total_inventory_value - a.total_inventory_value);

    const summary = branchRows.reduce(
      (acc, row) => ({
        total_inventory_value: round2(acc.total_inventory_value + row.total_inventory_value),
        total_active_inventory_items: activeItemCount,
        total_inventory_stock_rows: acc.total_inventory_stock_rows + row.inventory_item_count,
        total_low_stock_rows: acc.total_low_stock_rows + row.low_stock_count,
        total_critical_stock_rows: acc.total_critical_stock_rows + row.critical_stock_count,
        total_out_of_stock_rows: acc.total_out_of_stock_rows + row.out_of_stock_count,
      }),
      {
        total_inventory_value: 0,
        total_active_inventory_items: activeItemCount,
        total_inventory_stock_rows: 0,
        total_low_stock_rows: 0,
        total_critical_stock_rows: 0,
        total_out_of_stock_rows: 0,
      },
    );

    return { generated_at: new Date().toISOString(), branches: branchRows, summary };
  },

  // Final reporting cutover (CR-007 §20): low-stock counts are sourced from
  // InventoryStock only — never Ingredient or InventoryMovement. The
  // low_stock_ingredient_count field name is unchanged for API compatibility.
  async getBranchComparison(filters: ReportFilters): Promise<BranchComparisonReportRow[]> {
    const range = dateRangeFilter(filters);
    const [salesGrouped, activeShifts, stocks, branches] = await Promise.all([
      // _sum.subtotal (pre-discount), not totalAmount (post-discount) — matches
      // lib/financial-metrics.ts's canonical grossSales definition, see getDailySales.
      prisma.transaction.groupBy({ by: ['branchId'], where: { status: 'completed', ...(range && { createdAt: range }) }, _sum: { subtotal: true }, _count: { _all: true } }),
      prisma.shift.findMany({ where: { status: 'active' }, select: { branchId: true } }),
      prisma.inventoryStock.findMany({ where: { inventoryItem: { deletedAt: null } }, select: { branchId: true, quantityOnHand: true, quantityReserved: true, lowStockThreshold: true } }),
      prisma.branch.findMany({ select: { id: true, name: true } }),
    ]);

    const activeShiftCountByBranch = new Map<string, number>();
    for (const shift of activeShifts) activeShiftCountByBranch.set(shift.branchId, (activeShiftCountByBranch.get(shift.branchId) ?? 0) + 1);

    const lowStockCountByBranch = new Map<string, number>();
    for (const stock of stocks) {
      const lowThreshold = stock.lowStockThreshold?.toNumber() ?? null;
      // POS-PERF-P15R2 — readiness here means *sellable* stock, so it's
      // judged against available (on-hand minus what pending sales already
      // reserved), the same quantity the checkout/adjust/waste/transfer/
      // physical-count writers treat as the real ceiling — not raw on-hand,
      // which this report never uses for valuation anyway.
      const available = Math.max(0, stock.quantityOnHand.toNumber() - stock.quantityReserved.toNumber());
      if (lowThreshold !== null && available <= lowThreshold) {
        lowStockCountByBranch.set(stock.branchId, (lowStockCountByBranch.get(stock.branchId) ?? 0) + 1);
      }
    }

    const salesByBranch = new Map(salesGrouped.map((g) => [g.branchId, g]));
    return branches
      .map((branch) => {
        const sales = salesByBranch.get(branch.id);
        return {
          branch_id: branch.id,
          branch_name: branch.name,
          gross_sales: sales?._sum.subtotal?.toNumber() ?? 0,
          transaction_count: sales?._count._all ?? 0,
          active_shift_count: activeShiftCountByBranch.get(branch.id) ?? 0,
          low_stock_ingredient_count: lowStockCountByBranch.get(branch.id) ?? 0,
        };
      })
      .sort((a, b) => b.gross_sales - a.gross_sales);
  },

  // Sourced from InventoryStock/InventoryItem/InventoryStockMovement only —
  // never Ingredient or InventoryMovement (CR-007 §20 analytics cutover).
  // InventoryItem is shared across branches, so each (branchId,
  // inventoryItemId) pair is the equivalent of the old per-branch Ingredient
  // row; composite-keying preserves prior report granularity (same item at
  // two branches still surfaces as two rows, as two Ingredient rows would
  // have before).
  async getInventoryAnalytics(params: { branchId?: string; dateFrom: Date; dateTo: Date; periodDays: number }): Promise<InventoryAnalyticsReport> {
    const REORDER_LOOKBACK_DAYS = 30;
    const REORDER_COVERAGE_DAYS = 14;
    const REORDER_THRESHOLD_MULTIPLIER = 1.5;
    const MS_PER_DAY = 24 * 60 * 60 * 1000;

    const { branchId, dateFrom, dateTo, periodDays } = params;
    const branchWhere = branchId ? { branchId } : {};
    const reorderLookbackFrom = new Date(dateTo.getTime() - REORDER_LOOKBACK_DAYS * MS_PER_DAY);
    const stockKey = (b: string, itemId: string) => `${b}::${itemId}`;

    const [consumptionGrouped, wasteMovements, lastMovementGrouped, reorderConsumptionGrouped, stocks, branches, totalMovements] = await Promise.all([
      prisma.inventoryStockMovement.groupBy({
        by: ['inventoryItemId', 'branchId'],
        where: { movementType: 'SALE', createdAt: { gte: dateFrom, lte: dateTo }, ...branchWhere },
        _sum: { quantityChange: true },
      }),
      prisma.inventoryStockMovement.findMany({
        where: { movementType: 'WASTE', createdAt: { gte: dateFrom, lte: dateTo }, ...branchWhere },
        select: { quantityChange: true, createdAt: true, inventoryItemId: true, branchId: true, totalCost: true },
      }),
      prisma.inventoryStockMovement.groupBy({ by: ['inventoryItemId', 'branchId'], where: { ...branchWhere }, _max: { createdAt: true } }),
      prisma.inventoryStockMovement.groupBy({
        by: ['inventoryItemId', 'branchId'],
        where: { movementType: 'SALE', createdAt: { gte: reorderLookbackFrom, lte: dateTo }, ...branchWhere },
        _sum: { quantityChange: true },
      }),
      prisma.inventoryStock.findMany({
        where: { inventoryItem: { deletedAt: null }, ...branchWhere },
        select: {
          branchId: true,
          inventoryItemId: true,
          quantityOnHand: true,
          lowStockThreshold: true,
          unitCost: true,
          inventoryItem: { select: { name: true, unitCost: true, baseUnit: { select: { code: true } } } },
        },
      }),
      prisma.branch.findMany({ select: { id: true, name: true } }),
      prisma.inventoryStockMovement.count({ where: { createdAt: { gte: dateFrom, lte: dateTo }, ...branchWhere } }),
    ]);

    const stockByKey = new Map(
      stocks.map((s) => [
        stockKey(s.branchId, s.inventoryItemId),
        {
          inventoryItemId: s.inventoryItemId,
          branchId: s.branchId,
          name: s.inventoryItem.name,
          unit: s.inventoryItem.baseUnit.code,
          currentStock: s.quantityOnHand.toNumber(),
          lowStockThreshold: s.lowStockThreshold?.toNumber() ?? null,
          unitCost: s.unitCost?.toNumber() ?? s.inventoryItem.unitCost?.toNumber() ?? null,
        },
      ]),
    );
    const branchNameById = new Map(branches.map((b) => [b.id, b.name]));
    const lastMovementByKey = new Map(lastMovementGrouped.map((m) => [stockKey(m.branchId, m.inventoryItemId), m._max.createdAt]));

    const consumption = consumptionGrouped
      .map((g) => ({ stock: stockByKey.get(stockKey(g.branchId, g.inventoryItemId)), totalConsumed: Math.abs(g._sum.quantityChange?.toNumber() ?? 0) }))
      .filter((c): c is { stock: NonNullable<typeof c.stock>; totalConsumed: number } => c.stock !== undefined);

    const fastMovers = [...consumption]
      .sort((a, b) => b.totalConsumed - a.totalConsumed)
      .slice(0, 10)
      .map((c) => ({
        ingredient_id: c.stock.inventoryItemId,
        name: c.stock.name,
        unit: c.stock.unit,
        total_consumed: c.totalConsumed,
        avg_daily_consumption: Math.round((c.totalConsumed / periodDays) * 1000) / 1000,
      }));

    const slowMovers = [...consumption]
      .sort((a, b) => a.totalConsumed - b.totalConsumed)
      .slice(0, 10)
      .map((c) => {
        const lastMovement = lastMovementByKey.get(stockKey(c.stock.branchId, c.stock.inventoryItemId)) ?? null;
        return {
          ingredient_id: c.stock.inventoryItemId,
          name: c.stock.name,
          unit: c.stock.unit,
          total_consumed: c.totalConsumed,
          days_since_last_movement: lastMovement ? Math.floor((dateTo.getTime() - lastMovement.getTime()) / MS_PER_DAY) : null,
        };
      });

    const wasteByDay = new Map<string, { quantity: number; cost: number }>();
    for (const w of wasteMovements) {
      const day = manilaDateKey(w.createdAt);
      const qty = Math.abs(w.quantityChange.toNumber());
      // Use the cost snapshotted on the movement itself (frozen at waste
      // time), never today's average — a later purchase-price change must
      // not retroactively change what a past waste entry cost. Rows that
      // predate cost capture (totalCost null) contribute 0, same convention
      // as the rest of this report's cost fields.
      const wasteCost = w.totalCost?.toNumber() ?? 0;
      const existing = wasteByDay.get(day) ?? { quantity: 0, cost: 0 };
      existing.quantity += qty;
      existing.cost += wasteCost;
      wasteByDay.set(day, existing);
    }
    const wasteTrends = [...wasteByDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, total_waste_quantity: Math.round(v.quantity * 1000) / 1000, total_waste_cost: Math.round(v.cost * 100) / 100 }));

    // Turnover is a cost ratio (consumption cost ÷ inventory value), so
    // per-branch consumption here is priced, not raw quantity — mixing
    // units (kg, pieces, L) across items only works once costed.
    const consumedCostByBranch = new Map<string, number>();
    for (const c of consumption) {
      const unitCost = c.stock.unitCost ?? 0;
      consumedCostByBranch.set(c.stock.branchId, (consumedCostByBranch.get(c.stock.branchId) ?? 0) + c.totalConsumed * unitCost);
    }
    const inventoryValueByBranch = new Map<string, number>();
    for (const stock of stockByKey.values()) {
      const unitCost = stock.unitCost ?? 0;
      inventoryValueByBranch.set(stock.branchId, (inventoryValueByBranch.get(stock.branchId) ?? 0) + stock.currentStock * unitCost);
    }
    const branchIdsWithData = branchId ? [branchId] : [...new Set([...stockByKey.values()].map((s) => s.branchId))];
    const turnoverByBranch = branchIdsWithData.map((id) => {
      const consumedCost = consumedCostByBranch.get(id) ?? 0;
      const avgInventoryValue = inventoryValueByBranch.get(id) ?? 0;
      return {
        branch_id: id,
        branch_name: branchNameById.get(id) ?? 'Unknown Branch',
        turnover_rate: avgInventoryValue > 0 ? Math.round((consumedCost / avgInventoryValue) * 1000) / 1000 : 0,
        total_consumed: Math.round(consumedCost * 100) / 100,
        avg_inventory_value: Math.round(avgInventoryValue * 100) / 100,
      };
    });

    const reorderConsumedByKey = new Map(
      reorderConsumptionGrouped.map((g) => [stockKey(g.branchId, g.inventoryItemId), Math.abs(g._sum.quantityChange?.toNumber() ?? 0)]),
    );
    const reorderRecommendations = [...stockByKey.values()]
      .filter((s) => s.lowStockThreshold !== null && s.currentStock <= s.lowStockThreshold * REORDER_THRESHOLD_MULTIPLIER)
      .map((s) => {
        const avgDailyConsumption = (reorderConsumedByKey.get(stockKey(s.branchId, s.inventoryItemId)) ?? 0) / REORDER_LOOKBACK_DAYS;
        const daysUntilStockout = avgDailyConsumption > 0 ? Math.round((s.currentStock / avgDailyConsumption) * 10) / 10 : null;
        return {
          ingredient_id: s.inventoryItemId,
          name: s.name,
          current_stock: s.currentStock,
          avg_daily_consumption: Math.round(avgDailyConsumption * 1000) / 1000,
          days_until_stockout: daysUntilStockout,
          recommended_reorder_qty: Math.round(avgDailyConsumption * REORDER_COVERAGE_DAYS * 1000) / 1000,
        };
      })
      .sort((a, b) => (a.days_until_stockout ?? Infinity) - (b.days_until_stockout ?? Infinity));

    const totalWasteCost = wasteTrends.reduce((sum, w) => sum + w.total_waste_cost, 0);
    const totalConsumptionCost = consumption.reduce((sum, c) => sum + c.totalConsumed * (c.stock.unitCost ?? 0), 0);
    const avgTurnoverRate = turnoverByBranch.length ? turnoverByBranch.reduce((sum, t) => sum + t.turnover_rate, 0) / turnoverByBranch.length : 0;

    return {
      fast_movers: fastMovers,
      slow_movers: slowMovers,
      waste_trends: wasteTrends,
      turnover_by_branch: turnoverByBranch,
      reorder_recommendations: reorderRecommendations,
      summary: {
        total_movements: totalMovements,
        total_waste_cost: Math.round(totalWasteCost * 100) / 100,
        total_consumption_cost: Math.round(totalConsumptionCost * 100) / 100,
        avg_turnover_rate: Math.round(avgTurnoverRate * 1000) / 1000,
      },
    };
  },

  // reportType here is $Enums.ReportType (the Postgres-backed enum on
  // ReportSnapshot), a strict subset of the shared ReportType union — only
  // PRECOMPUTED_TYPES in reports.service.ts ever reach this table. Realtime
  // types like INVENTORY_CONSUMPTION_SUMMARY are never snapshotted, so this
  // is intentionally narrower than the app-wide ReportType.
  async saveSnapshot(reportType: $Enums.ReportType, branchId: string | null, data: unknown, parameters: unknown): Promise<void> {
    const created = await prisma.reportSnapshot.create({
      data: { reportType, branchId, payload: data as Prisma.InputJsonValue, parameters: parameters as Prisma.InputJsonValue },
    });
    // Keep only the latest snapshot per (reportType, branchId) — refreshes
    // happen every 15 min under stale-while-revalidate, so without this the
    // table grows without bound.
    await prisma.reportSnapshot.deleteMany({ where: { reportType, branchId, id: { not: created.id } } });
  },

  async getLatestSnapshot(reportType: $Enums.ReportType, branchId: string | null) {
    return prisma.reportSnapshot.findFirst({ where: { reportType, branchId }, orderBy: { computedAt: 'desc' } });
  },

  async countRows(reportType: ReportType, filters: ReportFilters): Promise<number> {
    const range = dateRangeFilter(filters);
    switch (reportType) {
      case 'VOID_REFUND':
        return prisma.transaction.count({ where: { status: { in: ['voided', 'refunded'] }, ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) } });
      case 'INVENTORY_MOVEMENT':
        return prisma.inventoryStockMovement.count({ where: inventoryMovementWhere(filters) });
      case 'ATTENDANCE_SUMMARY':
        return prisma.attendanceRecord.count({ where: { deletedAt: null, ...(filters.branchId && { branchId: filters.branchId }), ...(range && { clockInServerTime: range }) } });
      case 'FRAUD_ALERT_SUMMARY':
        return prisma.fraudAlert.count({ where: { ...(filters.branchId && { branchId: filters.branchId }), ...(range && { createdAt: range }) } });
      case 'SHIFT_SUMMARY':
        return prisma.shift.count({ where: { ...(filters.branchId && { branchId: filters.branchId }), ...(range && { startedAt: range }) } });
      case 'CASH_RECONCILIATION':
        return prisma.shift.count({ where: { status: { in: ['closed', 'flagged'] }, ...(filters.branchId && { branchId: filters.branchId }), ...(range && { startedAt: range }) } });
      case 'DAILY_SALES':
        return this.getDailySales(filters).then((rows) => rows.length);
      case 'DISCOUNT_COMPLIANCE':
        return this.getDiscountCompliance(filters).then((rows) => rows.length);
      case 'INVENTORY_CONSUMPTION_SUMMARY':
        return this.getInventoryConsumptionSummary(filters).then((rows) => rows.length);
      case 'INVENTORY_SUMMARY':
        return this.getInventorySummarySplit(filters).then((r) => r.ingredientWeightKg.length + r.packagingPc.length);
      case 'PRODUCT_PERFORMANCE':
        return this.getProductPerformance(filters).then((rows) => rows.length);
      case 'FLAVOR_PERFORMANCE':
        return this.getFlavorPerformance(filters).then((rows) => rows.length);
      case 'EMPLOYEE_PERFORMANCE':
        return this.getEmployeePerformance(filters).then((rows) => rows.length);
      case 'INVENTORY_VALUATION':
        return this.getInventoryValuation(filters).then((rows) => rows.length);
      case 'BRANCH_COMPARISON':
        return this.getBranchComparison(filters).then((rows) => rows.length);
      case 'AUDIT_LOG':
        return this.getAuditLog(filters).then((rows) => rows.length);
      default:
        return 0;
    }
  },

  async getAuditLog(filters: ReportFilters) {
    const range = dateRangeFilter(filters);
    const rows = await prisma.auditLog.findMany({
      where: {
        action: {
          in: [
            'LOGIN_SUCCESS',
            'LOGIN_FAILURE',
            'LOGOUT',
            'LOGOUT_ALL_DEVICES',
            'PIN_LOGIN_SUCCESS',
            'ACCOUNT_UNLOCKED',
            'VOID_TRANSACTION',
            'REFUND_TRANSACTION',
          ],
        },
        ...(filters.branchId ? { branchId: filters.branchId } : {}),
        ...(range ? { createdAt: range } : {}),
      },
      select: {
        id: true,
        createdAt: true,
        action: true,
        actorId: true,
        actorRole: true,
        ipAddress: true,
      },
      orderBy: { createdAt: 'desc' },
      skip: (filters.page - 1) * filters.limit,
      take: filters.limit,
    });
    return rows.map((r) => ({
      id: r.id,
      created_at: r.createdAt.toISOString(),
      action: r.action,
      actor_id: r.actorId,
      actor_role: r.actorRole,
      ip_address: r.ipAddress,
    }));
  },
};
