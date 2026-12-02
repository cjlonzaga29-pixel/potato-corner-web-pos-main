import { AttendanceError, type ManualOverrideData } from './attendance.types.js';

interface AttendanceCorrectionSource {
  clockInServerTime: Date;
  clockOutServerTime: Date | null;
  breakMinutes: number;
  breaks?: Array<{ startedAt: Date; endedAt: Date | null }>;
}

function recordedBreakMinutes(
  record: AttendanceCorrectionSource,
  clockIn: Date,
  clockOut: Date | null,
): number {
  const breaks = record.breaks ?? [];
  if (breaks.length === 0) return record.breakMinutes;
  const breakMs = breaks.reduce((sum, b) => {
    if (b.endedAt === null) return sum;
    const start = Math.max(b.startedAt.getTime(), clockIn.getTime());
    const end = Math.min(b.endedAt.getTime(), clockOut?.getTime() ?? b.endedAt.getTime());
    return sum + Math.max(0, end - start);
  }, 0);
  return Math.round(breakMs / 60000);
}

export function prepareAttendanceCorrection(
  original: AttendanceCorrectionSource,
  overrideData: ManualOverrideData,
) {
  if (
    original.clockOutServerTime === null &&
    (original.breaks ?? []).some((interval) => interval.endedAt === null)
  ) {
    throw new AttendanceError(
      'BREAK_IN_PROGRESS',
      'End the active break before correcting the shift',
      409,
    );
  }
  const clockInServerTime = overrideData.clockInServerTime ?? original.clockInServerTime;
  const clockOutServerTime =
    overrideData.clockOutServerTime !== undefined
      ? overrideData.clockOutServerTime
      : original.clockOutServerTime;
  // POS-PERF-P54 — break_minutes is only written at clock-out, so a record
  // corrected while still open ("forgot to clock out") holds 0 there even
  // when it has recorded, resumed breaks. The correction has no intervals of
  // its own, so carry the recorded intervals' total (within the corrected
  // shift) — otherwise payroll would pay that break time as work.
  const submitted = overrideData.breakIntervals
    ?.slice()
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  let previousEnd = clockInServerTime.getTime();
  let totalBreakMs = 0;
  for (const interval of submitted ?? []) {
    const start = interval.startedAt.getTime();
    const end = interval.endedAt.getTime();
    if (
      start < previousEnd ||
      end <= start ||
      !clockOutServerTime ||
      end > clockOutServerTime.getTime()
    ) {
      throw new AttendanceError(
        'INVALID_BREAK_INTERVAL',
        'Breaks must be inside the shift and cannot overlap',
        422,
      );
    }
    totalBreakMs += end - start;
    previousEnd = end;
  }
  const intervals = submitted ?? [];
  const breakMinutes = submitted
    ? Math.round(totalBreakMs / 60_000)
    : (overrideData.breakMinutes ??
      recordedBreakMinutes(original, clockInServerTime, clockOutServerTime));
  if (
    clockOutServerTime &&
    (clockOutServerTime <= clockInServerTime ||
      (submitted ? totalBreakMs : breakMinutes * 60_000) >
        clockOutServerTime.getTime() - clockInServerTime.getTime())
  ) {
    throw new AttendanceError(
      'INVALID_ATTENDANCE_INTERVAL',
      'Clock-out must follow clock-in and the break must fit inside the shift',
      422,
    );
  }
  return { clockInServerTime, clockOutServerTime, breakMinutes, intervals };
}
