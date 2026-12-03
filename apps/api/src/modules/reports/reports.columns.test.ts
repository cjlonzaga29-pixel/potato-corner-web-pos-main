// apps/api/src/modules/reports/reports.columns.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { InventoryMovementReportRow } from '@potato-corner/shared';
import { generateCsv } from '../../lib/reports/csv.js';

vi.mock('./reports.repository.js', () => ({
  reportsRepository: {
    getDailySales: vi.fn().mockResolvedValue([{ report_date: '2026-07-01' }]),
    getShiftSummary: vi.fn().mockResolvedValue([]),
    getCashReconciliation: vi.fn().mockResolvedValue([]),
    getVoidRefund: vi.fn().mockResolvedValue([]),
    getDiscountCompliance: vi.fn().mockResolvedValue([]),
    getInventoryMovement: vi.fn().mockResolvedValue([]),
    getInventoryConsumptionSummary: vi.fn().mockResolvedValue([]),
    getInventorySummary: vi.fn().mockResolvedValue([]),
    getAttendanceSummary: vi.fn().mockResolvedValue([]),
    getFraudAlertSummary: vi.fn().mockResolvedValue([]),
    getProductPerformance: vi.fn().mockResolvedValue([]),
    getFlavorPerformance: vi.fn().mockResolvedValue([]),
    getEmployeePerformance: vi.fn().mockResolvedValue([]),
    getInventoryValuation: vi.fn().mockResolvedValue([]),
    getBranchComparison: vi.fn().mockResolvedValue([]),
  },
}));

const { reportsRepository } = await import('./reports.repository.js');
const { getReportRows, REPORT_COLUMNS, DAILY_SALES_TRANSACTION_COLUMNS, DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS } = await import('./reports.columns.js');

beforeEach(() => vi.clearAllMocks());

describe('getReportRows', () => {
  it('dispatches DAILY_SALES to reportsRepository.getDailySales', async () => {
    const rows = await getReportRows('DAILY_SALES', { page: 1, limit: 25 });
    expect(reportsRepository.getDailySales).toHaveBeenCalledWith({ page: 1, limit: 25 });
    expect(rows).toEqual([{ report_date: '2026-07-01' }]);
  });

  it('dispatches BRANCH_COMPARISON to reportsRepository.getBranchComparison', async () => {
    await getReportRows('BRANCH_COMPARISON', { page: 1, limit: 25 });
    expect(reportsRepository.getBranchComparison).toHaveBeenCalled();
  });

  it('exports distinct movement labels while retaining ledger values and codes', async () => {
    const types = [
      ['RECEIVING', null, 'Delivery', 20],
      ['TRANSFER_OUT', 'transfer', 'Transfer Out', -5],
      ['TRANSFER_IN', 'transfer', 'Transfer In', 5],
      ['WASTE', null, 'Waste', -2],
      ['ADJUSTMENT_OUT', null, 'Adjustment (Out)', -1],
      ['SALE', 'transaction', 'Sales Usage', -3],
      ['ADJUSTMENT_OUT', 'extra_supply_issue', 'Extra Supplies Usage', -4],
    ] as const;
    const ledger: InventoryMovementReportRow[] = types.map(([movement_type, reference_type, , quantity_change], index) => ({
      movement_id: String(index),
      branch_id: 'test-branch',
      branch_name: 'Test Branch',
      ingredient_id: 'test-item',
      ingredient_name: 'Test Fries',
      unit: 'kg',
      movement_type,
      reference_type,
      reference_id: null,
      quantity_before: 50,
      quantity_change,
      quantity_after: 50 + quantity_change,
      notes: null,
      recorded_by_name: 'Test Operator',
      responsible_user_name: null,
      unit_cost: 10,
      total_cost: quantity_change * 10,
      proof_available: 'No',
      created_at: '2026-12-03T00:00:00Z',
    }));
    vi.mocked(reportsRepository.getInventoryMovement).mockResolvedValueOnce(ledger);

    const rows = await getReportRows('INVENTORY_MOVEMENT', { page: 1, limit: 25 });
    const [header, ...data] = generateCsv(rows, REPORT_COLUMNS.INVENTORY_MOVEMENT).toString('utf8').split('\n');
    expect(header).toBe('Branch,Particulars,Unit,Movement,Balance Before,Quantity Change,Balance After,Unit Cost,Total Cost,Performed By,Responsible Staff,Proof Available,Date,_Movement ID,_Movement Code,_Reference Type,_Reference ID,_Notes');
    expect(data).toEqual(types.map(([code, reference, label, change], index) =>
      `Test Branch,Test Fries,kg,${label},50,${change},${50 + change},10,${change * 10},Test Operator,,No,2026-12-03T00:00:00Z,${index},${code},${reference ?? ''},,`,
    ));
    expect(ledger.map((row) => row.movement_type)).toEqual(types.map(([code]) => code));
  });
});

describe('REPORT_COLUMNS', () => {
  it('defines a non-empty column list for every one of the 13 report types', () => {
    const types = [
      'DAILY_SALES', 'SHIFT_SUMMARY', 'CASH_RECONCILIATION', 'VOID_REFUND', 'DISCOUNT_COMPLIANCE',
      'INVENTORY_MOVEMENT', 'ATTENDANCE_SUMMARY', 'FRAUD_ALERT_SUMMARY', 'PRODUCT_PERFORMANCE',
      'FLAVOR_PERFORMANCE', 'EMPLOYEE_PERFORMANCE', 'INVENTORY_VALUATION', 'BRANCH_COMPARISON',
    ] as const;
    for (const type of types) {
      expect(REPORT_COLUMNS[type].length).toBeGreaterThan(0);
    }
  });
});

// Task 209.5 — DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS is a separate array
// from DAILY_SALES_TRANSACTION_COLUMNS so the Daily Sales tab's own export
// is never affected by adding the Proof Available column.
describe('DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS', () => {
  it('includes a Yes/No Proof Available column, never the raw storage key or a signed URL', () => {
    const keys = DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS.map((c) => c.key);
    expect(keys).toContain('discount_proof_available');
    expect(keys).not.toContain('discount_proof_key');
    expect(keys).not.toContain('discount_proof_url');
    const proofColumn = DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS.find((c) => c.key === 'discount_proof_available');
    expect(proofColumn?.header).toBe('Proof Available');
  });

  it('is a distinct array from DAILY_SALES_TRANSACTION_COLUMNS, so Daily Sales export columns are unchanged', () => {
    expect(DISCOUNT_COMPLIANCE_TRANSACTION_COLUMNS).not.toBe(DAILY_SALES_TRANSACTION_COLUMNS);
    expect(DAILY_SALES_TRANSACTION_COLUMNS.map((c) => c.key)).not.toContain('discount_proof_available');
  });
});
