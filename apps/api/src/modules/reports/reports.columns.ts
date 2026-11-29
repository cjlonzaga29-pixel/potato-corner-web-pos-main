import { ROLE_LABELS } from '@potato-corner/shared';
// apps/api/src/modules/reports/reports.columns.ts
import { reportsRepository } from './reports.repository.js';
import type { ReportColumn, ReportFilters, DailySalesTransactionRow } from './reports.types.js';
import type { ReportType } from '@potato-corner/shared';

/**
 * Not part of REPORT_COLUMNS below — used only by reports.service.ts's
 * DAILY_SALES PDF special-case for the Supervisor/Branch Reports page's
 * Daily Sales tab. See DailySalesTransactionRow's doc comment.
 */
export const DAILY_SALES_TRANSACTION_COLUMNS: ReportColumn<DailySalesTransactionRow>[] = [
  { key: 'receipt_number', header: 'Receipt #' },
  { key: 'payment_method', header: 'Payment' },
  { key: 'total_amount', header: 'Total' },
  { key: 'discount_amount', header: 'Discount' },
  { key: 'discount_name', header: 'Discount Type' },
  // reports.service.ts's requestExport strips this column for the 'branch'
  // role before rendering — same supervisor/super_admin-only rule as
  // getDiscountAuditTrail, since this array alone can't express RBAC.
  { key: 'discount_id_reference', header: 'Customer ID / Reference' },
  { key: 'created_at', header: 'Date' },
  { key: 'cashier_name', header: 'Cashier' },
];

/** POS-PERF-P59 — this tab's file can hold voided and refunded sales, so each row says which. */
export const SOLD_PRODUCT_TRANSACTION_COLUMNS: ReportColumn<DailySalesTransactionRow>[] = [
  ...DAILY_SALES_TRANSACTION_COLUMNS,
  { key: 'status', header: 'Status' },
];

/**
 * Task 209.5 — the Discount Report's own column set for the Supervisor/
 * Branch CSV/PDF export (see reports.service.ts's DISCOUNT_COMPLIANCE
 * redirect branch), sourced from the same getDailySalesTransactions rows as
 * DAILY_SALES_TRANSACTION_COLUMNS above but never sharing that array — this
 * keeps the Daily Sales tab's own export exactly as it was before this
 * task. discount_proof_available is Yes/No only: never the storage key, a
 * signed URL, or the image itself (see requestExport's export policy).
 */
export const DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS: ReportColumn<DailySalesTransactionRow>[] = [
  { key: 'receipt_number', header: 'Receipt #' },
  { key: 'created_at', header: 'Date/Time' },
  { key: 'branch_name', header: 'Branch' },
  { key: 'cashier_name', header: 'Cashier' },
  { key: 'discount_name', header: 'Discount Type' },
  { key: 'discount_rate_used', header: 'Discount Rate Used' },
  { key: 'discount_id_reference', header: 'Customer ID / Reference' },
  { key: 'discount_amount', header: 'Discount Amount' },
  { key: 'discount_proof_requirement', header: 'Proof Requirement' },
  { key: 'discount_proof_available', header: 'Proof Available' },
];

export const REPORT_COLUMNS: Record<ReportType, ReportColumn<Record<string, unknown>>[]> = {
  DAILY_SALES: [
    { key: 'report_date', header: 'Date' },
    { key: 'branch_id', header: 'Branch ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'gross_sales', header: 'Gross Sales' },
    { key: 'discount_total', header: 'Discounts' },
    { key: 'refund_total', header: 'Refunds' },
    { key: 'net_sales', header: 'Net Sales' },
    { key: 'expense_total', header: 'Operating Expenses' },
    { key: 'net_operating_result', header: 'Net Operating Result' },
    { key: 'completed_count', header: 'Completed' },
    { key: 'voided_count', header: 'Voided' },
    { key: 'refunded_count', header: 'Refunded' },
  ],
  SHIFT_SUMMARY: [
    { key: 'shift_id', header: 'Shift ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'cashier_name', header: 'Cashier' },
    { key: 'status', header: 'Status' },
    { key: 'started_at', header: 'Started At' },
    { key: 'closed_at', header: 'Closed At' },
    { key: 'opening_cash_amount', header: 'Opening Cash' },
    { key: 'closing_cash_amount', header: 'Closing Cash' },
    { key: 'expected_closing_cash', header: 'Expected Closing' },
    { key: 'cash_variance', header: 'Variance' },
    { key: 'cash_sales_total', header: 'Cash Sales' },
    { key: 'gcash_sales_total', header: 'GCash Sales' },
    { key: 'total_transaction_count', header: 'Transactions' },
    { key: 'voided_count', header: 'Voided' },
    { key: 'refunded_count', header: 'Refunded' },
    { key: 'total_discount_amount', header: 'Discounts' },
    { key: 'pwd_sc_transaction_count', header: 'PWD/SC Txns' },
  ],
  CASH_RECONCILIATION: [
    { key: 'shift_id', header: 'Shift ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'cashier_name', header: 'Cashier' },
    { key: 'status', header: 'Status' },
    { key: 'opening_counted_total', header: 'Opening Counted' },
    { key: 'closing_counted_total', header: 'Closing Counted' },
    { key: 'expected_closing_cash', header: 'Expected Closing' },
    { key: 'cash_variance', header: 'Variance' },
    { key: 'variance_approved', header: 'Variance Approved' },
    { key: 'variance_explanation', header: 'Explanation' },
  ],
  VOID_REFUND: [
    { key: 'transaction_id', header: 'Transaction ID', isAudit: true },
    { key: 'transaction_number', header: 'Receipt #' },
    { key: 'branch_name', header: 'Branch' },
    { key: 'cashier_name', header: 'Cashier' },
    { key: 'status', header: 'Status' },
    { key: 'total_amount', header: 'Amount' },
    { key: 'reason', header: 'Reason' },
    { key: 'actioned_by_name', header: 'Actioned By' },
    { key: 'actioned_at', header: 'Actioned At' },
  ],
  DISCOUNT_COMPLIANCE: [
    { key: 'branch_name', header: 'Branch' },
    { key: 'discount_name', header: 'Discount Type' },
    { key: 'transaction_count', header: 'Transactions' },
    { key: 'total_discount_amount', header: 'Total Discount' },
    { key: 'proof_required_count', header: 'Proof Required' },
    { key: 'proof_available_count', header: 'Proof Available' },
    { key: 'proof_missing_count', header: 'Proof Missing' },
    { key: 'proof_unknown_count', header: 'Proof Requirement Unknown' },
    { key: 'proof_completion_label', header: 'Proof Completion' },
  ],
  INVENTORY_MOVEMENT: [
    { key: 'movement_id', header: 'Movement ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'ingredient_name', header: 'Ingredient' },
    { key: 'unit', header: 'Unit' },
    { key: 'movement_type', header: 'Type' },
    { key: 'quantity_change', header: 'Change' },
    { key: 'quantity_before', header: 'Before' },
    { key: 'quantity_after', header: 'After' },
    { key: 'unit_cost', header: 'Unit Cost' },
    { key: 'total_cost', header: 'Total Cost' },
    { key: 'recorded_by_name', header: 'Performed By' },
    { key: 'approved_by_name', header: 'Approved By', omitWhenEmpty: true },
    { key: 'responsible_user_name', header: 'Responsible Staff' },
    // Yes/No only — never the storage key or a signed URL (same rule as
    // DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS's discount_proof_available
    // above). Actually viewing the photo happens on the dedicated Inventory
    // Movements screen (branch-scoped, resolves a fresh signed URL per row)
    // or via the Admin Reports "View Proof" action, never from exported data.
    { key: 'proof_available', header: 'Proof Available' },
    { key: 'created_at', header: 'Date' },
    // isAudit: CSV-only (see generateCsv/generatePdf's shared visibleColumns
    // filter) — these three exist on the Inventory Movement screen's table
    // but not the PDF layout, so they're appended as audit columns rather
    // than visible ones to keep the PDF's rendered columns unchanged.
    { key: 'reference_type', header: 'Reference Type', isAudit: true },
    { key: 'reference_id', header: 'Reference ID', isAudit: true },
    { key: 'notes', header: 'Notes', isAudit: true },
  ],
  INVENTORY_CONSUMPTION_SUMMARY: [
    { key: 'ingredient_id', header: 'Ingredient ID', isAudit: true },
    { key: 'ingredient_name', header: 'Ingredient' },
    { key: 'branch_id', header: 'Branch ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'unit', header: 'Unit' },
    { key: 'quantity_consumed', header: 'Stock Used' },
    { key: 'unit_cost', header: 'Unit Cost' },
    { key: 'consumption_value', header: 'Stock Used Value' },
    { key: 'has_unknown_cost', header: 'Has Unknown-Cost Movements', isAudit: true },
    { key: 'movement_count', header: 'Sales Movements' },
  ],
  // Not used for CSV/PDF export — INVENTORY_SUMMARY is special-cased in
  // reports.service.ts's requestExport and report.queue.ts's
  // processGenerateExport (see generateInventorySummaryCsv/Pdf), since it
  // renders as a single native-unit table (Task 144) rather than the
  // generic single-totals-row layout. This entry exists only so
  // REPORT_COLUMNS stays a total Record<ReportType, ...>.
  INVENTORY_SUMMARY: [
    { key: 'ingredient_id', header: 'Ingredient ID', isAudit: true },
    { key: 'ingredient_name', header: 'Ingredient' },
    { key: 'branch_id', header: 'Branch ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'unit', header: 'Unit' },
    { key: 'opening_stock', header: 'Beginning Stock (Beg.)' },
    { key: 'consumed_today', header: 'Stock Used Today (Sales)' },
    { key: 'consumed_this_month', header: 'Stock Used This Month (Sales)' },
    { key: 'remaining_stock', header: 'Remaining' },
  ],
  ATTENDANCE_SUMMARY: [
    { key: 'employee_id', header: 'Employee ID', isAudit: true },
    { key: 'employee_name', header: 'Employee' },
    { key: 'branch_name', header: 'Branch' },
    { key: 'clock_in', header: 'Time In' },
    { key: 'clock_out', header: 'Time Out' },
    { key: 'actual_work_minutes', header: 'Minutes Worked' },
    { key: 'overtime_minutes', header: 'Overtime Minutes' },
    { key: 'break_minutes', header: 'Break Minutes' },
    { key: 'status', header: 'Status' },
  ],
  FRAUD_ALERT_SUMMARY: [
    { key: 'alert_id', header: 'Alert ID', isAudit: true },
    { key: 'alert_type', header: 'Type' },
    { key: 'severity', header: 'Severity' },
    { key: 'branch_name', header: 'Branch' },
    { key: 'status', header: 'Status' },
    { key: 'created_at', header: 'Created At' },
    { key: 'updated_at', header: 'Updated At' },
  ],
  PRODUCT_PERFORMANCE: [
    { key: 'product_variant_id', header: 'Variant ID', isAudit: true },
    { key: 'product_name', header: 'Product' },
    { key: 'variant_name', header: 'Variant' },
    { key: 'units_sold', header: 'Units Sold' },
    { key: 'gross_revenue', header: 'Revenue' },
    { key: 'transaction_count', header: 'Transactions' },
  ],
  FLAVOR_PERFORMANCE: [
    { key: 'flavor_id', header: 'Flavor ID', isAudit: true },
    { key: 'flavor_name', header: 'Flavor' },
    { key: 'units_sold', header: 'Units Sold' },
    { key: 'gross_revenue', header: 'Revenue' },
  ],
  EMPLOYEE_PERFORMANCE: [
    { key: 'employee_id', header: 'Employee ID', isAudit: true },
    { key: 'employee_name', header: 'Employee' },
    { key: 'branch_name', header: 'Branch' },
    { key: 'transaction_count', header: 'Transactions' },
    { key: 'gross_sales', header: 'Gross Sales' },
    { key: 'hours_worked', header: 'Hours Worked' },
  ],
  INVENTORY_VALUATION: [
    { key: 'ingredient_id', header: 'Ingredient ID', isAudit: true },
    { key: 'ingredient_name', header: 'Ingredient' },
    { key: 'unit', header: 'Unit' },
    { key: 'current_stock', header: 'Current Stock' },
    { key: 'unit_cost', header: 'Unit Cost' },
    { key: 'total_value', header: 'Total Value' },
    { key: 'status', header: 'Status' },
  ],
  BRANCH_COMPARISON: [
    { key: 'branch_id', header: 'Branch ID', isAudit: true },
    { key: 'branch_name', header: 'Branch' },
    { key: 'gross_sales', header: 'Gross Sales' },
    { key: 'transaction_count', header: 'Transactions' },
    { key: 'active_shift_count', header: 'Active Shifts' },
    { key: 'low_stock_ingredient_count', header: 'Low Stock Items' },
  ],
  AUDIT_LOG: [
    { key: 'created_at', header: 'Timestamp' },
    { key: 'actor_id', header: 'Actor ID', isAudit: true },
    { key: 'actor_role', header: 'Role' },
    { key: 'action', header: 'Action' },
    { key: 'ip_address', header: 'IP Address', isAudit: true },
  ],
  // Not used for PDF export — EXPENSES is special-cased in
  // reports.service.ts's requestExport (see lib/reports/expenses-export.ts's
  // EXPENSES_EXPORT_COLUMNS/generateExpensesPdf), since it needs a Total
  // Expenses / Total Amount summary block the generic single-totals-row
  // layout doesn't render. This entry exists only so REPORT_COLUMNS stays a
  // total Record<ReportType, ...>.
  EXPENSES: [
    { key: 'incurred_at', header: 'Date' },
    { key: 'branch', header: 'Branch' },
    { key: 'expense_type', header: 'Type' },
    { key: 'current_type_name', header: 'Type Now Called' },
    { key: 'vendor_name', header: 'Vendor' },
    { key: 'amount', header: 'Amount' },
    { key: 'created_by_name', header: 'Recorded By' },
  ],
};

function formatInventoryActor(name: string | null | undefined, role: string | null | undefined) {
  if (!name) return null;
  const label = role ? (ROLE_LABELS[role as keyof typeof ROLE_LABELS] ?? role) : null;
  return label ? `${name} (${label})` : name;
}

export async function getReportRows(reportType: ReportType, filters: ReportFilters): Promise<Record<string, unknown>[]> {
  switch (reportType) {
    case 'DAILY_SALES':
      return reportsRepository.getDailySales(filters);
    case 'SHIFT_SUMMARY':
      return reportsRepository.getShiftSummary(filters);
    case 'CASH_RECONCILIATION':
      return reportsRepository.getCashReconciliation(filters);
    case 'VOID_REFUND':
      return reportsRepository.getVoidRefund(filters);
    case 'DISCOUNT_COMPLIANCE':
      return reportsRepository.getDiscountCompliance(filters);
    case 'INVENTORY_MOVEMENT':
      return (await reportsRepository.getInventoryMovement(filters)).map((row) => ({
        ...row,
        recorded_by_name: formatInventoryActor(row.recorded_by_name, row.recorded_by_role) ?? 'Not recorded',
        approved_by_name: formatInventoryActor(row.approved_by_name, row.approved_by_role),
      }));
    case 'INVENTORY_CONSUMPTION_SUMMARY':
      return reportsRepository.getInventoryConsumptionSummary(filters);
    // INVENTORY_SUMMARY has no flat-row shape (TASK 157 split it into two
    // tables) — it's special-cased in reports.service.ts's requestExport and
    // report.queue.ts's processGenerateExport instead of going through this
    // generic per-row/per-column path.
    case 'INVENTORY_SUMMARY':
      return [];
    case 'ATTENDANCE_SUMMARY':
      return reportsRepository.getAttendanceSummary(filters);
    case 'FRAUD_ALERT_SUMMARY':
      return reportsRepository.getFraudAlertSummary(filters);
    case 'PRODUCT_PERFORMANCE':
      return reportsRepository.getProductPerformance(filters);
    case 'FLAVOR_PERFORMANCE':
      return reportsRepository.getFlavorPerformance(filters);
    case 'EMPLOYEE_PERFORMANCE':
      return reportsRepository.getEmployeePerformance(filters);
    case 'INVENTORY_VALUATION':
      return reportsRepository.getInventoryValuation(filters);
    case 'BRANCH_COMPARISON':
      return reportsRepository.getBranchComparison(filters);
    case 'AUDIT_LOG':
      return reportsRepository.getAuditLog(filters);
    default:
      return [];
  }
}
