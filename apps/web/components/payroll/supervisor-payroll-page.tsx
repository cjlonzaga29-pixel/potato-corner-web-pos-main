'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { PayrollRosterQuery, PayrollRosterRow } from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { useBranchStore } from '@/stores/branch.store';
import {
  useCreatePayrollRun,
  usePayrollExport,
  usePayrollPeriods,
  usePayrollRoster,
  usePayRates,
} from '@/hooks/queries/use-payroll';
import { formatPayrollPeriod, formatPeso, formatWorkDuration } from '@/lib/payroll-format';
import { PayrollRateDialog } from './payroll-rate-dialog';
import { PayrollSettingsPanel } from './payroll-settings-panel';
import { PayrollEmployeeDialog } from './payroll-employee-dialog';

type Selection = { employeeId: string; runId: string; print?: boolean };

export function SupervisorPayrollPage() {
  const branchId = useBranchStore((state) => state.activeBranchId);
  const branchName = useBranchStore((state) => state.activeBranch?.name);
  const [settings, setSettings] = useState(false);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'settings') setSettings(true);
  }, []);
  return (
    <main className="app-section app-section-gap grid gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="app-title font-semibold">{settings ? 'Payroll Settings' : 'Payroll'}</h1>
          <p className="text-muted-foreground text-sm">{branchName ?? 'Select a branch'}</p>
        </div>
        {!settings && (
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <Link href="/supervisor/reports/payroll/snapshots">Payroll Reports</Link>
            </Button>
            <Button variant="outline" disabled={!branchId} onClick={() => setSettings(true)}>
              Payroll Settings
            </Button>
          </div>
        )}
      </header>
      {branchId &&
        (settings ? (
          <PayrollSettingsPanel
            key={branchId}
            branchId={branchId}
            effectivePolicy
            onDone={() => setSettings(false)}
          />
        ) : (
          <PayrollRoster key={branchId} branchId={branchId} onConfigure={() => setSettings(true)} />
        ))}
    </main>
  );
}

const periodKey = (period: { period_start: string; period_end: string }) =>
  period.period_start + '/' + period.period_end;

function PayrollRoster({ branchId, onConfigure }: { branchId: string; onConfigure: () => void }) {
  const periods = usePayrollPeriods(branchId);
  const [selectedPeriod, setSelectedPeriod] = useState('');
  const [status, setStatus] = useState<PayrollRosterQuery['status']>('active');
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [rateEmployee, setRateEmployee] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const create = useCreatePayrollRun(branchId);
  const rates = usePayRates(rateEmployee ? branchId : null);
  const options = periods.data?.periods ?? [];
  const period = options.find((entry) => periodKey(entry) === selectedPeriod) ?? options[0];
  const query = usePayrollRoster(
    branchId,
    period
      ? { period_start: period.period_start, period_end: period.period_end, status, page }
      : null,
  );
  const rate =
    rates.data?.employees.find((employee) => employee.employee_id === rateEmployee) ?? null;

  function review(row: PayrollRosterRow, button: HTMLElement, print?: boolean) {
    if (!period) return;
    opener.current = button;
    if (row.run_id) {
      setSelection({ employeeId: row.employee_id, runId: row.run_id, print });
      return;
    }
    create.mutate(
      {
        employee_id: row.employee_id,
        period_start: period.period_start,
        period_end: period.period_end,
      },
      { onSuccess: (run) => setSelection({ employeeId: row.employee_id, runId: run.id }) },
    );
  }

  if (periods.isPending) return <p role="status">Loading pay periods...</p>;
  if (periods.isError) return <p role="alert">{periods.error.message}</p>;
  if (!period)
    return <p>Set up an effective cutoff in Payroll Settings to start reviewing payroll.</p>;
  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap gap-4">
        <label className="grid gap-1 text-sm">
          Pay period
          <select
            className="bg-background min-h-10 rounded-md border px-2"
            value={periodKey(period)}
            disabled={create.isPending}
            onChange={(event) => {
              setSelectedPeriod(event.target.value);
              setPage(1);
            }}
          >
            {options.map((entry) => (
              <option value={periodKey(entry)} key={periodKey(entry)}>
                {formatPayrollPeriod(entry.period_start, entry.period_end)}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Employees
          <select
            className="bg-background min-h-10 rounded-md border px-2"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as PayrollRosterQuery['status']);
              setPage(1);
            }}
          >
            <option value="active">Active</option>
            <option value="all">All</option>
            <option value="inactive">Inactive</option>
            <option value="deleted">Deleted with records</option>
          </select>
        </label>
      </div>
      {query.isPending && <p role="status">Loading employees...</p>}
      {query.isError && <p role="alert">{query.error.message}</p>}
      {query.data &&
        (query.data.rows.length === 0 ? (
          <p>No employees matched this filter.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[54rem] text-left text-sm">
              <thead className="bg-muted/40 border-b">
                <tr>
                  {[
                    'Employee',
                    'Period',
                    'Worked',
                    'Regular',
                    'OT',
                    'Total computed pay',
                    'Status',
                    'Actions',
                  ].map((label) => (
                    <th className="p-3 font-medium" key={label}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {query.data.rows.map((row) => (
                  <tr key={row.employee_id} className="border-b last:border-b-0">
                    <td className="p-3">
                      <button
                        className="text-left font-medium underline underline-offset-4"
                        disabled={create.isPending}
                        onClick={(event) => review(row, event.currentTarget)}
                      >
                        {row.name}
                      </button>
                    </td>
                    <td className="p-3">
                      {formatPayrollPeriod(period.period_start, period.period_end)}
                    </td>
                    {[row.worked_ms, row.regular_ms, row.overtime_ms].map((ms, index) => (
                      <td className="p-3 tabular-nums" key={index}>
                        {ms === null ? '–' : formatWorkDuration(ms)}
                      </td>
                    ))}
                    <td className="p-3 tabular-nums">{formatPeso(row.calculated_total)}</td>
                    <td className="p-3">
                      {row.status === 'finalized'
                        ? 'Finalized'
                        : row.needs_review
                          ? 'Needs review'
                          : row.has_attendance
                            ? 'Draft'
                            : 'No attendance'}
                    </td>
                    <td className="p-3">
                      <div className="flex flex-wrap gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={create.isPending}
                          onClick={(event) => review(row, event.currentTarget)}
                        >
                          {row.status === 'finalized' ? 'View Payslip' : 'Review'}
                        </Button>
                        {row.status === 'finalized' && row.run_id && (
                          <>
                            <DownloadRow
                              branchId={branchId}
                              runId={row.run_id}
                              employeeId={row.employee_id}
                            />
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={(event) => review(row, event.currentTarget, true)}
                            >
                              Print
                            </Button>
                          </>
                        )}
                        {row.revision_run_id && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={(event) => {
                              if (!row.revision_run_id) return;
                              opener.current = event.currentTarget;
                              setSelection({
                                employeeId: row.employee_id,
                                runId: row.revision_run_id,
                              });
                            }}
                          >
                            Review revision
                          </Button>
                        )}
                        {row.account_status !== 'deleted' && (
                          <>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setRateEmployee(row.employee_id)}
                            >
                              Edit Pay Rate
                            </Button>
                            <Button size="sm" variant="ghost" asChild>
                              <Link href={'/supervisor/employees/' + row.employee_id}>
                                View Employee Profile
                              </Link>
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      {(page > 1 || query.data?.has_more) && (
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
      {rateEmployee && !rate && (
        <div role="status" className="flex gap-2">
          <span>
            {rates.isPending
              ? 'Loading pay rates...'
              : (rates.error?.message ?? 'Open Payroll Settings to manage rates.')}
          </span>
          {!rates.isPending && (
            <Button
              variant="outline"
              onClick={() => {
                setRateEmployee(null);
                onConfigure();
              }}
            >
              Open Payroll Settings
            </Button>
          )}
          <Button variant="ghost" onClick={() => setRateEmployee(null)}>
            Close
          </Button>
        </div>
      )}
      {rate && (
        <PayrollRateDialog
          key={rate.employee_id}
          branchId={branchId}
          employee={rate}
          today={rates.data?.today ?? null}
          onOpenChange={(open) => {
            if (!open) setRateEmployee(null);
          }}
        />
      )}
      {selection && (
        <PayrollEmployeeDialog
          key={selection.runId}
          branchId={branchId}
          runId={selection.runId}
          employeeId={selection.employeeId}
          autoPrint={selection.print}
          onClose={() => setSelection(null)}
          opener={opener}
          onRevision={(runId) => setSelection({ employeeId: selection.employeeId, runId })}
        />
      )}
    </section>
  );
}

function DownloadRow({
  branchId,
  runId,
  employeeId,
}: {
  branchId: string;
  runId: string;
  employeeId: string;
}) {
  const exporter = usePayrollExport(branchId, runId);
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={exporter.isPending}
      onClick={() => exporter.mutate({ format: 'pdf', employeeId })}
    >
      Download PDF
    </Button>
  );
}
