'use client';

import type { PayrollEmployeeResult, PayrollRunDetail } from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { usePayrollExport } from '@/hooks/queries/use-payroll';
import {
  formatPayrollDateTime,
  formatPayrollPeriod,
  formatPeso,
  formatWorkDuration,
} from '@/lib/payroll-format';

export function DownloadPayslip({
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
      variant="outline"
      disabled={exporter.isPending}
      onClick={() => exporter.mutate({ format: 'pdf', employeeId })}
    >
      {exporter.isPending ? 'Generating PDF...' : exporter.isError ? 'Retry PDF' : 'Download PDF'}
    </Button>
  );
}

export function PayrollPayslip({
  detail,
  employee,
  compact,
}: {
  detail: PayrollRunDetail;
  employee: PayrollEmployeeResult;
  compact?: boolean;
}) {
  return (
    <article id={compact ? undefined : 'payroll-print-area'} className="grid gap-4 text-sm">
      {!compact && (
        <header className="grid gap-1 border-b pb-3">
          <h2 className="text-xl font-semibold">Payslip</h2>
          <p className="break-all">
            Payslip number {detail.employee_id ? detail.id : detail.id + '/' + employee.employee_id}
          </p>
          <p>
            {employee.name}
            {employee.employee_code && ' · ' + employee.employee_code}
          </p>
          <p>
            {detail.branch_name} · {formatPayrollPeriod(detail.period_start, detail.period_end)}
          </p>
          <p>
            {detail.status === 'superseded' ? 'Superseded' : 'Finalized'} by{' '}
            {detail.finalized_by_name} ·{' '}
            {formatPayrollDateTime(detail.finalized_at, detail.policy?.timezone)}
          </p>
          <p>{detail.paid_at ? 'Marked paid' : 'Not marked paid'}</p>
        </header>
      )}
      <dl className="grid gap-2">
        {employee.rate_lines.map((line) => (
          <div className="flex justify-between gap-3" key={line.rate_id}>
            <dt>
              Regular · {formatWorkDuration(line.payable_ms)} × {formatPeso(line.hourly_rate)}/h
            </dt>
            <dd>{formatPeso(line.amount)}</dd>
          </div>
        ))}
        {employee.overtime_lines?.map((line) => (
          <div className="flex justify-between gap-3" key={line.rate_id}>
            <dt>
              Approved OT · {formatWorkDuration(line.payable_ms)} × {formatPeso(line.hourly_rate)}/h
            </dt>
            <dd>{formatPeso(line.amount)}</dd>
          </div>
        ))}
        {employee.rest_day_pay !== undefined && (
          <div className="flex justify-between gap-3">
            <dt>Rest-day premium</dt>
            <dd>{formatPeso(employee.rest_day_pay)}</dd>
          </div>
        )}
        {employee.night_pay !== undefined && (
          <div className="flex justify-between gap-3">
            <dt>Night differential</dt>
            <dd>{formatPeso(employee.night_pay)}</dd>
          </div>
        )}
        {employee.adjustments
          .filter((item) => !item.voided_at)
          .map((item) => (
            <div className="flex justify-between gap-3" key={item.id}>
              <dt className="break-words">
                {item.kind === 'earning' ? 'Earning' : 'Deduction'} · {item.reason}
              </dt>
              <dd>
                {item.kind === 'deduction' ? '−' : '+'}
                {formatPeso(item.amount)}
              </dd>
            </div>
          ))}
        <div className="flex justify-between gap-3 border-t pt-2 font-semibold">
          <dt>Total computed pay</dt>
          <dd>
            {compact && !detail.can_finalize
              ? 'Needs review'
              : formatPeso(employee.calculated_total)}
          </dd>
        </div>
      </dl>
      {!compact && <p className="text-xs">Excluded items · {detail.exclusions.join(', ')}</p>}
    </article>
  );
}
