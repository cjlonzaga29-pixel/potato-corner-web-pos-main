'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import type {
  PayrollDayResult,
  PayrollEmployeeResult,
  PayrollRunDetail,
  PayrollShiftDetail,
} from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { usePayrollRun, usePayrollRunAction } from '@/hooks/queries/use-payroll';
import { formatPayrollDate, formatPayrollPeriod, formatWorkDuration } from '@/lib/payroll-format';
import { PayrollFinalizeDialog } from './payroll-finalize-dialog';
import { PayrollEmployeeDrilldown } from './payroll-employee-drilldown';
import { PayrollReasonDialog } from './payroll-reason-dialog';
import { DownloadPayslip, PayrollPayslip } from './payroll-payslip';
import { PayrollDayDialog } from './payroll-day-dialog';
import { PayrollRestRequests } from './payroll-rest-requests';

export interface PayrollEmployeeDialogProps {
  branchId: string;
  runId: string;
  employeeId: string | null;
  onClose: () => void;
  opener: RefObject<HTMLElement | null>;
  autoPrint?: boolean;
  readOnly?: boolean;
  onRevision?: (runId: string) => void;
}

export function PayrollEmployeeDialog({
  branchId,
  runId,
  employeeId,
  onClose,
  opener,
  autoPrint,
  readOnly,
  onRevision,
}: PayrollEmployeeDialogProps) {
  const run = usePayrollRun(branchId, runId, employeeId);
  const revise = usePayrollRunAction(branchId, runId, 'revise', 'Revision draft created');
  const markPaid = usePayrollRunAction(branchId, runId, 'mark-paid', 'Marked as paid');
  const [dialog, setDialog] = useState<'finalize' | 'revise' | 'paid' | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const dayOpener = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(true);
  const detail = run.data?.branch_id === branchId ? run.data : undefined;
  const employee =
    detail?.employees.find((entry) => entry.employee_id === employeeId) ?? detail?.employees[0];
  const snapshot = detail?.basis === 'finalized_snapshot';
  const editable = !readOnly && detail?.status === 'draft' && Boolean(detail.employee_id);
  const canRevise =
    !readOnly &&
    detail?.status === 'finalized' &&
    Boolean(detail.employee_id) &&
    Boolean(onRevision);

  function restoreFocus(event: Event) {
    event.preventDefault();
    opener.current?.focus();
    onClose();
  }

  useEffect(() => {
    if (!autoPrint || !snapshot || !employee) return;
    const timer = window.setTimeout(() => window.print(), 200);
    return () => window.clearTimeout(timer);
  }, [autoPrint, snapshot, employee]);

  return (
    <>
      <Dialog open={visible} onOpenChange={setVisible}>
        <DialogContent
          size="wide"
          onCloseAutoFocus={restoreFocus}
          className={snapshot ? 'payroll-print-dialog' : undefined}
        >
          <DialogHeader className="print:hidden">
            <DialogTitle>
              {snapshot ? 'Payslip' : (employee?.name ?? 'Employee payroll')}
            </DialogTitle>
            <DialogDescription>
              {detail
                ? formatPayrollPeriod(detail.period_start, detail.period_end) +
                  ' · ' +
                  detail.branch_name
                : 'Selected payroll period'}
            </DialogDescription>
          </DialogHeader>
          {run.isPending && <p role="status">Loading payroll...</p>}
          {run.isError && <p role="alert">{run.error.message}</p>}
          {detail && snapshot && employee && <PayrollPayslip detail={detail} employee={employee} />}
          {detail && !snapshot && (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_17rem]">
              <div className="min-w-0 space-y-4">
                <PayrollCalendar
                  detail={detail}
                  employee={employee}
                  onDay={(key, button) => {
                    dayOpener.current = button;
                    setDate(key);
                  }}
                />
                {detail.issues.length > 0 && (
                  <ul
                    className="list-disc space-y-1 pl-5 text-sm"
                    aria-label="Payroll review items"
                  >
                    {detail.issues
                      .filter((issue) => issue.severity !== 'info' && !issue.resolution)
                      .map((issue) => (
                        <li key={issue.key}>{issue.message}</li>
                      ))}
                  </ul>
                )}
                {editable && employee && (
                  <PayrollRestRequests detail={detail} employee={employee} />
                )}
                {employee && (
                  <details className="rounded-lg border p-3">
                    <summary className="cursor-pointer text-sm font-medium">
                      Payroll adjustments and shifts
                    </summary>
                    <div className="mt-3">
                      <PayrollEmployeeDrilldown
                        branchId={branchId}
                        runId={runId}
                        employee={employee}
                        issues={detail.issues}
                        timeZone={detail.policy?.timezone}
                        editable={editable}
                      />
                    </div>
                  </details>
                )}
              </div>
              <aside className="h-fit rounded-lg border p-3">
                <h3 className="mb-2 font-semibold">Pay calculation</h3>
                {employee ? (
                  <PayrollPayslip detail={detail} employee={employee} compact />
                ) : (
                  <p className="text-sm">No attendance for this cutoff.</p>
                )}
              </aside>
            </div>
          )}
          <DialogFooter className="print:hidden">
            <Button variant="outline" onClick={() => setVisible(false)}>
              {snapshot ? 'Done' : 'Close'}
            </Button>
            {editable && (
              <Button disabled={!detail.can_finalize} onClick={() => setDialog('finalize')}>
                Finalize &amp; Create Payslip
              </Button>
            )}
            {snapshot && employee && (
              <DownloadPayslip
                branchId={branchId}
                runId={runId}
                employeeId={employee.employee_id}
              />
            )}
            {snapshot && employee && (
              <Button variant="outline" onClick={() => window.print()}>
                Print
              </Button>
            )}
            {canRevise && (
              <Button variant="outline" onClick={() => setDialog('revise')}>
                Start revision
              </Button>
            )}
            {canRevise && !detail.paid_at && (
              <Button variant="outline" onClick={() => setDialog('paid')}>
                Mark as paid
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {detail && editable && (
        <PayrollFinalizeDialog
          branchId={branchId}
          detail={detail}
          open={dialog === 'finalize'}
          onOpenChange={(open) => setDialog(open ? 'finalize' : null)}
        />
      )}
      {detail && date && (
        <PayrollDayDialog
          key={date}
          date={date}
          detail={detail}
          employee={employee}
          editable={editable}
          onClose={() => {
            setDate(null);
            dayOpener.current?.focus();
          }}
        />
      )}
      <PayrollReasonDialog
        open={dialog === 'revise'}
        onOpenChange={(open) => setDialog(open ? 'revise' : null)}
        title="Start a revision"
        description="The current payslip remains in force until the revision is finalized."
        confirmLabel="Create revision draft"
        isPending={revise.isPending}
        onConfirm={(reason) =>
          revise.mutate(
            { reason },
            {
              onSuccess: (newRun) => {
                setDialog(null);
                onRevision?.(newRun.id);
              },
            },
          )
        }
      />
      <PayrollReasonDialog
        open={dialog === 'paid'}
        onOpenChange={(open) => setDialog(open ? 'paid' : null)}
        title="Mark as paid"
        description="Record a payment already made outside this system."
        fieldLabel="Payment reference (optional)"
        required={false}
        confirmLabel="Mark as paid"
        isPending={markPaid.isPending}
        onConfirm={(reference) =>
          markPaid.mutate(
            { paid_reference: reference || undefined },
            { onSuccess: () => setDialog(null) },
          )
        }
      />
    </>
  );
}

function utcDate(date: string) {
  return new Date(date + 'T00:00:00.000Z');
}

function plus(date: Date, days: number) {
  return new Date(date.getTime() + days * 86_400_000);
}

function totals(days: PayrollDayResult[]) {
  const sum = {
    worked: days.reduce((value, day) => value + day.worked_ms, 0),
    regular: days.reduce((value, day) => value + day.regular_ms, 0),
    overtime: days.reduce((value, day) => value + day.overtime_ms, 0),
  };
  return [
    formatWorkDuration(sum.worked) + ' worked',
    formatWorkDuration(sum.regular) + ' regular',
    formatWorkDuration(sum.overtime) + ' OT',
  ].join(' · ');
}

export function PayrollCalendar({
  detail,
  employee,
  onDay,
}: {
  detail: PayrollRunDetail;
  employee?: PayrollEmployeeResult;
  onDay: (date: string, button: HTMLButtonElement) => void;
}) {
  const start = utcDate(detail.period_start);
  const end = utcDate(detail.period_end);
  const firstMonday = plus(start, -((start.getUTCDay() + 6) % 7));
  const dates = new Map(employee?.days?.map((day) => [day.date, day]) ?? []);
  const shifts = new Map<string, PayrollShiftDetail[]>();
  for (const shift of employee?.shifts ?? []) {
    const group = shifts.get(shift.business_date) ?? [];
    group.push(shift);
    shifts.set(shift.business_date, group);
  }

  const weeks = [];
  for (let monday = firstMonday; monday <= end; monday = plus(monday, 7)) {
    const weekDates = Array.from({ length: 7 }, (_, index) => plus(monday, index));
    const weekDays = weekDates.flatMap((day) => {
      const result = dates.get(day.toISOString().slice(0, 10));
      return result ? [result] : [];
    });
    weeks.push(
      <section key={monday.toISOString()} className="space-y-2">
        <h3 className="text-sm font-semibold">
          Week of {formatPayrollDate(monday.toISOString().slice(0, 10))}
        </h3>
        <div className="grid gap-1 md:grid-cols-7">
          {weekDates.map((day, index) => {
            const key = day.toISOString().slice(0, 10);
            const title =
              ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][index] + ' ' + day.getUTCDate();
            if (day < start || day > end)
              return (
                <div
                  aria-disabled="true"
                  key={key}
                  className="text-muted-foreground hidden rounded-md border border-dashed p-2 text-xs md:block"
                >
                  {title}
                  <br />
                  Outside cutoff
                </div>
              );
            const result = dates.get(key);
            const recorded = shifts.has(key);
            const issues = detail.issues.filter(
              (issue) =>
                issue.business_date === key &&
                issue.severity !== 'info' &&
                (!issue.resolution || issue.decision === 'reject'),
            );
            return (
              <button
                key={key}
                type="button"
                onClick={(event) => onDay(key, event.currentTarget)}
                aria-label={formatPayrollDate(key)}
                className="hover:bg-muted/60 focus-visible:outline-ring grid content-start gap-1 rounded-md border p-2 text-left text-xs focus-visible:outline focus-visible:outline-2"
              >
                <strong>{title}</strong>
                {result?.rest_day && <span>Rest Day</span>}
                {!recorded && <span className="text-muted-foreground">No attendance</span>}
                {recorded && result && (
                  <>
                    <span>{formatWorkDuration(result.worked_ms)} worked</span>
                    <span>{formatWorkDuration(result.regular_ms)} regular</span>
                    <span>
                      {formatWorkDuration(result.overtime_ms)} OT
                      {result.overtime_status
                        ? ' · ' +
                          (result.overtime_status === 'approve'
                            ? 'Approved'
                            : result.overtime_status === 'reject'
                              ? 'Rejected'
                              : 'Pending')
                        : ''}
                    </span>
                  </>
                )}
                {recorded && !result && <span>Attendance recorded</span>}
                {issues.length > 0 && (
                  <span className="text-destructive font-medium">
                    {issues.some((issue) => issue.code === 'REST_DAY_WORK')
                      ? 'Worked on Rest Day — Needs review'
                      : 'Needs review'}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <p className="text-muted-foreground text-xs">{totals(weekDays)}</p>
      </section>,
    );
  }

  return (
    <div className="grid gap-4">
      {weeks}
      <p className="border-t pt-2 text-sm font-semibold">
        Period total · {totals([...dates.values()])}
      </p>
    </div>
  );
}
