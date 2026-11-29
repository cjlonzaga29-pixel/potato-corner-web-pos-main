// packages/shared/src/schemas/reports.schema.ts
import { z } from 'zod';
import { SALE_CALCULATION_MODES } from '../tax/sale-tax.js';
import { INVENTORY_STOCK_MOVEMENT_TYPE, EXPENSE_CATEGORY, REPORT_TYPE, TRANSACTION_STATUS, PAYMENT_METHOD, type ReportType, type TransactionStatus, type PaymentMethod } from '../constants/status.js';
import { MAX_LIST_LIMIT } from '../constants/pagination.js';
import { discountKeySchema } from '../discounts/discount-display.js';

const reportTypeValues = Object.values(REPORT_TYPE) as [ReportType, ...ReportType[]];
const transactionStatusValues = Object.values(TRANSACTION_STATUS) as [TransactionStatus, ...TransactionStatus[]];
const paymentMethodValues = Object.values(PAYMENT_METHOD) as [PaymentMethod, ...PaymentMethod[]];

export const ReportFiltersSchema = z.object({
  branch_id: z.uuid().optional(),
  actor_id: z.uuid().optional(),
  movement_type: z.enum(INVENTORY_STOCK_MOVEMENT_TYPE).optional(),
  date_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .or(z.iso.datetime())
    .optional(),
  date_to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .or(z.iso.datetime())
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).default(25),
  // Sold Product Transactions tab (branch-ops/reports-view.tsx) — the only
  // report screen with filter controls beyond branch/date. Optional so
  // every other report_type's export request (which never sets these) is
  // unaffected.
  cashier_id: z.uuid().optional(),
  payment_method: z.enum(paymentMethodValues).optional(),
  status: z.enum(transactionStatusValues).optional(),
  search: z.string().max(100).optional(),
  // POS-PERF-P59 — Discount Report's type filter (see discountIdentityKey). Other reports ignore it.
  discount_key: discountKeySchema.optional(),
  // POS-PERF-P60 — the Expenses report's type filter, as GET /api/expenses. Other reports ignore these.
  expense_type_id: z.uuid().optional(),
  expense_category: z.enum(Object.values(EXPENSE_CATEGORY) as [string, ...string[]]).optional(),
  expense_unassigned: z.boolean().optional(),
  // POS-PERF-P59 — the Sold Product Transactions tab shares DAILY_SALES's report_type.
  // This tells its export apart, so it holds every status unless one is chosen, and
  // carries the tab's product filter, its own title and its own file name.
  report_view: z.enum(['sold_product_transactions']).optional(),
  product_name: z.string().trim().min(1).max(200).optional(),
});
export type ReportFiltersInput = z.infer<typeof ReportFiltersSchema>;

/** POS-PERF-P59 — the user-facing name of a report. The report_type code and its URL stay as they were. */
const REPORT_TYPE_DISPLAY_NAMES: Partial<Record<ReportType, string>> = {
  DAILY_SALES: 'Daily Sales Report (DSR)',
  DISCOUNT_COMPLIANCE: 'Discount Report',
  INVENTORY_CONSUMPTION_SUMMARY: 'Stock Used Summary Report',
};

export function reportTypeDisplayName(reportType: ReportType): string {
  const named = REPORT_TYPE_DISPLAY_NAMES[reportType];
  if (named) return named;
  const words = reportType.split('_').map((word) => word.charAt(0) + word.slice(1).toLowerCase());
  return `${words.join(' ')} Report`;
}

export const ExportRequestSchema = z.object({
  report_type: z.enum(reportTypeValues),
  filters: ReportFiltersSchema,
  format: z.enum(['csv', 'pdf']),
});
export type ExportRequestInput = z.infer<typeof ExportRequestSchema>;

export const ExportJobResponseSchema = z.object({
  job_id: z.string(),
  message: z.string(),
  estimated_seconds: z.number().int(),
});
export type ExportJobResponse = z.infer<typeof ExportJobResponseSchema>;

export const ExportReadyPayloadSchema = z.object({
  job_id: z.string(),
  report_type: z.enum(reportTypeValues),
  format: z.enum(['csv', 'pdf']),
  download_url: z.string(),
  expires_at: z.iso.datetime(),
  requester_id: z.uuid(),
});
export type ExportReadyPayload = z.infer<typeof ExportReadyPayloadSchema>;

export interface ExportFailedPayload {
  job_id: string;
  report_type: ReportType;
  error: string;
  requester_id: string;
}

// ---------- Row schemas (one per report type) ----------

export const DailySalesReportRowSchema = z.object({
  report_date: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  gross_sales: z.number(),
  discount_total: z.number(),
  refund_total: z.number(),
  /** VAT of the VAT-calculated sales only. A manual-total sale (P55R2) has no VAT figure and adds nothing here. */
  vat_total: z.number(),
  net_sales: z.number(),
  expense_total: z.number(),
  // Canonical financial waterfall (P2 Canonical Finance Simplification):
  // net_sales = gross_sales - discount_total - refund_total;
  // net_operating_result = net_sales - expense_total. Sourced from the same
  // computeFinancialMetrics() every other report/dashboard uses. COGS/gross
  // profit/waste cost are deliberately excluded — inventory cost is not
  // part of this financial model (receiving/waste/adjustments/transfers
  // remain inventory quantity events only).
  net_operating_result: z.number(),
  completed_count: z.number().int(),
  voided_count: z.number().int(),
  refunded_count: z.number().int(),
  /**
   * POS-PERF-P55R2 — completed sales whose VAT was NOT calculated (manual
   * total): their count and amount paid. Unknown tax, not zero VAT; they are
   * also inside gross_sales/net_sales. Optional only because an older API omits them.
   */
  tax_not_calculated_count: z.number().int().optional(),
  tax_not_calculated_sales: z.number().optional(),
});
export type DailySalesReportRow = z.infer<typeof DailySalesReportRowSchema>;

export const ShiftSummaryReportRowSchema = z.object({
  shift_id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  cashier_id: z.uuid(),
  cashier_name: z.string(),
  status: z.string(),
  started_at: z.iso.datetime(),
  closed_at: z.iso.datetime().nullable(),
  opening_cash_amount: z.number(),
  closing_cash_amount: z.number().nullable(),
  expected_closing_cash: z.number().nullable(),
  cash_variance: z.number().nullable(),
  variance_approved: z.boolean().nullable(),
  cash_sales_total: z.number(),
  gcash_sales_total: z.number(),
  total_transaction_count: z.number().int(),
  voided_count: z.number().int(),
  refunded_count: z.number().int(),
  total_discount_amount: z.number(),
  pwd_sc_transaction_count: z.number().int(),
});
export type ShiftSummaryReportRow = z.infer<typeof ShiftSummaryReportRowSchema>;

export const CashReconciliationReportRowSchema = z.object({
  shift_id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  cashier_name: z.string(),
  status: z.string(),
  opening_counted_total: z.number(),
  closing_counted_total: z.number().nullable(),
  expected_closing_cash: z.number().nullable(),
  cash_variance: z.number().nullable(),
  variance_approved: z.boolean().nullable(),
  variance_explanation: z.string().nullable(),
});
export type CashReconciliationReportRow = z.infer<typeof CashReconciliationReportRowSchema>;

/**
 * POS-PERF-P59 — figures for one branch and period across every matching record,
 * independent of the page of rows a report table is showing.
 */
export const ReportPeriodSummarySchema = z.object({
  sales: z.object({
    completed_count: z.number().int(),
    completed_total_amount: z.number(),
    completed_discount_amount: z.number(),
    voided_count: z.number().int(),
    voided_total_amount: z.number(),
    refunded_count: z.number().int(),
    refunded_total_amount: z.number(),
  }),
  movements: z.object({
    total_count: z.number().int(),
    receiving_count: z.number().int(),
    waste_count: z.number().int(),
    adjustment_count: z.number().int(),
    extra_supply_count: z.number().int().optional(),
    sale_count: z.number().int(),
  }),
  attendance: z.object({
    record_count: z.number().int(),
    open_count: z.number().int(),
    work_minutes: z.number().int(),
    overtime_minutes: z.number().int(),
  }),
  sold_product_names: z.array(z.string()),
});
export type ReportPeriodSummary = z.infer<typeof ReportPeriodSummarySchema>;

export const VoidRefundReportRowSchema = z.object({
  transaction_id: z.uuid(),
  transaction_number: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  cashier_name: z.string(),
  status: z.enum(['voided', 'refunded']),
  total_amount: z.number(),
  reason: z.string().nullable(),
  actioned_by_name: z.string().nullable(),
  actioned_at: z.iso.datetime().nullable(),
  created_at: z.string(),
});
export type VoidRefundReportRow = z.infer<typeof VoidRefundReportRowSchema>;

export const DiscountComplianceReportRowSchema = z.object({
  branch_id: z.uuid(),
  branch_name: z.string(),
  discount_type: z.string(),
  /** POS-PERF-P55R2 — rows are split by calculation; 'manual_total_v1' rows have no VAT figures (null). Optional for an older API. */
  calculation_mode: z.enum(SALE_CALCULATION_MODES).optional(),
  transaction_count: z.number().int(),
  total_discount_amount: z.number(),
  /** Non-VATable portion (VAT-cap overflow) — Transaction.vatExemptAmount summed. Not the VAT-exempt sales of PWD/Senior sales. Null: VAT not calculated. */
  total_vat_exempt_amount: z.number().nullable(),
  /**
   * POS-PERF-P50 — VAT-exempt sales: the stored total of each PWD/Senior
   * Citizen sale (the whole sale is VAT-exempt by statute), 0 for other
   * discount types. Optional only because an older API omits it.
   */
  total_vat_exempt_sales: z.number().nullable().optional(),
  /** POS-PERF-P59 — group and filter by this (discountIdentityKey), never by name. Optional only because an older API omits them. */
  discount_key: z.string().optional(),
  /** The manual type's id; null for anything else, or a manual sale with no saved type. */
  discount_type_id: z.string().nullable().optional(),
  /** The saved name on the newest sale in this row (discountDisplayName). */
  discount_name: z.string().optional(),
  /** Other saved names of this same type in the period, after a rename. */
  discount_other_names: z.array(z.string()).optional(),
  /** From each sale's saved evidence (discountProofRequirement): sales that required proof, those with and without it, and sales where nothing saved says. */
  proof_required_count: z.number().int().optional(),
  proof_available_count: z.number().int().optional(),
  proof_missing_count: z.number().int().optional(),
  proof_unknown_count: z.number().int().optional(),
  /** proofCompletionPercent: null means N/A (no sale in this row required proof). */
  proof_completion_percent: z.number().nullable().optional(),
});
export type DiscountComplianceReportRow = z.infer<typeof DiscountComplianceReportRowSchema>;

export const InventoryMovementReportRowSchema = z.object({
  movement_id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  ingredient_id: z.uuid(),
  ingredient_name: z.string(),
  unit: z.string(),
  movement_type: z.string(),
  quantity_change: z.number(),
  quantity_before: z.number(),
  quantity_after: z.number(),
  reference_type: z.string().nullable(),
  reference_id: z.string().nullable(),
  notes: z.string().nullable(),
  recorded_by_name: z.string().nullable(),
  recorded_by_role: z.string().nullable().optional(),
  approved_by_name: z.string().nullable().optional(),
  approved_by_role: z.string().nullable().optional(),
  // Who is accountable for the movement (e.g. the staff member who wasted
  // stock or received the delivery) -- distinct from recorded_by_name, which
  // is who keyed the record into the system. Null when the movement type
  // doesn't capture a responsible party.
  responsible_user_name: z.string().nullable(),
  // Carrying-cost snapshot at movement time (never recomputed from today's
  // average) -- null means "cost not initialized", not 0.
  unit_cost: z.number().nullable(),
  total_cost: z.number().nullable(),
  // Yes/No only -- never the storage key or a signed URL, since this row
  // shape is shared by CSV/PDF export as well as the on-screen table. Same
  // 'Yes' | 'No' string convention as DiscountComplianceReportRow's
  // discount_proof_available (see reports.columns.ts), not a boolean, so CSV
  // cells never render the raw "true"/"false".
  proof_available: z.enum(['Yes', 'No']),
  created_at: z.iso.datetime(),
});
export type InventoryMovementReportRow = z.infer<typeof InventoryMovementReportRowSchema>;

// Value-based rollup for the Inventory Activity/Audit hub's summary cards
// (Business Accountability V2 §B1) -- distinct from the per-row movement
// ledger above. current_inventory_value is a point-in-time snapshot (not
// filtered by date range); the rest are sums over the same branch/date
// filters as the movement ledger. All values are non-negative -- "out"
// flavored buckets (waste, adjustment out, transfer out) are already
// absolute magnitudes, not signed deltas.
export const InventoryValueSummarySchema = z.object({
  current_inventory_value: z.number(),
  stock_received_value: z.number(),
  waste_cost: z.number(),
  adjustment_in_value: z.number(),
  adjustment_out_value: z.number(),
  /** POS-PERF-P61 — carrying cost of stock given out through Extra Supplies. Not in adjustment_out_value. */
  extra_supply_value: z.number().optional(),
  transfer_in_value: z.number(),
  transfer_out_value: z.number(),
});
export type InventoryValueSummary = z.infer<typeof InventoryValueSummarySchema>;

// Aggregated sale-driven consumption (movement_type SALE only) per ingredient/branch
// over the filtered date range — distinct from InventoryMovementReportRow above, which
// is the raw per-movement ledger across every movement type. unit_cost/consumption_value
// come from each underlying SALE movement's own cost snapshot (never today's live
// InventoryItem/InventoryStock cost) -- null when no movement in the bucket captured a
// cost yet, so a legacy/uninitialized-cost ingredient reads as "unknown", never ₱0.
// has_unknown_cost flags a bucket that mixes known- and unknown-cost movements, in which
// case unit_cost/consumption_value cover only the known portion.
export const InventoryConsumptionSummaryReportRowSchema = z.object({
  ingredient_id: z.uuid(),
  ingredient_name: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  unit: z.string(),
  quantity_consumed: z.number(),
  unit_cost: z.number().nullable(),
  consumption_value: z.number().nullable(),
  has_unknown_cost: z.boolean(),
  movement_count: z.number().int(),
});
export type InventoryConsumptionSummaryReportRow = z.infer<typeof InventoryConsumptionSummaryReportRowSchema>;

// TASK 157/165 — Inventory Summary is split into two independently-dimensioned
// tables instead of one mixed-unit list (TASK 144/149's InventorySummaryReportRow/
// WeightSummaryKg pair, now replaced): every non-COUNT-dimension (weight/
// volume) ingredient gets one row here, always — in its native base unit plus
// a kg conversion when one is resolvable. Items with no resolvable conversion
// still get a row (native columns populated, kg columns null, status
// 'conversion_needed') and are counted in excluded_ingredient_count on the
// response — excluded from the KG totals only, never from this list, and
// never shown with an invented factor.
export const IngredientWeightKgRowSchema = z.object({
  ingredient_id: z.uuid(),
  ingredient_name: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  unit_code: z.string(),
  opening_stock: z.number(),
  consumed_today: z.number(),
  consumed_this_month: z.number(),
  remaining: z.number(),
  opening_stock_kg: z.number().nullable(),
  consumed_today_kg: z.number().nullable(),
  consumed_this_month_kg: z.number().nullable(),
  remaining_kg: z.number().nullable(),
  status: z.enum(['converted', 'conversion_needed']),
});
export type IngredientWeightKgRow = z.infer<typeof IngredientWeightKgRowSchema>;

// TASK 157 — every COUNT-dimension (packaging) item, displayed in its own
// native quantity (never a weight conversion — COUNT items never query one).
export const PackagingPcRowSchema = z.object({
  ingredient_id: z.uuid(),
  ingredient_name: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  opening_stock_pc: z.number(),
  consumed_today_pc: z.number(),
  consumed_this_month_pc: z.number(),
  remaining_pc: z.number(),
});
export type PackagingPcRow = z.infer<typeof PackagingPcRowSchema>;

export const IngredientWeightTotalsKgSchema = z.object({
  opening_stock_kg: z.number(),
  consumed_today_kg: z.number(),
  consumed_this_month_kg: z.number(),
  remaining_kg: z.number(),
});
export type IngredientWeightTotalsKg = z.infer<typeof IngredientWeightTotalsKgSchema>;

export const PackagingTotalsPcSchema = z.object({
  opening_stock_pc: z.number(),
  consumed_today_pc: z.number(),
  consumed_this_month_pc: z.number(),
  remaining_pc: z.number(),
});
export type PackagingTotalsPc = z.infer<typeof PackagingTotalsPcSchema>;

export const AttendanceSummaryReportRowSchema = z.object({
  employee_id: z.uuid(),
  employee_name: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  clock_in: z.iso.datetime(),
  clock_out: z.iso.datetime().nullable(),
  actual_work_minutes: z.number().int().nullable(),
  overtime_minutes: z.number().int(),
  break_minutes: z.number().int(),
  status: z.string(),
});
export type AttendanceSummaryReportRow = z.infer<typeof AttendanceSummaryReportRowSchema>;

export const FraudAlertSummaryReportRowSchema = z.object({
  alert_id: z.uuid(),
  alert_type: z.string(),
  severity: z.string(),
  employee_id: z.uuid().nullable(),
  branch_id: z.uuid().nullable(),
  branch_name: z.string().nullable(),
  status: z.string(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export type FraudAlertSummaryReportRow = z.infer<typeof FraudAlertSummaryReportRowSchema>;

export const ProductPerformanceReportRowSchema = z.object({
  product_variant_id: z.uuid(),
  product_name: z.string(),
  variant_name: z.string(),
  units_sold: z.number().int(),
  gross_revenue: z.number(),
  transaction_count: z.number().int(),
});
export type ProductPerformanceReportRow = z.infer<typeof ProductPerformanceReportRowSchema>;

export const FlavorPerformanceReportRowSchema = z.object({
  flavor_id: z.uuid(),
  flavor_name: z.string(),
  units_sold: z.number().int(),
  gross_revenue: z.number(),
});
export type FlavorPerformanceReportRow = z.infer<typeof FlavorPerformanceReportRowSchema>;

export const EmployeePerformanceReportRowSchema = z.object({
  employee_id: z.uuid(),
  employee_name: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  transaction_count: z.number().int(),
  gross_sales: z.number(),
  hours_worked: z.number(),
});
export type EmployeePerformanceReportRow = z.infer<typeof EmployeePerformanceReportRowSchema>;

export const InventoryValuationReportRowSchema = z.object({
  ingredient_id: z.uuid(),
  ingredient_name: z.string(),
  branch_id: z.uuid(),
  unit: z.string(),
  current_stock: z.number(),
  unit_cost: z.number().nullable(),
  total_value: z.number(),
  status: z.enum(['ok', 'low', 'critical']),
});
export type InventoryValuationReportRow = z.infer<typeof InventoryValuationReportRowSchema>;

// Admin Inventory Valuation rollup (InventoryItem/InventoryStock-sourced, org-wide across
// all branches) -- distinct from InventoryValuationReportRow above, which stays
// Ingredient-sourced for the existing branch-analytics tab and CSV/PDF export.
export const AdminInventoryValuationBranchRowSchema = z.object({
  branch_id: z.uuid(),
  branch_name: z.string(),
  inventory_item_count: z.number().int(),
  total_inventory_value: z.number(),
  low_stock_count: z.number().int(),
  critical_stock_count: z.number().int(),
  out_of_stock_count: z.number().int(),
  last_movement_at: z.iso.datetime().nullable(),
});
export type AdminInventoryValuationBranchRow = z.infer<typeof AdminInventoryValuationBranchRowSchema>;

export const AdminInventoryValuationSummarySchema = z.object({
  total_inventory_value: z.number(),
  total_active_inventory_items: z.number().int(),
  total_inventory_stock_rows: z.number().int(),
  total_low_stock_rows: z.number().int(),
  total_critical_stock_rows: z.number().int(),
  total_out_of_stock_rows: z.number().int(),
});
export type AdminInventoryValuationSummary = z.infer<typeof AdminInventoryValuationSummarySchema>;

export const AdminInventoryValuationRollupResponseSchema = z.object({
  generated_at: z.iso.datetime(),
  branches: z.array(AdminInventoryValuationBranchRowSchema),
  summary: AdminInventoryValuationSummarySchema,
});
export type AdminInventoryValuationRollupResponse = z.infer<typeof AdminInventoryValuationRollupResponseSchema>;

export const PaymentMethodMixReportRowSchema = z.object({
  payment_method: z.string(),
  transaction_count: z.number().int(),
  total_amount: z.number(),
});
export type PaymentMethodMixReportRow = z.infer<typeof PaymentMethodMixReportRowSchema>;

export const BranchComparisonReportRowSchema = z.object({
  branch_id: z.uuid(),
  branch_name: z.string(),
  gross_sales: z.number(),
  transaction_count: z.number().int(),
  active_shift_count: z.number().int(),
  low_stock_ingredient_count: z.number().int(),
});
export type BranchComparisonReportRow = z.infer<typeof BranchComparisonReportRowSchema>;

// ---------- Inventory Analytics (Step 10) ----------

export const InventoryAnalyticsQuerySchema = z.object({
  branch_id: z.uuid().optional(),
  period: z.enum(['7d', '30d', '90d', '1yr']).default('30d'),
});
export type InventoryAnalyticsQueryInput = z.infer<typeof InventoryAnalyticsQuerySchema>;

export const InventoryFastMoverSchema = z.object({
  ingredient_id: z.uuid(),
  name: z.string(),
  unit: z.string(),
  total_consumed: z.number(),
  avg_daily_consumption: z.number(),
});
export type InventoryFastMover = z.infer<typeof InventoryFastMoverSchema>;

export const InventorySlowMoverSchema = z.object({
  ingredient_id: z.uuid(),
  name: z.string(),
  unit: z.string(),
  total_consumed: z.number(),
  days_since_last_movement: z.number().int().nullable(),
});
export type InventorySlowMover = z.infer<typeof InventorySlowMoverSchema>;

export const InventoryWasteTrendPointSchema = z.object({
  date: z.string(),
  total_waste_quantity: z.number(),
  total_waste_cost: z.number(),
});
export type InventoryWasteTrendPoint = z.infer<typeof InventoryWasteTrendPointSchema>;

export const InventoryTurnoverByBranchSchema = z.object({
  branch_id: z.uuid(),
  branch_name: z.string(),
  turnover_rate: z.number(),
  total_consumed: z.number(),
  avg_inventory_value: z.number(),
});
export type InventoryTurnoverByBranch = z.infer<typeof InventoryTurnoverByBranchSchema>;

export const InventoryReorderRecommendationSchema = z.object({
  ingredient_id: z.uuid(),
  name: z.string(),
  current_stock: z.number(),
  avg_daily_consumption: z.number(),
  days_until_stockout: z.number().nullable(),
  recommended_reorder_qty: z.number(),
});
export type InventoryReorderRecommendation = z.infer<typeof InventoryReorderRecommendationSchema>;

export const InventoryAnalyticsReportSchema = z.object({
  fast_movers: z.array(InventoryFastMoverSchema),
  slow_movers: z.array(InventorySlowMoverSchema),
  waste_trends: z.array(InventoryWasteTrendPointSchema),
  turnover_by_branch: z.array(InventoryTurnoverByBranchSchema),
  reorder_recommendations: z.array(InventoryReorderRecommendationSchema),
  summary: z.object({
    total_movements: z.number().int(),
    total_waste_cost: z.number(),
    total_consumption_cost: z.number(),
    avg_turnover_rate: z.number(),
  }),
});
export type InventoryAnalyticsReport = z.infer<typeof InventoryAnalyticsReportSchema>;

// ---------- Generic response wrappers (plain TS — not request-validated) ----------

export interface ReportResponse<T> {
  report_type: ReportType;
  generated_at: string;
  filters: { branch_id?: string; date_from?: string; date_to?: string; page: number; limit: number };
  data: T[];
  total: number;
  page: number;
  limit: number;
}

export interface SnapshotResponse<T> {
  report_type: ReportType;
  computed_at: string;
  branch_id: string | null;
  data: T[];
}

// TASK 157 — INVENTORY_SUMMARY's bespoke response shape: two independently-
// dimensioned tables (ingredient weight in kg, packaging in native count)
// plus their own totals, instead of ReportResponse<T>'s single data[] + total.
export interface InventorySummaryResponse {
  report_type: 'INVENTORY_SUMMARY';
  generated_at: string;
  filters: { branch_id?: string; date_from?: string; date_to?: string; page: number; limit: number };
  ingredient_weight_kg: IngredientWeightKgRow[];
  packaging_pc: PackagingPcRow[];
  ingredient_weight_totals_kg: IngredientWeightTotalsKg;
  packaging_totals_pc: PackagingTotalsPc;
  excluded_ingredient_count: number;
}
