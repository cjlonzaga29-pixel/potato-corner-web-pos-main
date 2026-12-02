'use client';

import { useState } from 'react';
import type { PayrollEmployeeResult, PayrollRunDetail } from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  useCreateRestRequest,
  useDecideRestRequest,
  usePayrollRestRequests,
  usePayRates,
} from '@/hooks/queries/use-payroll';
import { formatPayrollDate, formatPayrollDateTime } from '@/lib/payroll-format';
import { PayrollReasonDialog } from './payroll-reason-dialog';

export function PayrollRestRequests({
  detail,
  employee,
}: {
  detail: PayrollRunDetail;
  employee: PayrollEmployeeResult;
}) {
  const branchId = detail.branch_id;
  const query = usePayrollRestRequests(branchId, detail.period_start, detail.period_end, true);
  const create = useCreateRestRequest(branchId);
  const decide = useDecideRestRequest(branchId);
  const [mode, setMode] = useState<'swap' | 'exception' | 'exchange'>('swap');
  const [original, setOriginal] = useState('');
  const [replacement, setReplacement] = useState('');
  const [otherId, setOtherId] = useState('');
  const [exceptionRest, setExceptionRest] = useState(true);
  const [reason, setReason] = useState('');
  const [decision, setDecision] = useState<{ id: string; decision: 'approve' | 'reject' } | null>(
    null,
  );
  const staff = usePayRates(mode === 'exchange' ? branchId : null);
  const employeeId = employee.employee_id;
  const requests =
    query.data?.filter((item) =>
      item.changes.some((change) => change.employee_id === employeeId),
    ) ?? [];
  const names = new Map(staff.data?.employees.map((person) => [person.employee_id, person.name]));
  names.set(employeeId, employee.name);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const changes = [
      { employee_id: employeeId, date: original, rest_day: mode === 'exception' && exceptionRest },
    ];
    if (mode !== 'exception')
      changes.push({ employee_id: employeeId, date: replacement, rest_day: true });
    if (mode === 'exchange')
      changes.push(
        { employee_id: otherId, date: original, rest_day: true },
        { employee_id: otherId, date: replacement, rest_day: false },
      );
    create.mutate(
      { changes, reason: reason.trim() },
      {
        onSuccess: () => {
          setReason('');
          setOriginal('');
          setReplacement('');
        },
      },
    );
  }

  return (
    <details className="rounded-lg border p-3">
      <summary className="cursor-pointer text-sm font-medium">
        Rest-day change requests {requests.length > 0 && '(' + requests.length + ')'}
      </summary>
      <div className="mt-3 grid gap-3">
        {query.isError && (
          <p role="alert" className="text-sm">
            {query.error.message}
          </p>
        )}
        {requests.map((request) => (
          <div className="grid gap-1 rounded-md border p-3 text-sm" key={request.id}>
            <strong>
              {request.decision === 'approve'
                ? 'Approved'
                : request.decision === 'reject'
                  ? 'Rejected'
                  : 'Pending'}{' '}
              · {request.reason}
            </strong>
            {request.changes.map((change) => (
              <p key={change.employee_id + change.date}>
                {names.get(change.employee_id) ?? change.employee_id} ·{' '}
                {formatPayrollDate(change.date)} · {change.original_rest_day ? 'Rest' : 'Work'} to{' '}
                {change.rest_day ? 'Rest' : 'Work'}
              </p>
            ))}
            <p className="text-muted-foreground">
              Recorded {formatPayrollDateTime(request.requested_at, detail.policy?.timezone)}
            </p>
            {request.decided_at && (
              <p className="text-muted-foreground">
                Decided {formatPayrollDateTime(request.decided_at, detail.policy?.timezone)} ·{' '}
                {request.decision_reason}
              </p>
            )}
            {!request.decision && (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDecision({ id: request.id, decision: 'approve' })}
                >
                  Approve change
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDecision({ id: request.id, decision: 'reject' })}
                >
                  Reject change
                </Button>
              </div>
            )}
          </div>
        ))}
        <form className="grid gap-2" onSubmit={submit}>
          <label className="grid gap-1 text-sm">
            Change type
            <select
              className="bg-background min-h-10 rounded-md border px-2"
              value={mode}
              onChange={(event) => setMode(event.target.value as typeof mode)}
            >
              <option value="swap">Move this employee&apos;s rest day</option>
              <option value="exception">Add a one-day exception</option>
              <option value="exchange">Exchange two employees&apos; rest days</option>
            </select>
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1 text-sm">
              {mode === 'exception' ? 'Exception date' : 'Original rest day'}
              <Input
                type="date"
                required
                value={original}
                onChange={(event) => setOriginal(event.target.value)}
              />
            </label>
            {mode !== 'exception' && (
              <label className="grid gap-1 text-sm">
                Replacement rest day
                <Input
                  type="date"
                  required
                  value={replacement}
                  onChange={(event) => setReplacement(event.target.value)}
                />
              </label>
            )}
            {mode === 'exception' && (
              <label className="grid gap-1 text-sm">
                New schedule
                <select
                  className="bg-background min-h-10 rounded-md border px-2"
                  value={String(exceptionRest)}
                  onChange={(event) => setExceptionRest(event.target.value === 'true')}
                >
                  <option value="true">Rest day</option>
                  <option value="false">Workday</option>
                </select>
              </label>
            )}
          </div>
          {mode === 'exchange' && (
            <label className="grid gap-1 text-sm">
              Other employee
              <select
                required
                className="bg-background min-h-10 rounded-md border px-2"
                value={otherId}
                onChange={(event) => setOtherId(event.target.value)}
              >
                <option value="">Choose employee</option>
                {staff.data?.employees
                  .filter(
                    (person) =>
                      person.employee_id !== employeeId && person.assignment === 'current',
                  )
                  .map((person) => (
                    <option key={person.employee_id} value={person.employee_id}>
                      {person.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label className="grid gap-1 text-sm">
            Reason
            <Input
              required
              minLength={3}
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div>
            <Button type="submit" variant="outline" disabled={create.isPending}>
              Record request
            </Button>
          </div>
        </form>
      </div>
      <PayrollReasonDialog
        open={Boolean(decision)}
        onOpenChange={(open) => {
          if (!open) setDecision(null);
        }}
        title={
          decision?.decision === 'approve' ? 'Approve schedule change' : 'Reject schedule change'
        }
        description="The requested dates, employee schedules and approver are recorded in the audit history."
        confirmLabel="Save decision"
        isPending={decide.isPending}
        onConfirm={(note) => {
          if (decision)
            decide.mutate({ ...decision, reason: note }, { onSuccess: () => setDecision(null) });
        }}
      />
    </details>
  );
}
