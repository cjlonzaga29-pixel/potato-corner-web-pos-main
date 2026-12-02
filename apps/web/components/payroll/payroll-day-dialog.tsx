'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type {
  PayrollEmployeeResult,
  PayrollIssue,
  PayrollRunDetail,
  PayrollShiftDetail,
} from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useManualOverride } from '@/hooks/queries/use-attendance';
import {
  payrollKeys,
  usePreviewPayrollAttendance,
  usePreviewPayrollIssue,
  useResolvePayrollIssue,
} from '@/hooks/queries/use-payroll';
import {
  formatPayrollDate,
  formatPayrollDateTime,
  formatPeso,
  formatWorkDuration,
} from '@/lib/payroll-format';
import { ShiftCard } from './payroll-employee-drilldown';

export function PayrollDayDialog({
  date,
  detail,
  employee,
  editable,
  onClose,
}: {
  date: string;
  detail: PayrollRunDetail;
  employee?: PayrollEmployeeResult;
  editable: boolean;
  onClose: () => void;
}) {
  const [shift, setShift] = useState<PayrollShiftDetail | null>(null);
  const [issue, setIssue] = useState<PayrollIssue | null>(null);
  const [open, setOpen] = useState(true);
  const shifts = employee?.shifts.filter((entry) => entry.business_date === date) ?? [];
  const day = employee?.days?.find((entry) => entry.date === date);
  const issues = detail.issues.filter((entry) => entry.business_date === date);
  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="standard" onCloseAutoFocus={onClose}>
          <DialogHeader>
            <DialogTitle>{formatPayrollDate(date)}</DialogTitle>
            <DialogDescription>
              {employee?.name ?? 'Employee payroll'}
              {day?.rest_day ? ' · Rest Day' : ''}
            </DialogDescription>
          </DialogHeader>
          {day && (
            <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              <div>
                <dt>Actual worked</dt>
                <dd>{formatWorkDuration(day.worked_ms)}</dd>
              </div>
              <div>
                <dt>Regular</dt>
                <dd>{formatWorkDuration(day.regular_ms)}</dd>
              </div>
              <div>
                <dt>Computed OT</dt>
                <dd>{formatWorkDuration(day.overtime_ms)}</dd>
              </div>
              <div>
                <dt>Approved OT</dt>
                <dd>{formatWorkDuration(day.approved_overtime_ms)}</dd>
              </div>
            </dl>
          )}
          {shifts.length === 0 && <p className="text-sm">No attendance.</p>}
          {shifts.map((entry) => (
            <div className="grid gap-2" key={entry.attendance_record_id}>
              <ShiftCard shift={entry} timeZone={detail.policy?.timezone} />
              {editable && (
                <div>
                  <Button variant="outline" onClick={() => setShift(entry)}>
                    Correct Attendance
                  </Button>
                </div>
              )}
            </div>
          ))}
          {issues.map((entry) => (
            <div className="grid gap-2 rounded-lg border p-3 text-sm" key={entry.key}>
              <p>{entry.message}</p>
              {entry.resolution && (
                <p className="text-muted-foreground">
                  {entry.decision === 'approve'
                    ? 'Approved'
                    : entry.decision === 'reject'
                      ? 'Rejected'
                      : 'Resolved'}{' '}
                  by {entry.resolution.by} ·{' '}
                  {formatPayrollDateTime(entry.resolution.at, detail.policy?.timezone)} ·{' '}
                  {entry.resolution.note}
                </p>
              )}
              {editable && ['OVERTIME_REVIEW', 'REST_DAY_WORK'].includes(entry.code) && (
                <div>
                  <Button variant="outline" onClick={() => setIssue(entry)}>
                    {entry.code === 'REST_DAY_WORK' ? 'Review rest-day work' : 'Review overtime'}
                  </Button>
                </div>
              )}
            </div>
          ))}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {shift && (
        <AttendanceCorrection shift={shift} detail={detail} onClose={() => setShift(null)} />
      )}
      {issue && detail.fingerprint && (
        <PayrollDecision
          detail={detail}
          issue={issue}
          overtimeMs={day?.overtime_ms ?? 0}
          onClose={() => setIssue(null)}
        />
      )}
    </>
  );
}

function localValue(value: string | null) {
  if (!value) return '';
  const stamp = new Date(value);
  return new Date(stamp.getTime() - stamp.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function exactValue(value: string, original: string | null) {
  if (!value) return null;
  return value === localValue(original) ? original : new Date(value).toISOString();
}

function AttendanceCorrection({
  shift,
  detail,
  onClose,
}: {
  shift: PayrollShiftDetail;
  detail: PayrollRunDetail;
  onClose: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [reason, setReason] = useState('');
  const [clockIn, setClockIn] = useState(localValue(shift.clock_in));
  const [clockOut, setClockOut] = useState(localValue(shift.clock_out));
  const [intervals, setIntervals] = useState(() =>
    shift.breaks
      .filter((item) => item.source === 'interval')
      .map((item, index) => ({
        key: index,
        start: localValue(item.started_at),
        end: localValue(item.ended_at),
        originalStart: item.started_at,
        originalEnd: item.ended_at,
      })),
  );
  const [nextKey, setNextKey] = useState(100);
  const [legacy, setLegacy] = useState(
    shift.break_source === 'legacy_total' ? String(shift.break_ms / 60_000) : '',
  );
  const mutation = useManualOverride();
  const preview = usePreviewPayrollAttendance(detail.branch_id, detail.id);
  const query = useQueryClient();
  const start = exactValue(clockIn, shift.clock_in);
  const end = exactValue(clockOut, shift.clock_out);
  const proposed = intervals.map((interval) => ({
    started_at: exactValue(interval.start, interval.originalStart),
    ended_at: exactValue(interval.end, interval.originalEnd),
  }));
  const valid = Boolean(
    start &&
    end &&
    Date.parse(end) > Date.parse(start) &&
    proposed.every((interval) => interval.started_at && interval.ended_at),
  );
  const breakMs =
    intervals.length > 0
      ? proposed.reduce(
          (sum, interval) =>
            sum +
            (interval.started_at && interval.ended_at
              ? Math.max(0, Date.parse(interval.ended_at) - Date.parse(interval.started_at))
              : 0),
          0,
        )
      : Number(legacy || 0) * 60_000;
  const worked = start && end ? Math.max(0, Date.parse(end) - Date.parse(start) - breakMs) : 0;

  const input = {
    original_record_id: shift.attendance_record_id,
    expected_updated_at: shift.source_version,
    clock_in_server_time: start ?? undefined,
    clock_out_server_time: end,
    correction_reason: reason.trim(),
    ...(legacy && intervals.length === 0
      ? { break_minutes: Number(legacy) }
      : {
          break_intervals: proposed.map((interval) => ({
            started_at: interval.started_at!,
            ended_at: interval.ended_at!,
          })),
        }),
  };
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!valid) return;
    mutation.mutate(input, {
      onSuccess: async () => {
        await query.invalidateQueries({ queryKey: payrollKeys.branch(detail.branch_id) });
        setOpen(false);
      },
    });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="standard" onCloseAutoFocus={onClose}>
        <DialogHeader>
          <DialogTitle>Correct attendance</DialogTitle>
          <DialogDescription>
            The form uses your device time zone · {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1 text-sm">
              Proposed clock-in
              <Input
                required
                type="datetime-local"
                value={clockIn}
                onChange={(event) => setClockIn(event.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Proposed clock-out
              <Input
                required
                type="datetime-local"
                value={clockOut}
                onChange={(event) => setClockOut(event.target.value)}
              />
            </label>
          </div>
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">Break intervals</legend>
            {intervals.map((entry, index) => (
              <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]" key={entry.key}>
                <label className="grid gap-1 text-sm">
                  Break {index + 1} start
                  <Input
                    required
                    type="datetime-local"
                    value={entry.start}
                    onChange={(event) =>
                      setIntervals(
                        intervals.map((item) =>
                          item.key === entry.key ? { ...item, start: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  Break {index + 1} end
                  <Input
                    required
                    type="datetime-local"
                    value={entry.end}
                    onChange={(event) =>
                      setIntervals(
                        intervals.map((item) =>
                          item.key === entry.key ? { ...item, end: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  className="self-end"
                  onClick={() => setIntervals(intervals.filter((item) => item.key !== entry.key))}
                >
                  Remove break {index + 1}
                </Button>
              </div>
            ))}
            {shift.break_source === 'legacy_total' && intervals.length === 0 && (
              <label className="grid gap-1 text-sm">
                Original break total in minutes
                <Input
                  min={0}
                  type="number"
                  value={legacy}
                  onChange={(event) => setLegacy(event.target.value)}
                />
              </label>
            )}
            <div>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setIntervals([
                    ...intervals,
                    { key: nextKey, start: '', end: '', originalStart: null, originalEnd: null },
                  ]);
                  setNextKey(nextKey + 1);
                  setLegacy('');
                }}
              >
                Add break interval
              </Button>
            </div>
          </fieldset>
          <p className="text-sm">
            Original worked {formatWorkDuration(Math.max(0, shift.span_ms - shift.break_ms))} ·
            Proposed worked {valid ? formatWorkDuration(worked) : 'Incomplete'}
          </p>
          <label className="grid gap-1 text-sm">
            Reason
            <Textarea
              required
              minLength={10}
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          {preview.data &&
            preview.variables?.expected_fingerprint === detail.fingerprint &&
            JSON.stringify({ ...input, expected_fingerprint: detail.fingerprint }) ===
              JSON.stringify(preview.variables) && (
              <p role="status" className="text-sm">
                Current {formatPeso(preview.data.current)} ? Proposed{' '}
                {formatPeso(preview.data.proposed)} ? Change {formatPeso(preview.data.difference)}
              </p>
            )}
          {(preview.error || mutation.error) && (
            <p role="alert" className="text-destructive text-sm">
              {(preview.error ?? mutation.error)?.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={
                !valid || !detail.fingerprint || reason.trim().length < 10 || preview.isPending
              }
              onClick={() => {
                if (detail.fingerprint)
                  preview.mutate({ ...input, expected_fingerprint: detail.fingerprint });
              }}
            >
              Preview pay change
            </Button>
            <Button
              type="submit"
              disabled={!valid || reason.trim().length < 10 || mutation.isPending}
            >
              Save Correction
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PayrollDecision({
  detail,
  issue,
  overtimeMs,
  onClose,
}: {
  detail: PayrollRunDetail;
  issue: PayrollIssue;
  overtimeMs: number;
  onClose: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [partial, setPartial] = useState(false);
  const [hours, setHours] = useState('0');
  const [minutes, setMinutes] = useState('0');
  const [reason, setReason] = useState('');
  const mutation = useResolvePayrollIssue(detail.branch_id, detail.id);
  const preview = usePreviewPayrollIssue(detail.branch_id, detail.id);
  const overtime = issue.code === 'OVERTIME_REVIEW';
  const partialApproval = overtime && partial && decision === 'approve';
  const approvedMinutes = Number(hours) * 60 + Number(minutes);
  const valid =
    reason.trim().length >= 3 &&
    (!partialApproval ||
      (Number.isInteger(approvedMinutes) &&
        approvedMinutes > 0 &&
        approvedMinutes * 60_000 <= overtimeMs));
  const payload = {
    issue_key: issue.key,
    expected_fingerprint: detail.fingerprint ?? undefined,
    note: reason.trim(),
    decision,
    ...(partialApproval ? { approved_minutes: approvedMinutes } : {}),
  };
  const proposedMs =
    decision === 'reject' ? 0 : partialApproval ? approvedMinutes * 60_000 : overtimeMs;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="standard" onCloseAutoFocus={onClose}>
        <DialogHeader>
          <DialogTitle>{overtime ? 'Overtime decision' : 'Rest-day work decision'}</DialogTitle>
          <DialogDescription>{issue.message}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) mutation.mutate(payload, { onSuccess: () => setOpen(false) });
          }}
        >
          <label className="grid gap-1 text-sm">
            Decision
            <select
              value={decision}
              className="bg-background min-h-10 rounded-md border px-2"
              onChange={(event) => {
                preview.reset();
                setDecision(event.target.value as 'approve' | 'reject');
              }}
            >
              <option value="approve">
                {overtime ? 'Approve overtime' : 'Approve work on Rest Day'}
              </option>
              <option value="reject">
                {overtime ? 'Reject overtime pay' : 'Reject and keep unresolved'}
              </option>
            </select>
          </label>
          {overtime && decision === 'approve' && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={partial}
                onChange={(event) => {
                  preview.reset();
                  setPartial(event.target.checked);
                }}
              />
              Approve fewer hours or minutes
            </label>
          )}
          {partialApproval && (
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1 text-sm">
                Hours
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={hours}
                  onChange={(event) => {
                    preview.reset();
                    setHours(event.target.value);
                  }}
                />
              </label>
              <label className="grid gap-1 text-sm">
                Minutes
                <Input
                  type="number"
                  min={0}
                  max={59}
                  step={1}
                  value={minutes}
                  onChange={(event) => {
                    preview.reset();
                    setMinutes(event.target.value);
                  }}
                />
              </label>
            </div>
          )}
          {overtime && (
            <p className="text-sm">
              Computed {formatWorkDuration(overtimeMs)} · Proposed approved{' '}
              {formatWorkDuration(proposedMs)}
            </p>
          )}
          <label className="grid gap-1 text-sm">
            Reason
            <Textarea
              minLength={3}
              maxLength={500}
              required
              value={reason}
              onChange={(event) => {
                preview.reset();
                setReason(event.target.value);
              }}
            />
          </label>
          {preview.data && (
            <p role="status" className="text-sm">
              Current {formatPeso(preview.data.current)} · Proposed{' '}
              {formatPeso(preview.data.proposed)} · Change {formatPeso(preview.data.difference)}
            </p>
          )}
          {(preview.error || mutation.error) && (
            <p role="alert" className="text-destructive text-sm">
              {(preview.error ?? mutation.error)?.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!valid || preview.isPending}
              onClick={() => preview.mutate(payload)}
            >
              Preview pay change
            </Button>
            <Button type="submit" disabled={!valid || mutation.isPending}>
              Save decision
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
