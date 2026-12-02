import { Prisma } from '@prisma/client';
import type { EmployeePayRate, PayrollPolicy, PayrollRun } from '@prisma/client';
import {
  PAYROLL_EXCLUSIONS,
  PAYROLL_TOTAL_LABEL,
  ROLES,
  payrollNightPolicySchema,
  payrollRestDayPolicySchema,
  type PayrollAttendancePreviewInput,
  type PayrollReportQuery,
  type PayrollReportResponse,
  type PayrollRosterQuery,
  type PayrollRosterResponse,
  type PayrollRestScheduleInput,
  type PayrollRestRequestInput,
  type PayrollRestDecisionInput,
  type PayrollRestRequestView,
  type JwtPayload,
  type PayRateCreateInput,
  type PayRateEmployeeView,
  type PayRateView,
  type PayRatesResponse,
  type PayrollAdjustmentCreateInput,
  type PayrollAdjustmentView,
  type PayrollEmployeeResult,
  type PayrollFinalizeInput,
  type PayrollIssue,
  type PayrollPeriodsResponse,
  type PayrollPolicyInput,
  type PayrollPolicyView,
  type PayrollResolutionCreateInput,
  type PayrollRunCreateInput,
  type PayrollRunDetail,
  type PayrollRunSummary,
  type PayrollSettingsResponse,
  type PayrollTotals,
} from '@potato-corner/shared';
import { prisma } from '../../lib/prisma.js';
import { assertBranchAccess } from '../../lib/branch-access.js';
import {
  attendanceOpenSessionLockId,
  payrollBranchLockId,
  payrollRateLockId,
} from '../../lib/pg-lock.js';
import { auditOutboxRepository } from '../audit-outbox/audit-outbox.repository.js';
import type { AuditIntent } from '../audit-outbox/audit-outbox.types.js';
import { prepareAttendanceCorrection } from '../attendance/attendance-correction.js';
import { AttendanceError } from '../attendance/attendance.types.js';
import { settingsService } from '../settings/settings.service.js';
import { payrollRepository as repo, dateKeyOf } from './payroll.repository.js';
import { PayrollError } from './payroll.types.js';
import {
  calculatePayroll,
  periodWindow,
  type CalcAdjustment,
  type CalcResolution,
  type CalcResult,
} from './payroll-calc.js';
import {
  decimalToCentavos,
  formatCentavos,
  parsePesoToCentavos,
  perMinuteDisplay,
} from './payroll-money.js';
import {
  addDays,
  businessDateKey,
  isPolicyPeriod,
  isValidTimeZone,
  periodContaining,
  recentPeriods,
} from './payroll-time.js';

/**
 * POS-PERF-P52 — attendance-based payroll. Rules and examples:
 * docs/runbooks/pos-perf-p52-payroll-settings-and-reports.md
 *
 * Scope: super_admin (every branch) and supervisor (current active branch
 * assignments, read fresh from the DB). Every method re-checks branch access
 * itself — the router's branchGuard is the first line, not the only one —
 * and every run/rate/adjustment id from the request is checked to belong to
 * the branch in the URL, so a submitted id can never reach another branch.
 */

const TX_OPTIONS = { timeout: 30_000, maxWait: 15_000 } as const;
const EMPLOYEE_EXCLUSIONS: readonly string[] = [
  ...PAYROLL_EXCLUSIONS.filter(
    (item) =>
      !['Overtime premium', 'Holiday and rest-day premium', 'Night-shift differential'].includes(
        item,
      ),
  ),
  'Holiday premium',
];
const OVERLAP_MARGIN_MS = 7 * 24 * 3_600_000;

function fullName(user: { firstName: string; lastName: string } | null | undefined): string {
  return user ? `${user.firstName} ${user.lastName}`.trim() : 'Unknown';
}

function toPolicyView(row: PayrollPolicy): PayrollPolicyView {
  return {
    version: row.version,
    effective_from: row.effectiveFrom ? dateKeyOf(row.effectiveFrom) : null,
    regular_shift_minutes: row.regularShiftMinutes,
    default_overtime_rate: row.defaultOvertimeRate?.toFixed(2) ?? null,
    night_policy: payrollNightPolicySchema.safeParse(row.nightPolicy).data ?? null,
    rest_day_policy: payrollRestDayPolicySchema.safeParse(row.restDayPolicy).data ?? null,
    timezone: row.timezone,
    period_type: row.periodType,
    semi_monthly_first_end_day: row.semiMonthlyFirstEndDay,
    break_treatment: row.breakTreatment,
    paid_break_limit_minutes: row.paidBreakLimitMinutes,
    change_reason: row.changeReason,
    created_by_name: row.createdByName,
    created_at: row.createdAt.toISOString(),
  };
}

function toRateView(row: EmployeePayRate): PayRateView {
  const hourly = row.hourlyRate.toFixed(2);
  return {
    id: row.id,
    effective_from: dateKeyOf(row.effectiveFrom),
    hourly_rate: hourly,
    overtime_rate: row.overtimeRate?.toFixed(2) ?? null,
    per_minute_display: perMinuteDisplay(parsePesoToCentavos(hourly)),
    reason: row.reason,
    created_by_name: row.createdByName,
    created_at: row.createdAt.toISOString(),
    voided_at: row.voidedAt?.toISOString() ?? null,
    void_reason: row.voidReason,
  };
}

function toRunSummary(run: PayrollRun): PayrollRunSummary {
  return {
    id: run.id,
    branch_id: run.branchId,
    employee_id: run.employeeId,
    period_start: dateKeyOf(run.periodStart),
    period_end: dateKeyOf(run.periodEnd),
    status: run.status,
    revision_number: run.revisionNumber,
    revision_of_id: run.revisionOfId,
    revision_reason: run.revisionReason,
    superseded_by_id: run.supersededById,
    created_at: run.createdAt.toISOString(),
    finalized_at: run.finalizedAt?.toISOString() ?? null,
    finalized_by_name: run.finalizedByName,
    paid_at: run.paidAt?.toISOString() ?? null,
    paid_by_name: run.paidByName,
    paid_reference: run.paidReference,
    calculated_total: run.calculatedTotal?.toFixed(2) ?? null,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function sumTotals(employees: PayrollEmployeeResult[]): PayrollTotals {
  let basic = 0n;
  let earn = 0n;
  let ded = 0n;
  let ms = 0;
  for (const e of employees) {
    basic += decimalToCentavos(e.basic_pay);
    earn += decimalToCentavos(e.earnings_adjustments);
    ded += decimalToCentavos(e.deductions);
    ms += e.payable_ms;
  }
  return {
    basic_pay: formatCentavos(basic),
    earnings_adjustments: formatCentavos(earn),
    deductions: formatCentavos(ded),
    calculated_total: formatCentavos(
      employees.reduce((sum, e) => sum + decimalToCentavos(e.calculated_total), 0n),
    ),
    payable_ms: ms,
  };
}

async function assertPayrollScope(actor: JwtPayload, branchId: string) {
  if (actor.role !== ROLES.SUPER_ADMIN && actor.role !== ROLES.SUPERVISOR) {
    throw new PayrollError(
      'INSUFFICIENT_PERMISSIONS',
      'Payroll is available to supervisors and administrators only',
      403,
    );
  }
  await assertBranchAccess(actor, branchId, PayrollError);
  const branch = await repo.findBranch(branchId);
  if (!branch) throw new PayrollError('BRANCH_NOT_FOUND', 'Branch not found', 404);
  return branch;
}

async function actorName(
  actor: JwtPayload,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string> {
  return fullName(await repo.findUserName(actor.user_id, client));
}

function intent(
  actor: JwtPayload,
  branchId: string,
  action: string,
  entityType: string,
  entityId: string,
  afterState: unknown,
  beforeState?: unknown,
): AuditIntent {
  return {
    action,
    entityType,
    entityId,
    actorId: actor.user_id,
    actorRole: actor.role,
    branchId,
    beforeState,
    afterState,
  };
}

async function loadRunInBranch(
  branchId: string,
  runId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<PayrollRun> {
  const run = await repo.findRun(runId, client);
  // Same 404 for "missing" and "another branch's run" — never confirm another branch's ids exist.
  if (!run || run.branchId !== branchId)
    throw new PayrollError('RUN_NOT_FOUND', 'Payroll run not found', 404);
  return run;
}

/** Live calculation for a draft from current attendance, rates, policy, adjustments and resolutions. */
/**
 * POS-PERF-P54 — `regularShiftMinutes` is resolved by the caller. The locked
 * write paths (finalize, adjustments, resolutions) read it BEFORE opening
 * their transaction: settingsService has no tx client, and a second pooled
 * connection taken while holding the branch lock starves the pool when
 * several reviewers act at once (the waiters each hold a connection), so the
 * lock holder timed out (P2024) instead of the others getting 409.
 */
async function computeRun(
  run: PayrollRun,
  regularShiftMinutes: number,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  proposed?: CalcResolution,
  attendancePreview?: PayrollAttendancePreviewInput,
): Promise<{ calc: CalcResult; policy: PayrollPolicy | null }> {
  const policy = run.employeeId
    ? ((await repo.findEffectivePolicy(run.branchId, run.periodStart, client)) ??
      (await repo.findLegacyPolicy(run.branchId, client)))
    : await repo.findLegacyPolicy(run.branchId, client);
  const periodStart = dateKeyOf(run.periodStart);
  const periodEnd = dateKeyOf(run.periodEnd);
  let records = policy
    ? await repo.findBranchRecords(
        run.branchId,
        ...windowArgs(periodStart, periodEnd, policy.timezone),
        client,
        run.employeeId ? [run.employeeId] : undefined,
      )
    : [];
  const adjustmentRows = await repo.listAdjustments(run.id, client);
  const employeeIds = run.employeeId
    ? [run.employeeId]
    : [
        ...new Set([
          ...records.map((r) => r.employeeId),
          ...adjustmentRows.map((a) => a.employeeId),
        ]),
      ];
  const window = policy ? periodWindow(periodStart, periodEnd, policy.timezone) : null;
  const [employees, others, rates, resolutions, previousLines] = await Promise.all([
    repo.findEmployeesForCalc(employeeIds, run.branchId, client),
    window
      ? repo.findEmployeeRecordsNear(
          employeeIds,
          new Date(window.from.getTime() - OVERLAP_MARGIN_MS),
          new Date(window.to.getTime() + OVERLAP_MARGIN_MS),
          client,
        )
      : Promise.resolve([]),
    repo.listLiveRates(run.branchId, employeeIds, client),
    repo.listResolutions(run.id, client),
    run.revisionOfId ? repo.listLines(run.revisionOfId, client) : Promise.resolve(null),
  ]);

  let currentOthers = others;
  if (attendancePreview && window) {
    const original = records.find((record) => record.id === attendancePreview.original_record_id);
    if (!original)
      throw new PayrollError(
        'RECORD_NOT_FOUND',
        'Select an attendance record for this employee and cutoff',
        404,
      );
    if (
      attendancePreview.expected_updated_at &&
      original.updatedAt.toISOString() !== attendancePreview.expected_updated_at
    ) {
      throw new PayrollError(
        'STALE_ATTENDANCE',
        'Reload the current attendance record before previewing a correction',
        409,
      );
    }
    const corrected = prepareAttendanceCorrection(original, {
      correctionReason: attendancePreview.correction_reason,
      clockInServerTime: attendancePreview.clock_in_server_time
        ? new Date(attendancePreview.clock_in_server_time)
        : undefined,
      clockOutServerTime:
        attendancePreview.clock_out_server_time == null
          ? attendancePreview.clock_out_server_time
          : new Date(attendancePreview.clock_out_server_time),
      breakMinutes: attendancePreview.break_minutes,
      breakIntervals: attendancePreview.break_intervals?.map((entry) => ({
        startedAt: new Date(entry.started_at),
        endedAt: new Date(entry.ended_at),
      })),
    });
    const { clockInServerTime, clockOutServerTime } = corrected;
    const previewId = 'preview:' + original.id;
    const overlap = others.some(
      (other) =>
        other.id !== original.id &&
        other.employeeId === original.employeeId &&
        (clockOutServerTime === null || other.clockInServerTime < clockOutServerTime) &&
        (other.clockOutServerTime === null || other.clockOutServerTime > clockInServerTime),
    );
    if (overlap)
      throw new PayrollError(
        'OVERLAPPING_ATTENDANCE',
        'The proposed shift overlaps another attendance record',
        422,
      );
    records = records.filter((record) => record.id !== original.id);
    if (clockInServerTime >= window.from && clockInServerTime < window.to) {
      records.push({
        ...original,
        id: previewId,
        originalRecordId: original.id,
        clockInServerTime,
        clockOutServerTime,
        breakMinutes: corrected.breakMinutes,
        breaks: corrected.intervals.map((interval, index) => ({
          ...interval,
          id: previewId + ':' + index,
        })),
      });
    }
    currentOthers = others.filter((entry) => entry.id !== original.id);
  }
  const restSchedule =
    run.employeeId && policy?.effectiveFrom
      ? await repo.findRestDates(run.branchId, run.employeeId, periodStart, periodEnd, client)
      : null;
  const calc = calculateFromSources({
    policy,
    periodStart,
    periodEnd,
    regularShiftMinutes,
    employeeWorkflow: Boolean(run.employeeId),
    records,
    adjustmentRows,
    employees,
    others: currentOthers,
    rates,
    resolutions,
    previousLines,
    restSchedule,
    proposed,
  });
  return { calc, policy };
}

type CalculationSources = {
  policy: PayrollPolicy | null;
  periodStart: string;
  periodEnd: string;
  regularShiftMinutes: number;
  employeeWorkflow: boolean;
  records: Awaited<ReturnType<typeof repo.findBranchRecords>>;
  adjustmentRows: Awaited<ReturnType<typeof repo.listAdjustments>>;
  employees: Awaited<ReturnType<typeof repo.findEmployeesForCalc>>;
  others: Awaited<ReturnType<typeof repo.findEmployeeRecordsNear>>;
  rates: Awaited<ReturnType<typeof repo.listLiveRates>>;
  resolutions: Awaited<ReturnType<typeof repo.listResolutions>>;
  previousLines?: Awaited<ReturnType<typeof repo.listLines>> | null;
  restSchedule?: Awaited<ReturnType<typeof repo.findRestDates>> | null;
  proposed?: CalcResolution;
};

function calculateFromSources({
  policy,
  periodStart,
  periodEnd,
  regularShiftMinutes,
  employeeWorkflow,
  records,
  adjustmentRows,
  employees,
  others,
  rates,
  resolutions,
  previousLines,
  restSchedule,
  proposed,
}: CalculationSources): CalcResult {
  const adjustments: CalcAdjustment[] = adjustmentRows.map((a) => ({
    id: a.id,
    employee_id: a.employeeId,
    kind: a.kind,
    category: a.category,
    amount: a.amount.toFixed(2),
    reason: a.reason,
    documentation_ref: a.documentationRef,
    copied_from_id: a.copiedFromId,
    created_by_name: a.createdByName,
    created_at: a.createdAt.toISOString(),
    voided_at: a.voidedAt?.toISOString() ?? null,
    void_reason: a.voidReason,
  }));

  return calculatePayroll({
    policy: policy
      ? {
          version: policy.version,
          timezone: policy.timezone,
          breakTreatment: policy.breakTreatment,
          paidBreakLimitMinutes: policy.paidBreakLimitMinutes,
        }
      : null,
    periodStart,
    periodEnd,
    regularShiftMinutes: policy?.regularShiftMinutes ?? regularShiftMinutes,
    workflow:
      employeeWorkflow && policy
        ? {
            defaultOvertimeRate: policy.defaultOvertimeRate?.toFixed(2) ?? null,
            night: payrollNightPolicySchema.safeParse(policy.nightPolicy).data ?? null,
            rest: payrollRestDayPolicySchema.safeParse(policy.restDayPolicy).data ?? null,
            restDates: restSchedule?.dates ?? null,
            pendingRestDates: restSchedule?.pendingDates ?? new Set(),
          }
        : undefined,
    records: records.map((r) => ({
      id: r.id,
      employeeId: r.employeeId,
      branchId: r.branchId,
      clockIn: r.clockInServerTime,
      clockOut: r.clockOutServerTime,
      breakMinutes: r.breakMinutes,
      breaks: r.breaks,
      originalRecordId: r.originalRecordId,
      correctedByName: r.corrector ? fullName(r.corrector) : null,
      correctionReason: r.correctionReason,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
    })),
    otherRecords: others.map((o) => ({
      id: o.id,
      employeeId: o.employeeId,
      clockIn: o.clockInServerTime,
      clockOut: o.clockOutServerTime,
    })),
    employees: new Map(
      employees.map((e) => [
        e.id,
        {
          id: e.id,
          name: fullName(e),
          employeeCode: e.employeeCode,
          role: e.role,
          assignments: e.account?.branchAssignments ?? [],
        },
      ]),
    ),
    rates: rates.map((r) => ({
      id: r.id,
      employeeId: r.employeeId,
      effectiveFrom: dateKeyOf(r.effectiveFrom),
      hourlyRate: r.hourlyRate.toFixed(2),
      overtimeRate: r.overtimeRate?.toFixed(2) ?? null,
    })),
    adjustments,
    resolutions: [
      ...resolutions
        .filter((r) => r.issueKey !== proposed?.issueKey)
        .map((r) => ({
          issueKey: r.issueKey,
          note: r.note,
          byName: r.createdByName,
          at: r.createdAt,
          decision: r.decision,
          sourceFingerprint: r.sourceFingerprint,
          approvedMs: r.approvedMs === null ? null : Number(r.approvedMs),
        })),
      ...(proposed ? [proposed] : []),
    ],
    previousTotals: previousLines
      ? new Map(previousLines.map((l) => [l.employeeId, l.calculatedTotal.toFixed(2)]))
      : null,
    periodMatchesPolicy: policy
      ? isPolicyPeriod(
          { start: periodStart, end: periodEnd },
          { periodType: policy.periodType, semiMonthlyFirstEndDay: policy.semiMonthlyFirstEndDay },
        )
      : true,
  });
}

function windowArgs(start: string, end: string, timeZone: string): [Date, Date] {
  const w = periodWindow(start, end, timeZone);
  return [w.from, w.to];
}

function filterIssues(issues: PayrollIssue[], employeeId: string | null): PayrollIssue[] {
  return employeeId
    ? issues.filter((i) => i.employee_id === null || i.employee_id === employeeId)
    : issues;
}

async function assertSupervisorPayrollScope(actor: JwtPayload, branchId: string) {
  if (actor.role !== ROLES.SUPERVISOR)
    throw new PayrollError(
      'INSUFFICIENT_PERMISSIONS',
      'Only supervisors may edit employee payroll',
      403,
    );
  return assertPayrollScope(actor, branchId);
}

function restRequestView(
  request: import('@prisma/client').PayrollRestRequest,
): PayrollRestRequestView {
  return {
    id: request.id,
    changes: request.changes as unknown as PayrollRestRequestView['changes'],
    reason: request.reason,
    requested_by: request.requestedBy,
    requested_at: request.requestedAt.toISOString(),
    decision: request.decision,
    decided_by: request.decidedBy,
    decided_at: request.decidedAt?.toISOString() ?? null,
    decision_reason: request.decisionReason,
  };
}

async function assertRestDatesOpen(
  tx: Prisma.TransactionClient,
  branchId: string,
  employeeId: string,
  start: Date,
  end: Date | null,
) {
  const finalized = await tx.payrollRun.findFirst({
    where: {
      branchId,
      status: 'finalized',
      periodEnd: { gte: start },
      ...(end ? { periodStart: { lte: end } } : {}),
      OR: [{ employeeId }, { employeeId: null, lines: { some: { employeeId } } }],
    },
    select: { id: true },
  });
  if (finalized)
    throw new PayrollError(
      'PERIOD_ALREADY_FINALIZED',
      'A finalized payroll covers a proposed schedule date',
      409,
    );
}

function payrollDecision(
  calc: CalcResult,
  input: PayrollResolutionCreateInput,
  name: string,
): CalcResolution {
  const issue = calc.issues.find((entry) => entry.key === input.issue_key);
  if (
    !issue?.source_fingerprint ||
    !['OVERTIME_REVIEW', 'REST_DAY_WORK'].includes(issue.code) ||
    !input.decision ||
    input.expected_fingerprint !== calc.fingerprint
  ) {
    throw new PayrollError(
      'STALE_PREVIEW',
      'Review the current duration and choose a decision with a reason',
      409,
    );
  }
  const day = calc.employees[0]?.days?.find((entry) => entry.date === issue.business_date);
  const approvedMs = input.approved_minutes === undefined ? null : input.approved_minutes * 60_000;
  if (
    approvedMs !== null &&
    (issue.code !== 'OVERTIME_REVIEW' ||
      input.decision !== 'approve' ||
      !day ||
      approvedMs > day.overtime_ms)
  ) {
    throw new PayrollError(
      'INVALID_OVERTIME',
      'Approved overtime cannot exceed computed overtime',
      422,
    );
  }
  return {
    issueKey: issue.key,
    note: input.note.trim(),
    byName: name,
    at: new Date(),
    decision: input.decision,
    sourceFingerprint: issue.source_fingerprint,
    approvedMs,
  };
}

export const payrollService = {
  // ------------------------------------------------------------------ settings

  async getSettings(actor: JwtPayload, branchId: string): Promise<PayrollSettingsResponse> {
    const branch = await assertPayrollScope(actor, branchId);
    const [history, regularShiftMinutes] = await Promise.all([
      repo.listPolicies(branchId),
      settingsService.getRegularShiftMinutes(branchId),
    ]);
    return {
      branch: { id: branch.id, name: branch.name },
      policy: history[0] ? toPolicyView(history[0]) : null,
      history: history.map(toPolicyView),
      regular_shift_minutes: regularShiftMinutes,
      exclusions: PAYROLL_EXCLUSIONS,
    };
  },

  async savePolicy(
    actor: JwtPayload,
    branchId: string,
    input: PayrollPolicyInput,
  ): Promise<PayrollPolicyView> {
    await assertPayrollScope(actor, branchId);
    if (!isValidTimeZone(input.timezone)) {
      throw new PayrollError(
        'INVALID_TIMEZONE',
        `"${input.timezone}" is not a recognised timezone`,
        422,
      );
    }
    if (input.effective_from && actor.role !== ROLES.SUPERVISOR) {
      throw new PayrollError(
        'INSUFFICIENT_PERMISSIONS',
        'Only supervisors may edit effective payroll policies',
        403,
      );
    }
    if (
      input.effective_from &&
      !isPolicyPeriod(
        {
          start: input.effective_from,
          end:
            recentPeriods(
              input.effective_from,
              {
                periodType: input.period_type,
                semiMonthlyFirstEndDay: input.semi_monthly_first_end_day ?? null,
              },
              1,
            )[0]?.end ?? '',
        },
        {
          periodType: input.period_type,
          semiMonthlyFirstEndDay: input.semi_monthly_first_end_day ?? null,
        },
      )
    ) {
      throw new PayrollError(
        'INVALID_EFFECTIVE_DATE',
        'Choose the first day of a cutoff under the new schedule',
        422,
      );
    }
    const name = await actorName(actor);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const current = await repo.findCurrentPolicy(branchId, tx);
      const currentVersion = current?.version ?? 0;
      if (currentVersion !== input.expected_version) {
        throw new PayrollError(
          'STALE_POLICY',
          'The payroll policy was changed by someone else. Reload to see the current settings.',
          409,
          {
            current_version: currentVersion,
          },
        );
      }
      const previousEffective = await repo.findEffectivePolicy(
        branchId,
        repo.dateOnly('9999-12-31'),
        tx,
      );
      if (
        input.effective_from &&
        previousEffective?.timezone &&
        previousEffective.timezone !== input.timezone
      ) {
        throw new PayrollError(
          'TIMEZONE_CHANGE_UNSUPPORTED',
          'The effective payroll timezone must stay consistent across cutoffs',
          422,
        );
      }
      if (
        input.effective_from &&
        previousEffective?.effectiveFrom &&
        input.effective_from <= dateKeyOf(previousEffective.effectiveFrom)
      ) {
        throw new PayrollError(
          'INVALID_EFFECTIVE_DATE',
          'Choose a cutoff after the most recent effective policy date',
          422,
        );
      }
      if (
        input.effective_from &&
        previousEffective?.effectiveFrom &&
        input.effective_from <= businessDateKey(new Date(), previousEffective.timezone)
      ) {
        throw new PayrollError(
          'INVALID_EFFECTIVE_DATE',
          'Choose a future cutoff for a policy change',
          422,
        );
      }
      if (input.effective_from && previousEffective?.effectiveFrom) {
        const oldRule = {
          periodType: previousEffective.periodType,
          semiMonthlyFirstEndDay: previousEffective.semiMonthlyFirstEndDay,
        };
        if (recentPeriods(input.effective_from, oldRule, 1)[0]?.start !== input.effective_from) {
          throw new PayrollError(
            'INVALID_EFFECTIVE_DATE',
            'Choose a start date shared by both cutoff schedules',
            422,
          );
        }
      }
      const created = await repo.createPolicy(
        {
          branchId,
          version: currentVersion + 1,
          effectiveFrom: input.effective_from ? repo.dateOnly(input.effective_from) : null,
          regularShiftMinutes: input.regular_shift_minutes ?? null,
          defaultOvertimeRate: input.default_overtime_rate ?? null,
          ...(input.night_policy ? { nightPolicy: input.night_policy } : {}),
          ...(input.rest_day_policy ? { restDayPolicy: input.rest_day_policy } : {}),
          timezone: input.timezone,
          periodType: input.period_type,
          semiMonthlyFirstEndDay:
            input.period_type === 'semi_monthly'
              ? (input.semi_monthly_first_end_day ?? null)
              : null,
          breakTreatment: input.break_treatment,
          paidBreakLimitMinutes:
            input.break_treatment === 'paid_up_to_limit'
              ? (input.paid_break_limit_minutes ?? null)
              : null,
          changeReason: input.change_reason?.trim() || null,
          createdBy: actor.user_id,
          createdByName: name,
        },
        tx,
      );
      const view = toPolicyView(created);
      await auditOutboxRepository.enqueue(tx, [
        intent(
          actor,
          branchId,
          'PAYROLL_POLICY_SAVED',
          'payroll_policy',
          created.id,
          view,
          current ? toPolicyView(current) : null,
        ),
      ]);
      return view;
    }, TX_OPTIONS);
  },

  async listRates(actor: JwtPayload, branchId: string): Promise<PayRatesResponse> {
    const branch = await assertPayrollScope(actor, branchId);
    const [staff, rates, policy] = await Promise.all([
      repo.findStaffWithBranchHistory(branchId),
      repo.listRates(branchId),
      repo.findCurrentPolicy(branchId),
    ]);
    const today = policy ? businessDateKey(new Date(), policy.timezone) : null;
    const employees: PayRateEmployeeView[] = staff.map((s) => {
      const own = rates.filter((r) => r.employeeId === s.id);
      const live = own.filter((r) => r.voidedAt === null);
      const effectiveToday = today
        ? live
            .filter((r) => dateKeyOf(r.effectiveFrom) <= today)
            .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0]
        : undefined;
      const latest = live
        .slice()
        .sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
        )[0];
      return {
        employee_id: s.id,
        name: fullName(s),
        employee_code: s.employeeId,
        assignment: s.branchAssignments.some((a) => a.removedAt === null) ? 'current' : 'former',
        employee_active: s.isActive,
        current_rate: effectiveToday ? toRateView(effectiveToday) : null,
        latest_rate_id: latest?.id ?? null,
        rates: own.map(toRateView),
      };
    });
    return { branch: { id: branch.id, name: branch.name }, today, employees };
  },

  async createRate(
    actor: JwtPayload,
    branchId: string,
    input: PayRateCreateInput,
  ): Promise<PayRateView> {
    await assertPayrollScope(actor, branchId);
    const staff = await repo.findStaffWithBranchHistory(branchId);
    // Only staff who are or were assigned to THIS branch; the submitted id is never trusted on its own.
    if (!staff.some((s) => s.id === input.employee_id)) {
      throw new PayrollError(
        'EMPLOYEE_NOT_IN_BRANCH',
        'This employee has never been assigned to this branch',
        404,
      );
    }
    const hourlyCentavos = parsePesoToCentavos(input.hourly_rate);
    if (hourlyCentavos <= 0n)
      throw new PayrollError('INVALID_RATE', 'The hourly rate must be more than zero', 422);
    const name = await actorName(actor);
    try {
      return await prisma.$transaction(async (tx) => {
        await repo.lock(tx, payrollBranchLockId(branchId));
        if (
          actor.role !== ROLES.SUPERVISOR &&
          (input.overtime_rate != null ||
            (await repo.findEffectivePolicy(branchId, repo.dateOnly('9999-12-31'), tx)))
        ) {
          throw new PayrollError(
            'INSUFFICIENT_PERMISSIONS',
            'Only supervisors may change employee payroll rates for this branch',
            403,
          );
        }
        await repo.lock(tx, payrollRateLockId(input.employee_id, branchId));
        const latest = await repo.findLatestLiveRate(input.employee_id, branchId, tx);
        if ((latest?.id ?? null) !== input.expected_latest_rate_id) {
          throw new PayrollError(
            'STALE_RATES',
            "This employee's rates were changed by someone else. Reload and try again.",
            409,
            {
              latest_rate_id: latest?.id ?? null,
            },
          );
        }
        const created = await repo.createRate(
          {
            employeeId: input.employee_id,
            branchId,
            effectiveFrom: repo.dateOnly(input.effective_from),
            hourlyRate: formatCentavos(hourlyCentavos),
            overtimeRate: input.overtime_rate ?? null,
            reason: input.reason.trim(),
            createdBy: actor.user_id,
            createdByName: name,
          },
          tx,
        );
        const view = toRateView(created);
        await auditOutboxRepository.enqueue(tx, [
          intent(actor, branchId, 'PAYROLL_RATE_ADDED', 'employee_pay_rate', created.id, {
            ...view,
            employee_id: input.employee_id,
          }),
        ]);
        return view;
      }, TX_OPTIONS);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new PayrollError(
          'RATE_DATE_TAKEN',
          'A rate already starts on this date. Void it first to replace it.',
          409,
        );
      }
      throw error;
    }
  },

  async voidRate(
    actor: JwtPayload,
    branchId: string,
    rateId: string,
    input: { reason: string; expected_latest_rate_id: string | null },
  ): Promise<PayRateView> {
    await assertPayrollScope(actor, branchId);
    const rate = await repo.findRate(rateId);
    if (!rate || rate.branchId !== branchId)
      throw new PayrollError('RATE_NOT_FOUND', 'Rate not found', 404);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      if (
        actor.role !== ROLES.SUPERVISOR &&
        (rate.overtimeRate ||
          (await repo.findEffectivePolicy(branchId, repo.dateOnly('9999-12-31'), tx)))
      ) {
        throw new PayrollError(
          'INSUFFICIENT_PERMISSIONS',
          'Only supervisors may change employee payroll rates for this branch',
          403,
        );
      }
      await repo.lock(tx, payrollRateLockId(rate.employeeId, branchId));
      const latest = await repo.findLatestLiveRate(rate.employeeId, branchId, tx);
      if ((latest?.id ?? null) !== input.expected_latest_rate_id) {
        throw new PayrollError(
          'STALE_RATES',
          "This employee's rates were changed by someone else. Reload and try again.",
          409,
          {
            latest_rate_id: latest?.id ?? null,
          },
        );
      }
      const result = await repo.voidRate(
        rateId,
        { voidedBy: actor.user_id, voidReason: input.reason.trim() },
        tx,
      );
      if (result.count !== 1)
        throw new PayrollError('RATE_ALREADY_VOIDED', 'This rate was already voided', 409);
      const after = await repo.findRate(rateId, tx);
      if (!after) throw new PayrollError('RATE_NOT_FOUND', 'Rate not found', 404);
      const view = toRateView(after);
      await auditOutboxRepository.enqueue(tx, [
        intent(
          actor,
          branchId,
          'PAYROLL_RATE_VOIDED',
          'employee_pay_rate',
          rateId,
          { ...view, employee_id: rate.employeeId },
          toRateView(rate),
        ),
      ]);
      return view;
    }, TX_OPTIONS);
  },

  async report(
    actor: JwtPayload,
    input: PayrollReportQuery,
    limit: number,
  ): Promise<PayrollReportResponse> {
    if (input.branch_id) await assertPayrollScope(actor, input.branch_id);
    else if (actor.role !== ROLES.SUPER_ADMIN)
      throw new PayrollError('BRANCH_REQUIRED', 'Choose an assigned branch', 403);
    if (input.from && input.to && input.from > input.to)
      throw new PayrollError('INVALID_PERIOD', 'The start date must be before the end date', 422);
    const where = {
      branchId: input.branch_id,
      status: input.status,
      periodStart: input.to ? { lte: repo.dateOnly(input.to) } : undefined,
      periodEnd: input.from ? { gte: repo.dateOnly(input.from) } : undefined,
    };
    const skip = input.format ? 0 : (input.page - 1) * limit;
    const orderBy = [
      { periodStart: 'desc' },
      { branchId: 'asc' },
      { id: 'asc' },
    ] satisfies Prisma.PayrollRunOrderByWithRelationInput[];
    return prisma.$transaction(
      async (tx) => {
        if (input.status === 'draft') {
          const runs = await tx.payrollRun.findMany({
            where,
            include: {
              branch: { select: { name: true } },
              employee: { select: { firstName: true, lastName: true, employeeCode: true } },
            },
            orderBy,
            skip,
            take: limit + 1,
          });
          return {
            rows: runs.slice(0, limit).map((run) => ({
              run: toRunSummary(run),
              branch_name: run.branch.name,
              employee: null,
              employee_name: run.employee ? fullName(run.employee) : null,
            })),
            has_more: runs.length > limit,
            finalized_total: null,
          };
        }
        const [lines, total] = await Promise.all([
          tx.payrollRunLine.findMany({
            where: { run: where },
            include: { run: { include: { branch: { select: { name: true } } } } },
            orderBy: [
              { run: { periodStart: 'desc' } },
              { runId: 'asc' },
              { employeeName: 'asc' },
              { id: 'asc' },
            ],
            skip,
            take: limit + 1,
          }),
          input.status === 'finalized'
            ? tx.payrollRunLine.aggregate({
                where: { run: where },
                _sum: { calculatedTotal: true },
              })
            : null,
        ]);
        return {
          rows: lines.slice(0, limit).map((line) => ({
            run: toRunSummary(line.run),
            branch_name: line.run.branchNameSnapshot ?? line.run.branch.name,
            employee: line.details as unknown as PayrollEmployeeResult,
          })),
          has_more: lines.length > limit,
          finalized_total: total ? (total._sum.calculatedTotal?.toFixed(2) ?? '0.00') : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  },

  async listRoster(
    actor: JwtPayload,
    branchId: string,
    input: PayrollRosterQuery,
  ): Promise<PayrollRosterResponse> {
    await assertPayrollScope(actor, branchId);
    const policy =
      (await repo.findEffectivePolicy(branchId, repo.dateOnly(input.period_start))) ??
      (await repo.findLegacyPolicy(branchId));
    if (
      !policy ||
      !isPolicyPeriod(
        { start: input.period_start, end: input.period_end },
        { periodType: policy.periodType, semiMonthlyFirstEndDay: policy.semiMonthlyFirstEndDay },
      )
    )
      throw new PayrollError('INVALID_PERIOD', 'Choose a configured pay period', 422);
    const window = periodWindow(input.period_start, input.period_end, policy.timezone);
    const people = await repo.findRoster(branchId, input, window.from, window.to);
    const selected = people.slice(0, 25);
    const waiting = selected.filter(
      (person) =>
        person.payrollRunLines.length === 0 &&
        (person._count.attendanceRecords > 0 || person.employeePayrollRuns.length > 0),
    );
    const scope = waiting.map((person) => person.id);
    const drafts = waiting.flatMap((person) => person.employeePayrollRuns.map((run) => run.id));
    const [records, employees, others, rates, restSchedules, adjustmentRows, resolutions] =
      scope.length > 0
        ? await Promise.all([
            repo.findBranchRecords(branchId, window.from, window.to, prisma, scope),
            repo.findEmployeesForCalc(scope, branchId),
            repo.findEmployeeRecordsNear(
              scope,
              new Date(window.from.getTime() - OVERLAP_MARGIN_MS),
              new Date(window.to.getTime() + OVERLAP_MARGIN_MS),
            ),
            repo.listLiveRates(branchId, scope),
            repo.findRestDatesForEmployees(branchId, scope, input.period_start, input.period_end),
            prisma.payrollAdjustment.findMany({ where: { runId: { in: drafts } } }),
            prisma.payrollIssueResolution.findMany({ where: { runId: { in: drafts } } }),
          ])
        : ([[], [], [], [], new Map(), [], []] as const);
    const legacyMinutes =
      policy.regularShiftMinutes ??
      (await settingsService.getRegularShiftMinutes(branchId, undefined, true));
    return {
      has_more: people.length > 25,
      rows: selected.map((person) => {
        const line = person.payrollRunLines[0];
        const draft = person.employeePayrollRuns[0];
        const calc = scope.includes(person.id)
          ? calculateFromSources({
              policy,
              periodStart: input.period_start,
              periodEnd: input.period_end,
              regularShiftMinutes: legacyMinutes,
              employeeWorkflow: true,
              records: records.filter((entry) => entry.employeeId === person.id),
              employees: employees.filter((entry) => entry.id === person.id),
              others: others.filter((entry) => entry.employeeId === person.id),
              rates: rates.filter((entry) => entry.employeeId === person.id),
              restSchedule: restSchedules.get(person.id),
              adjustmentRows: adjustmentRows.filter((entry) => entry.runId === draft?.id),
              resolutions: resolutions.filter((entry) => entry.runId === draft?.id),
            })
          : null;
        const result =
          (line?.details as unknown as PayrollEmployeeResult | undefined) ?? calc?.employees[0];
        const days = result?.days;
        const deleted = person.accountDeletedAt || person.account?.deletedAt;
        const active =
          person.account?.isActive &&
          person.account.status === 'active' &&
          person.account.branchAssignments.length > 0;
        return {
          employee_id: person.id,
          name: line?.employeeName ?? fullName(person),
          account_status: deleted ? 'deleted' : active ? 'active' : 'inactive',
          has_attendance: person._count.attendanceRecords > 0,
          run_id: line?.runId ?? draft?.id ?? null,
          status: line ? 'finalized' : draft ? 'draft' : null,
          revision_run_id: line && draft ? draft.id : null,
          needs_review: !line && Boolean(calc && (!calc.canFinalize || !policy.effectiveFrom)),
          calculated_total:
            line?.calculatedTotal.toFixed(2) ??
            (calc?.canFinalize && policy.effectiveFrom ? (result?.calculated_total ?? null) : null),
          worked_ms:
            days?.reduce((sum, day) => sum + day.worked_ms, 0) ??
            result?.shifts.reduce(
              (sum, shift) => sum + Math.max(0, shift.span_ms - shift.break_ms),
              0,
            ) ??
            null,
          regular_ms:
            policy.effectiveFrom || line
              ? (days?.reduce((sum, day) => sum + day.regular_ms, 0) ?? null)
              : null,
          overtime_ms:
            policy.effectiveFrom || line
              ? (days?.reduce((sum, day) => sum + day.overtime_ms, 0) ?? null)
              : null,
        };
      }),
    };
  },

  async saveRestSchedule(actor: JwtPayload, branchId: string, input: PayrollRestScheduleInput) {
    await assertSupervisorPayrollScope(actor, branchId);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      if (
        !(await tx.userBranchAssignment.findFirst({
          where: {
            userId: input.employee_id,
            branchId,
            removedAt: null,
            user: { role: 'staff', deletedAt: null },
          },
        }))
      ) {
        throw new PayrollError(
          'EMPLOYEE_NOT_IN_BRANCH',
          'Choose an employee assigned to this branch',
          404,
        );
      }
      const effective = repo.dateOnly(input.effective_from);
      const current = await tx.payrollRestSchedule.findFirst({
        where: { branchId, employeeId: input.employee_id },
        orderBy: { effectiveFrom: 'desc' },
      });
      if (current && current.effectiveFrom >= effective)
        throw new PayrollError(
          'STALE_SCHEDULE',
          'Choose a date after the latest recurring schedule',
          409,
        );
      await assertRestDatesOpen(tx, branchId, input.employee_id, effective, null);
      const schedule = await tx.payrollRestSchedule.create({
        data: {
          branchId,
          employeeId: input.employee_id,
          effectiveFrom: effective,
          weekdays: input.weekdays,
          reason: input.reason,
          createdBy: actor.user_id,
        },
      });
      await auditOutboxRepository.enqueue(tx, [
        intent(
          actor,
          branchId,
          'PAYROLL_REST_SCHEDULE_SAVED',
          'payroll_rest_schedule',
          schedule.id,
          schedule,
          current,
        ),
      ]);
      return schedule;
    }, TX_OPTIONS);
  },

  async listRestRequests(actor: JwtPayload, branchId: string, input: PayrollRosterQuery) {
    await assertSupervisorPayrollScope(actor, branchId);
    if (input.period_start > input.period_end)
      throw new PayrollError('INVALID_PERIOD', 'Choose an ordered date range', 422);
    return (await repo.findRestRequests(branchId, input.period_start, input.period_end)).map(
      restRequestView,
    );
  },

  async createRestRequest(actor: JwtPayload, branchId: string, input: PayrollRestRequestInput) {
    await assertSupervisorPayrollScope(actor, branchId);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const dates = input.changes.map((change) => change.date).sort();
      const [start] = dates;
      const end = dates.at(-1);
      if (!start || !end)
        throw new PayrollError('INVALID_REST_CHANGE', 'Choose a date for the rest-day change', 422);
      if (repo.dateOnly(end).getTime() - repo.dateOnly(start).getTime() > 31 * 86_400_000) {
        throw new PayrollError('INVALID_REST_CHANGE', 'Keep rest-day changes within 31 days', 422);
      }
      const changes: PayrollRestRequestView['changes'] = [];
      for (const change of input.changes) {
        const day = repo.dateOnly(change.date);
        const policy = await repo.findEffectivePolicy(branchId, day, tx);
        if (
          !(await repo.employeeInPeriod(
            branchId,
            change.employee_id,
            change.date,
            change.date,
            policy?.timezone,
            tx,
          ))
        ) {
          throw new PayrollError(
            'EMPLOYEE_NOT_IN_BRANCH',
            'Each employee must belong to this branch',
            404,
          );
        }
        await assertRestDatesOpen(tx, branchId, change.employee_id, day, day);
        const schedule = await repo.findRestDates(
          branchId,
          change.employee_id,
          change.date,
          change.date,
          tx,
        );
        if (
          !schedule.dates ||
          schedule.pendingDates.size > 0 ||
          schedule.dates.has(change.date) === change.rest_day
        ) {
          throw new PayrollError(
            'REST_CHANGE_CONFLICT',
            'Configure the schedule first and resolve conflicting requests before proposing a change',
            409,
          );
        }
        changes.push({ ...change, original_rest_day: schedule.dates.has(change.date) });
      }
      const employees = new Set(changes.map((change) => change.employee_id));
      if (
        employees.size === 1 &&
        changes.length > 1 &&
        (changes.length !== 2 || changes[0]?.rest_day === changes[1]?.rest_day)
      ) {
        throw new PayrollError(
          'INVALID_REST_SWAP',
          'A rest-day move needs one original rest date and one replacement date',
          422,
        );
      }
      if (
        employees.size > 1 &&
        (employees.size !== 2 ||
          changes.length !== 4 ||
          new Set(dates).size !== 2 ||
          [...employees].some(
            (id) =>
              changes.filter((change) => change.employee_id === id).length !== 2 ||
              !changes.some((change) => change.employee_id === id && change.rest_day),
          ) ||
          [...new Set(dates)].some(
            (date) =>
              changes.filter((change) => change.date === date && change.rest_day).length !== 1,
          ))
      )
        throw new PayrollError(
          'INVALID_REST_SWAP',
          'An exchange needs reciprocal work/rest changes on the same two dates for both employees',
          422,
        );
      const request = await tx.payrollRestRequest.create({
        data: {
          branchId,
          changes,
          firstDate: repo.dateOnly(start),
          lastDate: repo.dateOnly(end),
          reason: input.reason,
          requestedBy: actor.user_id,
        },
      });
      const view = restRequestView(request);
      await auditOutboxRepository.enqueue(tx, [
        intent(actor, branchId, 'PAYROLL_REST_REQUESTED', 'payroll_rest_request', request.id, view),
      ]);
      return view;
    }, TX_OPTIONS);
  },

  async decideRestRequest(
    actor: JwtPayload,
    branchId: string,
    requestId: string,
    input: PayrollRestDecisionInput,
  ) {
    await assertSupervisorPayrollScope(actor, branchId);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const request = await tx.payrollRestRequest.findFirst({ where: { id: requestId, branchId } });
      if (!request || request.decision)
        throw new PayrollError(
          'STALE_REST_REQUEST',
          'This request is unavailable or already decided',
          409,
        );
      const original = restRequestView(request);
      if (input.decision === 'approve') {
        for (const change of original.changes) {
          const day = repo.dateOnly(change.date);
          await assertRestDatesOpen(tx, branchId, change.employee_id, day, day);
          const schedule = await repo.findRestDates(
            branchId,
            change.employee_id,
            change.date,
            change.date,
            tx,
          );
          if (!schedule.dates || schedule.dates.has(change.date) !== change.original_rest_day) {
            throw new PayrollError(
              'STALE_SCHEDULE',
              'The original schedule changed. Reject this request and record a new one.',
              409,
            );
          }
        }
      }
      const updated = await tx.payrollRestRequest.update({
        where: { id: request.id },
        data: {
          decision: input.decision,
          decidedBy: actor.user_id,
          decidedAt: new Date(),
          decisionReason: input.reason,
        },
      });
      const view = restRequestView(updated);
      await auditOutboxRepository.enqueue(tx, [
        intent(
          actor,
          branchId,
          'PAYROLL_REST_DECIDED',
          'payroll_rest_request',
          request.id,
          view,
          original,
        ),
      ]);
      return view;
    }, TX_OPTIONS);
  },

  // ------------------------------------------------------------------ runs

  async listPeriods(actor: JwtPayload, branchId: string): Promise<PayrollPeriodsResponse> {
    await assertPayrollScope(actor, branchId);
    const [history, runs] = await Promise.all([
      repo.listPolicies(branchId),
      repo.listRuns(branchId),
    ]);
    const summaries = runs.map(toRunSummary);
    const policy = history[0];
    if (!policy) return { configured: false, periods: [], runs: summaries };
    const dated = history
      .flatMap((policy) =>
        policy.effectiveFrom ? [{ date: dateKeyOf(policy.effectiveFrom), policy }] : [],
      )
      .sort((a, b) => b.date.localeCompare(a.date) || b.policy.version - a.policy.version);
    const legacy = history.find((entry) => !entry.effectiveFrom);
    const today = businessDateKey(new Date(), policy.timezone);
    let cursor = today;
    const periods: PayrollPeriodsResponse['periods'] = [];
    for (let i = 0; i < 12; i += 1) {
      const effective = dated.find((entry) => entry.date <= cursor)?.policy ?? legacy;
      if (!effective) break;
      const p = periodContaining(cursor, effective);
      periods.push({
        period_start: p.start,
        period_end: p.end,
        label: `${p.start} to ${p.end}`,
        runs: summaries.filter((r) => r.period_start === p.start && r.period_end === p.end),
      });
      cursor = addDays(p.start, -1);
    }
    return { configured: true, periods, runs: summaries };
  },

  async createRun(
    actor: JwtPayload,
    branchId: string,
    input: PayrollRunCreateInput,
  ): Promise<{ run: PayrollRunSummary; created: boolean }> {
    await assertPayrollScope(actor, branchId);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const employeeId = input.employee_id ?? null;
      const policy = employeeId
        ? ((await repo.findEffectivePolicy(branchId, repo.dateOnly(input.period_start), tx)) ??
          (await repo.findLegacyPolicy(branchId, tx)))
        : await repo.findLegacyPolicy(branchId, tx);
      if (employeeId) {
        if (actor.role !== ROLES.SUPERVISOR)
          throw new PayrollError(
            'INSUFFICIENT_PERMISSIONS',
            'Only supervisors may prepare employee payroll',
            403,
          );
        if (
          !(await repo.employeeInPeriod(
            branchId,
            employeeId,
            input.period_start,
            input.period_end,
            policy?.timezone,
            tx,
          ))
        ) {
          throw new PayrollError(
            'EMPLOYEE_NOT_IN_BRANCH',
            'Employee has no assignment or payroll history for this branch and cutoff',
            404,
          );
        }
      }
      if (
        !employeeId &&
        (await repo.findEffectivePolicy(branchId, repo.dateOnly(input.period_start), tx))
      ) {
        throw new PayrollError(
          'EMPLOYEE_PAYROLL_REQUIRED',
          'Use the employee payroll workflow for this cutoff',
          409,
        );
      }
      if (!policy)
        throw new PayrollError(
          'POLICY_MISSING',
          "Set up this branch's payroll policy first (Pay settings).",
          409,
        );
      const rule = {
        periodType: policy.periodType,
        semiMonthlyFirstEndDay: policy.semiMonthlyFirstEndDay,
      };
      if (!isPolicyPeriod({ start: input.period_start, end: input.period_end }, rule)) {
        throw new PayrollError(
          'INVALID_PERIOD',
          "That date range is not a pay period under this branch's settings",
          422,
        );
      }
      const start = repo.dateOnly(input.period_start);
      const end = repo.dateOnly(input.period_end);
      const finalized = await repo.findOverlappingFinalized(branchId, start, end, tx, employeeId);
      if (finalized.length > 0) {
        throw new PayrollError(
          'PERIOD_ALREADY_FINALIZED',
          'Payroll for this period is already finalized. Open it and use Revise to correct it.',
          409,
          {
            run_ids: finalized.map((r) => r.id),
          },
        );
      }
      const existing = await repo.findDraftForPeriod(branchId, start, end, tx, employeeId);
      if (existing) return { run: toRunSummary(existing), created: false };
      const run = await repo.createRun(
        { branchId, employeeId, periodStart: start, periodEnd: end, createdBy: actor.user_id },
        tx,
      );
      await auditOutboxRepository.enqueue(tx, [
        intent(actor, branchId, 'PAYROLL_DRAFT_CREATED', 'payroll_run', run.id, toRunSummary(run)),
      ]);
      return { run: toRunSummary(run), created: true };
    }, TX_OPTIONS);
  },

  async getRun(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    employeeId?: string,
  ): Promise<PayrollRunDetail> {
    const branch = await assertPayrollScope(actor, branchId);
    const run = await loadRunInBranch(branchId, runId);
    return payrollService.buildDetail(run, branch.name, employeeId ?? run.employeeId);
  },

  /** Draft → live recalculation; finalized/superseded → the stored snapshot, never recalculated. */
  async buildDetail(
    run: PayrollRun,
    branchName: string,
    employeeFilter: string | null,
  ): Promise<PayrollRunDetail> {
    const summary = toRunSummary(run);
    if (run.status === 'draft' || run.status === 'discarded') {
      const { calc, policy } = await computeRun(
        run,
        await settingsService.getRegularShiftMinutes(run.branchId, undefined, true),
      );
      const employees = employeeFilter
        ? calc.employees.filter((e) => e.employee_id === employeeFilter)
        : calc.employees;
      return {
        ...summary,
        branch_name: branchName,
        basis: 'live',
        calculated_at: new Date().toISOString(),
        fingerprint: run.status === 'draft' ? calc.fingerprint : null,
        policy: policy ? toPolicyView(policy) : null,
        totals: employeeFilter ? sumTotals(employees) : calc.totals,
        employees,
        issues: filterIssues(calc.issues, employeeFilter),
        blocking_count: calc.blockingCount,
        can_finalize: run.status === 'draft' && calc.canFinalize,
        exclusions: run.employeeId ? EMPLOYEE_EXCLUSIONS : PAYROLL_EXCLUSIONS,
        total_label: PAYROLL_TOTAL_LABEL,
        source_changes: [],
        employee_filter: employeeFilter,
      };
    }

    const lines = await repo.listLines(run.id);
    const allEmployees = lines.map((l) => l.details as unknown as PayrollEmployeeResult);
    const employees = employeeFilter
      ? allEmployees.filter((e) => e.employee_id === employeeFilter)
      : allEmployees;
    const issues = (run.issueSnapshot as unknown as PayrollIssue[] | null) ?? [];
    const totals: PayrollTotals = employeeFilter
      ? sumTotals(employees)
      : {
          basic_pay: run.basicPayTotal?.toFixed(2) ?? '0.00',
          earnings_adjustments: run.earningsTotal?.toFixed(2) ?? '0.00',
          deductions: run.deductionsTotal?.toFixed(2) ?? '0.00',
          calculated_total: run.calculatedTotal?.toFixed(2) ?? '0.00',
          payable_ms: lines.reduce((sum, l) => sum + Number(l.payableMs), 0),
        };
    return {
      ...summary,
      branch_name: run.branchNameSnapshot ?? branchName,
      basis: 'finalized_snapshot',
      calculated_at: run.finalizedAt?.toISOString() ?? run.updatedAt.toISOString(),
      fingerprint: run.fingerprint,
      policy: (run.policySnapshot as unknown as PayrollPolicyView | null) ?? null,
      totals,
      employees,
      issues: filterIssues(issues, employeeFilter),
      blocking_count: 0,
      can_finalize: false,
      exclusions: run.employeeId ? EMPLOYEE_EXCLUSIONS : PAYROLL_EXCLUSIONS,
      total_label: PAYROLL_TOTAL_LABEL,
      source_changes:
        run.status === 'finalized' ? await payrollService.sourceChanges(run, employeeFilter) : [],
      employee_filter: employeeFilter,
    };
  },

  /** Attendance that changed after this run was finalized. Informational: the snapshot itself never changes. */
  async sourceChanges(
    run: PayrollRun,
    employeeFilter: string | null,
  ): Promise<PayrollRunDetail['source_changes']> {
    const claims = await repo.listClaims(run.id);
    const ids = claims.map((c) => c.attendanceRecordId);
    const changes: PayrollRunDetail['source_changes'] = [];
    if (ids.length > 0 && run.finalizedAt) {
      const finalizedAt = run.finalizedAt.getTime();
      const records = await repo.findRecordsByIds(ids);
      for (const r of records) {
        if (r.deletedAt)
          changes.push({
            attendance_record_id: r.id,
            employee_id: r.employeeId,
            change: 'Corrected or removed after finalization',
          });
        else if (r.updatedAt.getTime() > finalizedAt)
          changes.push({
            attendance_record_id: r.id,
            employee_id: r.employeeId,
            change: 'Changed after finalization',
          });
      }
    }
    const policy = (run.policySnapshot as unknown as PayrollPolicyView | null) ?? null;
    if (policy && run.finalizedAt) {
      const finalizedAt = run.finalizedAt.getTime();
      const [from, to] = windowArgs(
        dateKeyOf(run.periodStart),
        dateKeyOf(run.periodEnd),
        policy.timezone,
      );
      const claimed = new Set(ids);
      const current = await repo.findBranchRecords(
        run.branchId,
        from,
        to,
        prisma,
        run.employeeId ? [run.employeeId] : undefined,
      );
      // Only rows written after finalization: unclaimed rows that already existed (e.g. non-staff attendance) are not changes.
      for (const r of current) {
        if (!claimed.has(r.id) && r.updatedAt.getTime() > finalizedAt) {
          changes.push({
            attendance_record_id: r.id,
            employee_id: r.employeeId,
            change: 'Attendance added or corrected after finalization (not in this payroll)',
          });
        }
      }
    }
    return employeeFilter ? changes.filter((c) => c.employee_id === employeeFilter) : changes;
  },

  async addAdjustment(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    input: PayrollAdjustmentCreateInput,
  ): Promise<PayrollAdjustmentView> {
    await assertPayrollScope(actor, branchId);
    const name = await actorName(actor);
    const regularShiftMinutes = await settingsService.getRegularShiftMinutes(
      branchId,
      undefined,
      true,
    );
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const run = await loadRunInBranch(branchId, runId, tx);
      if (run.employeeId && actor.role !== ROLES.SUPERVISOR)
        throw new PayrollError(
          'INSUFFICIENT_PERMISSIONS',
          'Only supervisors may edit employee payroll',
          403,
        );
      if (run.status !== 'draft')
        throw new PayrollError('RUN_NOT_DRAFT', 'Adjustments can only be added to a draft', 409);
      const { calc } = await computeRun(run, regularShiftMinutes, tx);
      if (
        !calc.employees.some(
          (e) =>
            e.employee_id === input.employee_id &&
            (!run.employeeId || e.shifts.length > 0 || e.adjustments.length > 0),
        )
      ) {
        throw new PayrollError(
          'EMPLOYEE_NOT_IN_RUN',
          'This employee has no attendance at this branch in this period',
          404,
        );
      }
      const amount = parsePesoToCentavos(input.amount);
      if (amount <= 0n)
        throw new PayrollError('INVALID_AMOUNT', 'The amount must be more than zero', 422);
      const created = await repo.createAdjustment(
        {
          runId,
          employeeId: input.employee_id,
          kind: input.kind,
          category: input.category,
          amount: formatCentavos(amount),
          reason: input.reason.trim(),
          documentationRef: input.documentation_ref?.trim() || null,
          createdBy: actor.user_id,
          createdByName: name,
        },
        tx,
      );
      await repo.touchRun(runId, tx);
      const view: PayrollAdjustmentView = {
        id: created.id,
        kind: created.kind,
        category: created.category,
        amount: created.amount.toFixed(2),
        reason: created.reason,
        documentation_ref: created.documentationRef,
        copied_from_id: null,
        created_by_name: created.createdByName,
        created_at: created.createdAt.toISOString(),
        voided_at: null,
        void_reason: null,
      };
      await auditOutboxRepository.enqueue(tx, [
        intent(actor, branchId, 'PAYROLL_ADJUSTMENT_ADDED', 'payroll_adjustment', created.id, {
          ...view,
          run_id: runId,
          employee_id: input.employee_id,
        }),
      ]);
      return view;
    }, TX_OPTIONS);
  },

  async voidAdjustment(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    adjustmentId: string,
    reason: string,
  ): Promise<{ id: string; voided: true }> {
    await assertPayrollScope(actor, branchId);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const run = await loadRunInBranch(branchId, runId, tx);
      if (run.employeeId && actor.role !== ROLES.SUPERVISOR)
        throw new PayrollError(
          'INSUFFICIENT_PERMISSIONS',
          'Only supervisors may edit employee payroll',
          403,
        );
      if (run.status !== 'draft')
        throw new PayrollError('RUN_NOT_DRAFT', 'Adjustments can only be changed on a draft', 409);
      const adjustment = await repo.findAdjustment(adjustmentId, tx);
      if (!adjustment || adjustment.runId !== runId)
        throw new PayrollError('ADJUSTMENT_NOT_FOUND', 'Adjustment not found', 404);
      const result = await repo.voidAdjustment(
        adjustmentId,
        { voidedBy: actor.user_id, voidReason: reason.trim() },
        tx,
      );
      if (result.count !== 1)
        throw new PayrollError(
          'ADJUSTMENT_ALREADY_VOIDED',
          'This adjustment was already voided',
          409,
        );
      await repo.touchRun(runId, tx);
      await auditOutboxRepository.enqueue(tx, [
        intent(
          actor,
          branchId,
          'PAYROLL_ADJUSTMENT_VOIDED',
          'payroll_adjustment',
          adjustmentId,
          { run_id: runId, reason: reason.trim() },
          {
            kind: adjustment.kind,
            amount: adjustment.amount.toFixed(2),
            employee_id: adjustment.employeeId,
          },
        ),
      ]);
      return { id: adjustmentId, voided: true as const };
    }, TX_OPTIONS);
  },

  async previewAttendance(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    input: PayrollAttendancePreviewInput,
  ) {
    await assertSupervisorPayrollScope(actor, branchId);
    const regular = await settingsService.getRegularShiftMinutes(branchId, undefined, true);
    try {
      return await prisma.$transaction(async (tx) => {
        await repo.lock(tx, payrollBranchLockId(branchId));
        const run = await loadRunInBranch(branchId, runId, tx);
        if (!run.employeeId || run.status !== 'draft')
          throw new PayrollError('RUN_NOT_DRAFT', 'Select an employee draft', 409);
        await repo.lock(tx, attendanceOpenSessionLockId(run.employeeId));
        const { calc } = await computeRun(run, regular, tx);
        if (calc.fingerprint !== input.expected_fingerprint)
          throw new PayrollError('STALE_PREVIEW', 'Reload the current payroll preview', 409);
        const revised = await computeRun(run, regular, tx, undefined, input);
        const current = calc.totals.calculated_total;
        const proposed = revised.calc.totals.calculated_total;
        return {
          current,
          proposed,
          difference: formatCentavos(decimalToCentavos(proposed) - decimalToCentavos(current)),
        };
      }, TX_OPTIONS);
    } catch (error) {
      if (error instanceof AttendanceError)
        throw new PayrollError(error.code, error.message, error.statusCode, error.details);
      throw error;
    }
  },

  async previewResolution(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    input: PayrollResolutionCreateInput,
  ) {
    await assertSupervisorPayrollScope(actor, branchId);
    const name = await actorName(actor);
    const regular = await settingsService.getRegularShiftMinutes(branchId, undefined, true);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const run = await loadRunInBranch(branchId, runId, tx);
      if (!run.employeeId || run.status !== 'draft')
        throw new PayrollError('RUN_NOT_DRAFT', 'Select an employee draft', 409);
      await repo.lock(tx, attendanceOpenSessionLockId(run.employeeId));
      const { calc } = await computeRun(run, regular, tx);
      const result = await computeRun(run, regular, tx, payrollDecision(calc, input, name));
      const current = calc.totals.calculated_total;
      const proposed = result.calc.totals.calculated_total;
      return {
        current,
        proposed,
        difference: formatCentavos(decimalToCentavos(proposed) - decimalToCentavos(current)),
      };
    }, TX_OPTIONS);
  },

  async addResolution(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    input: PayrollResolutionCreateInput,
  ): Promise<{ issue_key: string }> {
    await assertPayrollScope(actor, branchId);
    const name = await actorName(actor);
    const regularShiftMinutes = await settingsService.getRegularShiftMinutes(
      branchId,
      undefined,
      true,
    );
    try {
      return await prisma.$transaction(async (tx) => {
        await repo.lock(tx, payrollBranchLockId(branchId));
        const run = await loadRunInBranch(branchId, runId, tx);
        if (run.employeeId && actor.role !== ROLES.SUPERVISOR)
          throw new PayrollError(
            'INSUFFICIENT_PERMISSIONS',
            'Only supervisors may edit employee payroll',
            403,
          );
        if (run.status !== 'draft')
          throw new PayrollError('RUN_NOT_DRAFT', 'Issues can only be resolved on a draft', 409);
        if (run.employeeId) await repo.lock(tx, attendanceOpenSessionLockId(run.employeeId));
        const { calc } = await computeRun(run, regularShiftMinutes, tx);
        const issue = calc.issues.find((i) => i.key === input.issue_key);
        if (
          !issue ||
          (issue.severity !== 'special_pay' && !(run.employeeId && issue.code === 'REST_DAY_WORK'))
        ) {
          throw new PayrollError(
            'ISSUE_NOT_RESOLVABLE',
            'Only an open special-pay issue on this draft can be resolved with a note',
            422,
          );
        }
        if (run.employeeId) {
          const approval = payrollDecision(calc, input, name);
          const data = {
            note: approval.note,
            createdBy: actor.user_id,
            createdByName: name,
            createdAt: approval.at,
            decision: approval.decision,
            sourceFingerprint: approval.sourceFingerprint,
            approvedMs: approval.approvedMs == null ? null : BigInt(approval.approvedMs),
          };
          await tx.payrollIssueResolution.upsert({
            where: { runId_issueKey: { runId, issueKey: input.issue_key } },
            update: data,
            create: { runId, issueKey: input.issue_key, ...data },
          });
        } else {
          await repo.createResolution(
            {
              runId,
              issueKey: input.issue_key,
              note: input.note.trim(),
              createdBy: actor.user_id,
              createdByName: name,
            },
            tx,
          );
        }
        await repo.touchRun(runId, tx);
        await auditOutboxRepository.enqueue(tx, [
          intent(
            actor,
            branchId,
            'PAYROLL_ISSUE_RESOLVED',
            'payroll_run',
            runId,
            {
              issue_key: input.issue_key,
              code: issue.code,
              note: input.note.trim(),
              decision: input.decision,
              approved_minutes: input.approved_minutes,
              source_fingerprint: issue.source_fingerprint,
            },
            issue.resolution,
          ),
        ]);
        return { issue_key: input.issue_key };
      }, TX_OPTIONS);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new PayrollError(
          'ISSUE_ALREADY_RESOLVED',
          'This issue already has a resolution note',
          409,
        );
      throw error;
    }
  },

  /**
   * Atomic finalization. Under the per-branch lock and inside one
   * transaction: re-read the run, recalculate from current inputs, refuse
   * if the reviewer's fingerprint no longer matches (stale preview), if
   * anything blocks, or if a finalized run already covers an overlapping
   * period; otherwise write the immutable lines, snapshots and attendance
   * claims, supersede the original (for a revision) and mark finalized.
   */
  async finalize(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    input: PayrollFinalizeInput,
  ): Promise<PayrollRunSummary> {
    const branch = await assertPayrollScope(actor, branchId);
    const name = await actorName(actor);
    const regularShiftMinutes = await settingsService.getRegularShiftMinutes(
      branchId,
      undefined,
      true,
    );
    try {
      return await prisma.$transaction(async (tx) => {
        await repo.lock(tx, payrollBranchLockId(branchId));
        const run = await loadRunInBranch(branchId, runId, tx);
        if (run.employeeId) {
          if (actor.role !== ROLES.SUPERVISOR)
            throw new PayrollError(
              'INSUFFICIENT_PERMISSIONS',
              'Only supervisors may finalize employee payroll',
              403,
            );
          if (
            run.fingerprint === input.expected_fingerprint &&
            (run.status === 'finalized' || run.status === 'superseded')
          )
            return toRunSummary(run);
          await repo.lock(tx, attendanceOpenSessionLockId(run.employeeId));
        }
        if (run.status !== 'draft')
          throw new PayrollError('RUN_NOT_DRAFT', `This payroll is already ${run.status}`, 409, {
            status: run.status,
          });

        if (
          !run.employeeId &&
          !run.revisionOfId &&
          (await repo.findEffectivePolicy(branchId, run.periodStart, tx))
        ) {
          throw new PayrollError(
            'EMPLOYEE_PAYROLL_REQUIRED',
            'Use the employee payroll workflow for this cutoff',
            409,
          );
        }
        const { calc, policy } = await computeRun(run, regularShiftMinutes, tx);
        if (calc.fingerprint !== input.expected_fingerprint) {
          throw new PayrollError(
            'STALE_PREVIEW',
            'Attendance, rates, settings or adjustments changed since you reviewed this draft. Review the updated figures, then finalize again.',
            409,
            {
              current_fingerprint: calc.fingerprint,
            },
          );
        }
        if (!calc.canFinalize || !policy) {
          throw new PayrollError(
            'BLOCKING_ISSUES',
            'Resolve the blocking issues before finalizing',
            409,
            { blocking_count: calc.blockingCount },
          );
        }

        const overlapping = (
          await repo.findOverlappingFinalized(
            branchId,
            run.periodStart,
            run.periodEnd,
            tx,
            run.employeeId,
          )
        ).filter((r) => r.id !== run.revisionOfId);
        if (overlapping.length > 0) {
          throw new PayrollError(
            'PERIOD_ALREADY_FINALIZED',
            'A finalized payroll already covers part of this period',
            409,
            { run_ids: overlapping.map((r) => r.id) },
          );
        }

        const intents: AuditIntent[] = [];
        if (run.revisionOfId) {
          const superseded = await repo.supersedeRun(run.revisionOfId, run.id, tx);
          if (superseded.count !== 1)
            throw new PayrollError(
              'ORIGINAL_NOT_FINALIZED',
              'The payroll this revision corrects is no longer finalized',
              409,
            );
          await repo.releaseClaims(run.revisionOfId, tx);
          intents.push(
            intent(actor, branchId, 'PAYROLL_SUPERSEDED', 'payroll_run', run.revisionOfId, {
              superseded_by_id: run.id,
            }),
          );
        }

        await repo.createLines(
          calc.employees.map((e) => ({
            runId: run.id,
            employeeId: e.employee_id,
            employeeName: e.name,
            employeeCode: e.employee_code,
            payableMs: BigInt(e.payable_ms),
            basicPay: e.basic_pay,
            earningsAdjustments: e.earnings_adjustments,
            deductions: e.deductions,
            calculatedTotal: e.calculated_total,
            details: e as unknown as Prisma.InputJsonValue,
          })),
          tx,
        );
        await repo.createClaims(
          calc.attendanceRecordIds.map((r) => ({
            attendanceRecordId: r.id,
            runId: run.id,
            employeeId: r.employeeId,
          })),
          tx,
        );

        const rateRows = await repo.findRatesByIds(calc.usedRateIds, tx);
        const now = new Date();
        const updated = await repo.finalizeRun(
          run.id,
          {
            finalizedAt: now,
            branchNameSnapshot: branch.name,
            finalizedBy: actor.user_id,
            finalizedByName: name,
            fingerprint: calc.fingerprint,
            policySnapshot: toPolicyView(policy) as unknown as Prisma.InputJsonValue,
            rateSnapshot: rateRows.map((r) => ({
              ...toRateView(r),
              employee_id: r.employeeId,
            })) as unknown as Prisma.InputJsonValue,
            issueSnapshot: calc.issues as unknown as Prisma.InputJsonValue,
            scopeAcknowledgedAt: now,
            basicPayTotal: calc.totals.basic_pay,
            earningsTotal: calc.totals.earnings_adjustments,
            deductionsTotal: calc.totals.deductions,
            calculatedTotal: calc.totals.calculated_total,
          },
          tx,
        );
        if (updated.count !== 1)
          throw new PayrollError(
            'RUN_NOT_DRAFT',
            'This payroll was finalized or discarded by someone else',
            409,
          );
        const finalized = await loadRunInBranch(branchId, runId, tx);
        intents.push(
          intent(actor, branchId, 'PAYROLL_FINALIZED', 'payroll_run', run.id, {
            period_start: dateKeyOf(run.periodStart),
            period_end: dateKeyOf(run.periodEnd),
            fingerprint: calc.fingerprint,
            totals: calc.totals,
            employee_count: calc.employees.length,
            revision_of_id: run.revisionOfId,
            scope_acknowledged: true,
            exclusions: run.employeeId ? EMPLOYEE_EXCLUSIONS : PAYROLL_EXCLUSIONS,
          }),
        );
        await auditOutboxRepository.enqueue(tx, intents);
        return toRunSummary(finalized);
      }, TX_OPTIONS);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new PayrollError(
          'ATTENDANCE_ALREADY_PAID',
          'Some of this attendance is already in another finalized payroll',
          409,
        );
      }
      throw error;
    }
  },

  async discard(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    reason: string,
  ): Promise<PayrollRunSummary> {
    await assertPayrollScope(actor, branchId);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const current = await loadRunInBranch(branchId, runId, tx);
      if (current.employeeId && actor.role !== ROLES.SUPERVISOR)
        throw new PayrollError(
          'INSUFFICIENT_PERMISSIONS',
          'Only supervisors may edit employee payroll',
          403,
        );
      const result = await repo.discardRun(
        runId,
        { discardedBy: actor.user_id, discardReason: reason.trim() },
        tx,
      );
      if (result.count !== 1)
        throw new PayrollError('RUN_NOT_DRAFT', 'Only a draft can be discarded', 409);
      const run = await loadRunInBranch(branchId, runId, tx);
      await auditOutboxRepository.enqueue(tx, [
        intent(actor, branchId, 'PAYROLL_DRAFT_DISCARDED', 'payroll_run', runId, {
          reason: reason.trim(),
        }),
      ]);
      return toRunSummary(run);
    }, TX_OPTIONS);
  },

  /** Correction path for a finalized run: a new draft (adjustments copied). The original stays finalized until the revision is finalized. */
  async revise(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    reason: string,
  ): Promise<PayrollRunSummary> {
    await assertPayrollScope(actor, branchId);
    const name = await actorName(actor);
    try {
      return await prisma.$transaction(async (tx) => {
        await repo.lock(tx, payrollBranchLockId(branchId));
        const original = await loadRunInBranch(branchId, runId, tx);
        if (original.employeeId && actor.role !== ROLES.SUPERVISOR)
          throw new PayrollError(
            'INSUFFICIENT_PERMISSIONS',
            'Only supervisors may revise employee payroll',
            403,
          );
        if (original.status !== 'finalized')
          throw new PayrollError(
            'RUN_NOT_FINALIZED',
            'Only the current finalized payroll can be revised',
            409,
          );
        const draft = await repo.createRun(
          {
            branchId,
            employeeId: original.employeeId,
            periodStart: original.periodStart,
            periodEnd: original.periodEnd,
            createdBy: actor.user_id,
            revisionOfId: original.id,
            revisionNumber: original.revisionNumber + 1,
            revisionReason: reason.trim(),
          },
          tx,
        );
        const adjustments = (await repo.listAdjustments(original.id, tx)).filter(
          (a) => a.voidedAt === null,
        );
        for (const a of adjustments) {
          await repo.createAdjustment(
            {
              runId: draft.id,
              employeeId: a.employeeId,
              kind: a.kind,
              category: a.category,
              amount: a.amount.toFixed(2),
              reason: a.reason,
              documentationRef: a.documentationRef,
              copiedFromId: a.id,
              createdBy: actor.user_id,
              createdByName: name,
            },
            tx,
          );
        }
        await auditOutboxRepository.enqueue(tx, [
          intent(actor, branchId, 'PAYROLL_REVISION_STARTED', 'payroll_run', draft.id, {
            revision_of_id: original.id,
            reason: reason.trim(),
            copied_adjustments: adjustments.length,
          }),
        ]);
        return toRunSummary(draft);
      }, TX_OPTIONS);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new PayrollError(
          'REVISION_EXISTS',
          'A revision draft for this payroll is already open',
          409,
        );
      throw error;
    }
  },

  async markPaid(
    actor: JwtPayload,
    branchId: string,
    runId: string,
    paidReference: string | undefined,
  ): Promise<PayrollRunSummary> {
    await assertPayrollScope(actor, branchId);
    const name = await actorName(actor);
    return prisma.$transaction(async (tx) => {
      await repo.lock(tx, payrollBranchLockId(branchId));
      const current = await loadRunInBranch(branchId, runId, tx);
      if (current.employeeId && actor.role !== ROLES.SUPERVISOR)
        throw new PayrollError(
          'INSUFFICIENT_PERMISSIONS',
          'Only supervisors may edit employee payroll',
          403,
        );
      const result = await repo.markPaid(
        runId,
        { paidBy: actor.user_id, paidByName: name, paidReference: paidReference?.trim() || null },
        tx,
      );
      if (result.count !== 1)
        throw new PayrollError(
          'NOT_PAYABLE',
          'Only a finalized payroll that is not yet marked paid can be marked paid',
          409,
        );
      const run = await loadRunInBranch(branchId, runId, tx);
      await auditOutboxRepository.enqueue(tx, [
        intent(actor, branchId, 'PAYROLL_MARKED_PAID', 'payroll_run', runId, {
          paid_reference: run.paidReference,
          calculated_total: run.calculatedTotal?.toFixed(2) ?? null,
        }),
      ]);
      return toRunSummary(run);
    }, TX_OPTIONS);
  },
};
