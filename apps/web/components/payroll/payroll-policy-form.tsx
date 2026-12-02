'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type {
  PayrollBreakTreatment,
  PayrollPeriodType,
  PayrollSettingsResponse,
} from '@potato-corner/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { useSavePayrollPolicy } from '@/hooks/queries/use-payroll';
import {
  BREAK_TREATMENT_LABELS,
  PAYROLL_TIMEZONE_SUGGESTIONS,
  formatPayrollDateTime,
} from '@/lib/payroll-format';

interface Props {
  branchId: string;
  settings: PayrollSettingsResponse;
  /** POS-PERF-P66 — called after the server accepts the policy (e.g. to return to the payroll flow). Not called on failure, so the entries stay. */
  onSaved?: () => void;
  effectivePolicy?: boolean;
}

/**
 * Branch payroll policy. Nothing is pre-selected when the branch has no
 * policy: the reviewer must choose a period scheme and a break treatment
 * explicitly. Saving sends the version this form loaded, so a policy changed
 * elsewhere in the meantime is refused instead of overwritten.
 */
export function PayrollPolicyForm({ branchId, settings, onSaved, effectivePolicy = false }: Props) {
  const policy = settings.policy;
  const [timezone, setTimezone] = useState(policy?.timezone ?? '');
  const [periodType, setPeriodType] = useState<PayrollPeriodType | ''>(policy?.period_type ?? '');
  const [cutoff, setCutoff] = useState(
    policy?.semi_monthly_first_end_day ? String(policy.semi_monthly_first_end_day) : '',
  );
  const [treatment, setTreatment] = useState<PayrollBreakTreatment | ''>(
    policy?.break_treatment ?? '',
  );
  const [limit, setLimit] = useState(
    policy?.paid_break_limit_minutes !== null && policy?.paid_break_limit_minutes !== undefined
      ? String(policy.paid_break_limit_minutes)
      : '',
  );
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [effective, setEffective] = useState('');
  const [regularMinutes, setRegularMinutes] = useState(
    String(policy?.regular_shift_minutes ?? settings.regular_shift_minutes),
  );
  const [defaultOvertime, setDefaultOvertime] = useState(policy?.default_overtime_rate ?? '');
  const [night, setNight] = useState(
    policy?.night_policy ? (policy.night_policy.enabled ? 'on' : 'off') : '',
  );
  const nightInitial = policy?.night_policy?.enabled ? policy.night_policy : null;
  const [nightStart, setNightStart] = useState(nightInitial?.start ?? '');
  const [nightEnd, setNightEnd] = useState(nightInitial?.end ?? '');
  const [nightPercent, setNightPercent] = useState(nightInitial?.percent ?? '');
  const [nightBasis, setNightBasis] = useState(nightInitial?.basis ?? '');
  const [restRegular, setRestRegular] = useState(policy?.rest_day_policy?.regular_percent ?? '');
  const [restOvertime, setRestOvertime] = useState(policy?.rest_day_policy?.overtime_percent ?? '');
  const [restNight, setRestNight] = useState(
    policy?.rest_day_policy ? String(policy.rest_day_policy.night_includes_rest_premium) : '',
  );
  const save = useSavePayrollPolicy(branchId);

  useEffect(() => {
    setTimezone(policy?.timezone ?? '');
    setPeriodType(policy?.period_type ?? '');
    setCutoff(policy?.semi_monthly_first_end_day ? String(policy.semi_monthly_first_end_day) : '');
    setTreatment(policy?.break_treatment ?? '');
    setLimit(
      policy?.paid_break_limit_minutes !== null && policy?.paid_break_limit_minutes !== undefined
        ? String(policy.paid_break_limit_minutes)
        : '',
    );
    setReason('');
    setError(null);
  }, [policy]);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (!timezone.trim()) return setError('Choose the business timezone.');
    if (!periodType) return setError('Choose the pay period.');
    if (
      periodType === 'semi_monthly' &&
      (!/^\d+$/.test(cutoff) || Number(cutoff) < 1 || Number(cutoff) > 27)
    )
      return setError('Enter the first cutoff day (1–27).');
    if (!treatment) return setError('Choose how breaks are treated.');
    if (treatment === 'paid_up_to_limit' && !/^\d+$/.test(limit))
      return setError('Enter the paid break minutes per shift.');
    if (
      effectivePolicy &&
      (!effective || !regularMinutes || !night || !restRegular || !restOvertime || !restNight)
    ) {
      return setError(
        'Set the effective cutoff, regular shift minutes, night differential and rest-day treatment.',
      );
    }
    if (
      effectivePolicy &&
      night === 'on' &&
      (!nightStart || !nightEnd || !nightPercent || !nightBasis)
    ) {
      return setError('Enter the eligible night window, percentage and rate basis.');
    }
    save.mutate(
      {
        ...(effectivePolicy
          ? {
              effective_from: effective,
              regular_shift_minutes: Number(regularMinutes),
              default_overtime_rate: defaultOvertime || null,
              night_policy:
                night === 'on'
                  ? {
                      enabled: true as const,
                      start: nightStart,
                      end: nightEnd,
                      percent: nightPercent,
                      basis: nightBasis as 'regular_rate' | 'applied_rate',
                    }
                  : { enabled: false as const },
              rest_day_policy: {
                regular_percent: restRegular,
                overtime_percent: restOvertime,
                night_includes_rest_premium: restNight === 'true',
              },
            }
          : {}),
        timezone: timezone.trim(),
        period_type: periodType,
        semi_monthly_first_end_day: periodType === 'semi_monthly' ? Number(cutoff) : null,
        break_treatment: treatment,
        paid_break_limit_minutes: treatment === 'paid_up_to_limit' ? Number(limit) : null,
        expected_version: policy?.version ?? 0,
        change_reason: reason.trim() || undefined,
      },
      { onSuccess: () => onSaved?.() },
    );
  }

  const cutoffNumber = Number(cutoff);
  return (
    <Card>
      <CardHeader className="gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">Payroll policy, pay period and breaks</CardTitle>
          {policy ? (
            <Badge variant="secondary">Version {policy.version}</Badge>
          ) : (
            <Badge variant="warning">Not configured</Badge>
          )}
        </div>
        <CardDescription>
          {policy
            ? `Last changed by ${policy.created_by_name} on ${formatPayrollDateTime(policy.created_at, policy.timezone)}. Changes apply to drafts; finalized payroll keeps the policy it used.`
            : 'This branch has no payroll policy. Payroll cannot be generated until one is saved — nothing is assumed.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="grid gap-5" noValidate>
          <div className="grid gap-2">
            <Label htmlFor="payroll-timezone">Business timezone</Label>
            <Input
              id="payroll-timezone"
              list="payroll-timezone-options"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              placeholder="e.g. Asia/Manila"
              className="sm:max-w-xs"
              autoComplete="off"
            />
            <datalist id="payroll-timezone-options">
              {PAYROLL_TIMEZONE_SUGGESTIONS.map((zone) => (
                <option key={zone} value={zone} />
              ))}
            </datalist>
            <p className="text-muted-foreground text-xs">
              Decides business dates, cutoffs, rate start dates and the night-hours flag.
            </p>
          </div>

          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">Pay period</legend>
            <RadioGroup
              value={periodType}
              onValueChange={(v) => setPeriodType(v as PayrollPeriodType)}
              className="grid gap-2 sm:grid-cols-2"
            >
              <Label
                htmlFor="period-semi"
                className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 font-normal"
              >
                <RadioGroupItem id="period-semi" value="semi_monthly" />
                Semi-monthly (two cutoffs)
              </Label>
              <Label
                htmlFor="period-monthly"
                className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 font-normal"
              >
                <RadioGroupItem id="period-monthly" value="monthly" />
                Monthly
              </Label>
            </RadioGroup>
            {periodType === 'semi_monthly' && (
              <div className="grid gap-2 sm:max-w-xs">
                <Label htmlFor="payroll-cutoff">First cutoff day</Label>
                <Input
                  id="payroll-cutoff"
                  inputMode="numeric"
                  value={cutoff}
                  onChange={(e) => setCutoff(e.target.value.replace(/\D/g, '').slice(0, 2))}
                  placeholder="15"
                />
                {cutoffNumber >= 1 && cutoffNumber <= 27 && (
                  <p className="text-muted-foreground text-xs">
                    Periods: 1–{cutoffNumber} and {cutoffNumber + 1}–end of month.
                  </p>
                )}
              </div>
            )}
          </fieldset>

          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">Break treatment</legend>
            <RadioGroup
              value={treatment}
              onValueChange={(v) => setTreatment(v as PayrollBreakTreatment)}
              className="grid gap-2 md:grid-cols-3"
            >
              {(['unpaid', 'paid', 'paid_up_to_limit'] as const).map((value) => (
                <Label
                  key={value}
                  htmlFor={`break-${value}`}
                  className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 font-normal"
                >
                  <RadioGroupItem id={`break-${value}`} value={value} />
                  {BREAK_TREATMENT_LABELS[value]}
                </Label>
              ))}
            </RadioGroup>
            {treatment === 'paid_up_to_limit' && (
              <div className="grid gap-2 sm:max-w-xs">
                <Label htmlFor="payroll-break-limit">Paid break minutes per shift</Label>
                <Input
                  id="payroll-break-limit"
                  inputMode="numeric"
                  value={limit}
                  onChange={(e) => setLimit(e.target.value.replace(/\D/g, '').slice(0, 3))}
                  placeholder="15"
                />
                <p className="text-muted-foreground text-xs">
                  The first minutes of break in each shift are paid; the rest is unpaid.
                </p>
              </div>
            )}
            <p className="text-muted-foreground text-xs">
              Recorded break times (Start Break / Resume Work) are used when they exist. Older
              records with only a break total use that total. Never both.
            </p>
          </fieldset>

          {effectivePolicy && (
            <div className="grid gap-5">
              <fieldset className="grid gap-3 sm:grid-cols-3">
                <legend className="mb-2 font-medium">Effective policy</legend>
                <label className="grid gap-1 text-sm">
                  Effective cutoff start
                  <Input
                    type="date"
                    value={effective}
                    onChange={(e) => setEffective(e.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  Regular shift length in minutes
                  <Input
                    type="number"
                    min={1}
                    max={1440}
                    value={regularMinutes}
                    onChange={(e) => setRegularMinutes(e.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  Branch hourly OT rate (optional)
                  <Input
                    inputMode="decimal"
                    value={defaultOvertime}
                    onChange={(e) => setDefaultOvertime(e.target.value)}
                  />
                </label>
              </fieldset>
              <fieldset className="grid gap-3 sm:grid-cols-3">
                <legend className="mb-2 font-medium">Night differential</legend>
                <label className="grid gap-1 text-sm">
                  Apply night differential
                  <select
                    className="bg-background min-h-10 rounded-md border px-2"
                    value={night}
                    onChange={(e) => setNight(e.target.value)}
                  >
                    <option value="">Choose</option>
                    <option value="off">Disabled</option>
                    <option value="on">Enabled</option>
                  </select>
                </label>
                {night === 'on' && (
                  <>
                    <label className="grid gap-1 text-sm">
                      Window start
                      <Input
                        type="time"
                        value={nightStart}
                        onChange={(e) => setNightStart(e.target.value)}
                      />
                    </label>
                    <label className="grid gap-1 text-sm">
                      Window end
                      <Input
                        type="time"
                        value={nightEnd}
                        onChange={(e) => setNightEnd(e.target.value)}
                      />
                    </label>
                    <label className="grid gap-1 text-sm">
                      Differential percent
                      <Input
                        inputMode="decimal"
                        value={nightPercent}
                        onChange={(e) => setNightPercent(e.target.value)}
                      />
                    </label>
                    <label className="grid gap-1 text-sm">
                      Rate basis
                      <select
                        className="bg-background min-h-10 rounded-md border px-2"
                        value={nightBasis}
                        onChange={(e) => setNightBasis(e.target.value)}
                      >
                        <option value="">Choose</option>
                        <option value="regular_rate">Regular hourly rate</option>
                        <option value="applied_rate">Regular or approved OT rate</option>
                      </select>
                    </label>
                  </>
                )}
              </fieldset>
              <fieldset className="grid gap-3 sm:grid-cols-3">
                <legend className="mb-2 font-medium">Rest-day pay treatment</legend>
                <label className="grid gap-1 text-sm">
                  Extra percent on regular rate
                  <Input
                    inputMode="decimal"
                    value={restRegular}
                    onChange={(e) => setRestRegular(e.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  Extra percent on approved OT rate
                  <Input
                    inputMode="decimal"
                    value={restOvertime}
                    onChange={(e) => setRestOvertime(e.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  Include rest premium in night basis
                  <select
                    className="bg-background min-h-10 rounded-md border px-2"
                    value={restNight}
                    onChange={(e) => setRestNight(e.target.value)}
                  >
                    <option value="">Choose</option>
                    <option value="false">No</option>
                    <option value="true">Yes</option>
                  </select>
                </label>
              </fieldset>
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="payroll-policy-reason">Reason for change (optional)</Label>
            <Input
              id="payroll-policy-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
            />
          </div>

          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <div>
            <Button type="submit" disabled={save.isPending} className="w-full sm:w-auto">
              {save.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              Save policy
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
