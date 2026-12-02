'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import type { PayrollReportQuery, PayrollReportRow } from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BranchCombobox } from '@/components/shared/branch-combobox';
import { ReportsSectionTabs } from '@/components/reports/reports-section-tabs';
import { useBranches } from '@/hooks/queries/use-branches';
import { useDownloadPayrollReport, usePayrollReport } from '@/hooks/queries/use-payroll';
import { formatPayrollPeriod, formatPeso, formatWorkDuration } from '@/lib/payroll-format';
import { useBranchStore } from '@/stores/branch.store';
import { PayrollEmployeeDialog } from './payroll-employee-dialog';

export function PayrollReportsPage({ scope }: { scope: 'admin' | 'supervisor' }) {
  const activeBranch = useBranchStore((state) => state.activeBranch);
  const activeBranchId = useBranchStore((state) => state.activeBranchId);
  const [branch, setBranch] = useState<string | undefined>();
  const branches = useBranches({ limit: 100 });
  const branchId = scope === 'admin' ? branch : (activeBranchId ?? undefined);
  return (
    <main className="app-section app-section-gap grid gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="app-title font-semibold">Payroll Reports</h1>
          <p className="text-muted-foreground text-sm">
            {scope === 'admin' ? 'Consolidated payroll' : (activeBranch?.name ?? 'Select a branch')}
          </p>
        </div>
        {scope === 'supervisor' && (
          <Button variant="outline" asChild>
            <Link href="/supervisor/reports/payroll">Back to Payroll</Link>
          </Button>
        )}
      </header>
      {scope === 'admin' && (
        <>
          <ReportsSectionTabs basePath="/admin/reports" />
          <div className="max-w-sm">
            <BranchCombobox
              branches={(branches.data?.branches ?? []).map(({ id, name, code }) => ({
                id,
                name,
                code,
              }))}
              value={branch}
              onChange={setBranch}
              placeholder="All branches"
            />
            {branch && (
              <Button variant="ghost" onClick={() => setBranch(undefined)}>
                Show all branches
              </Button>
            )}
          </div>
        </>
      )}
      {(scope === 'admin' || branchId) && (
        <PayrollReport key={branchId ?? 'all'} branchId={branchId} />
      )}
    </main>
  );
}

function PayrollReport({ branchId }: { branchId?: string }) {
  const [status, setStatus] = useState<PayrollReportQuery['status']>('finalized');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState<PayrollReportRow | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const input = { branch_id: branchId, status, page, from: from || undefined, to: to || undefined };
  const valid = !from || !to || from <= to;
  const query = usePayrollReport(input, valid);
  const exportCsv = useDownloadPayrollReport();
  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          Status
          <select
            className="bg-background min-h-10 rounded-md border px-2"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as PayrollReportQuery['status']);
              setPage(1);
            }}
          >
            <option value="finalized">Finalized</option>
            <option value="superseded">Superseded</option>
            <option value="draft">Draft</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          From
          <Input
            type="date"
            value={from}
            onChange={(event) => {
              setFrom(event.target.value);
              setPage(1);
            }}
          />
        </label>
        <label className="grid gap-1 text-sm">
          To
          <Input
            type="date"
            value={to}
            onChange={(event) => {
              setTo(event.target.value);
              setPage(1);
            }}
          />
        </label>
        <Button
          variant="outline"
          disabled={!valid || exportCsv.isPending || !query.data?.rows.length}
          onClick={() => exportCsv.mutate(input)}
        >
          Download CSV
        </Button>
      </div>
      {!valid && <p role="alert">Choose an end date on or after the start date.</p>}
      {valid && query.isPending && <p role="status">Loading payroll reports...</p>}
      {query.isError && <p role="alert">{query.error.message}</p>}
      {query.data && (
        <div className="grid gap-2">
          {query.data.finalized_total !== null && (
            <p className="text-sm">
              Finalized total · <strong>{formatPeso(query.data.finalized_total)}</strong>
            </p>
          )}
          {status === 'draft' && (
            <p className="text-sm">Draft calculations are available in employee review.</p>
          )}
          {query.data.rows.length === 0 ? (
            <p>No payroll matched these filters.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[64rem] text-left text-sm">
                <thead className="bg-muted/40 border-b">
                  <tr>
                    {[
                      'Employee',
                      'Branch',
                      'Period',
                      'Regular',
                      'Approved OT',
                      'Rest-day pay',
                      'Night differential',
                      'Adjustments',
                      'Total computed pay',
                      'Status',
                    ].map((heading) => (
                      <th className="p-3" key={heading}>
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {query.data.rows.map((row) => {
                    const { run, employee } = row;
                    const regular = employee
                      ? employee.rate_lines.reduce((sum, line) => sum + line.payable_ms, 0)
                      : null;
                    const overtime = employee?.overtime_lines?.reduce(
                      (sum, line) => sum + line.payable_ms,
                      0,
                    );
                    const name = employee?.name ?? row.employee_name ?? 'Cutoff payroll';
                    return (
                      <tr
                        className="border-b last:border-0"
                        key={run.id + (employee?.employee_id ?? '')}
                      >
                        <td className="p-3">
                          <button
                            className="text-left font-medium underline underline-offset-4"
                            onClick={(event) => {
                              opener.current = event.currentTarget;
                              setSelection(row);
                            }}
                          >
                            {name}
                          </button>
                        </td>
                        <td className="p-3">{row.branch_name}</td>
                        <td className="p-3">
                          {formatPayrollPeriod(run.period_start, run.period_end)}
                        </td>
                        <td className="p-3">
                          {regular === null
                            ? '–'
                            : formatWorkDuration(regular) + ' · ' + formatPeso(employee?.basic_pay)}
                        </td>
                        <td className="p-3">
                          {overtime === undefined
                            ? '–'
                            : formatWorkDuration(overtime) +
                              ' · ' +
                              formatPeso(employee?.overtime_pay)}
                        </td>
                        <td className="p-3">{formatPeso(employee?.rest_day_pay)}</td>
                        <td className="p-3">{formatPeso(employee?.night_pay)}</td>
                        <td className="p-3">
                          {employee
                            ? '+' +
                              formatPeso(employee.earnings_adjustments) +
                              ' / −' +
                              formatPeso(employee.deductions)
                            : '–'}
                        </td>
                        <td className="p-3">{formatPeso(employee?.calculated_total)}</td>
                        <td className="p-3 capitalize">{run.status}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {(query.data?.has_more || page > 1) && (
        <div className="flex gap-2">
          <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button
            variant="outline"
            disabled={!query.data?.has_more}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      )}
      {selection && (
        <PayrollEmployeeDialog
          readOnly
          branchId={selection.run.branch_id}
          runId={selection.run.id}
          employeeId={selection.employee?.employee_id ?? selection.run.employee_id ?? null}
          opener={opener}
          onClose={() => setSelection(null)}
        />
      )}
    </section>
  );
}
