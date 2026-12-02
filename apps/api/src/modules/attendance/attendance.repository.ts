import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import type { AttendanceListFilters } from './attendance.types.js';

type GpsStatus = 'within_radius' | 'outside_radius' | 'no_gps_data';

interface ClockInRow {
  employeeId: string;
  branchId: string;
  clockInServerTime: Date;
  clockInDeviceTime?: Date;
  clockInGpsLat: number;
  clockInGpsLng: number;
  clockInGpsStatus: GpsStatus;
  clockInTimeFlag: boolean;
}

interface ClockOutRow {
  clockOutServerTime: Date;
  clockOutDeviceTime?: Date;
  clockOutGpsLat?: number;
  clockOutGpsLng?: number;
  breakMinutes: number;
  actualWorkMinutes: number;
  overtimeMinutes: number;
}

interface CreateOverrideRow {
  employeeId: string;
  branchId: string;
  clockInServerTime: Date;
  clockInDeviceTime: Date | null;
  clockInGpsLat: number | null;
  clockInGpsLng: number | null;
  clockInGpsStatus: GpsStatus;
  clockInTimeFlag: boolean;
  clockOutServerTime: Date | null;
  clockOutDeviceTime: Date | null;
  clockOutGpsLat: number | null;
  clockOutGpsLng: number | null;
  breakMinutes: number;
  actualWorkMinutes: number | null;
  overtimeMinutes: number;
  correctedBy: string;
  correctionReason: string;
  originalRecordId: string;
}

/** POS-PERF-P51 — every break interval of a record, oldest first. Small (a handful per shift), so list reads include it directly. */
/**
 * POS-PERF-P66 — attendance names the person through Person (the attribution
 * record), which outlives a deleted account. Live account fields come from
 * its `account`; a deleted account has none, so its status reads null.
 */
const personWithAccountStatus = {
  firstName: true,
  lastName: true,
  employeeCode: true,
  account: { select: { status: true } },
} satisfies Prisma.PersonSelect;

function withLiveAccount(person: {
  firstName: string;
  lastName: string;
  employeeCode: string | null;
  account: { status: string } | null;
}) {
  return {
    firstName: person.firstName,
    lastName: person.lastName,
    employeeId: person.employeeCode,
    status: person.account?.status ?? null,
  };
}

const breaksInclude = {
  select: { id: true, startedAt: true, endedAt: true, endReason: true },
  orderBy: { startedAt: 'asc' },
} satisfies Prisma.AttendanceRecord$breaksArgs;

interface CreateBreakRow {
  attendanceRecordId: string;
  startedAt: Date;
  startedBy: string;
}

interface CloseBreakRow {
  endedAt: Date;
  endedBy: string;
  endReason: 'resumed' | 'clock_out';
}

function dateRangeWhere(from?: Date, to?: Date): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined;
  return { ...(from && { gte: from }), ...(to && { lte: to }) };
}

/**
 * Attendance repository. All Prisma calls for this module live here — the
 * router and service layers never call Prisma directly.
 */
export const attendanceRepository = {
  /** The one open (not clocked out, not soft-deleted) record for an employee — enforces "one open record per employee" at the service layer. */
  findActiveRecord(employeeId: string, tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.attendanceRecord.findFirst({
      where: {
        employeeId,
        clockOutServerTime: null,
        deletedAt: null,
        administrativelyTerminatedAt: null,
      },
      orderBy: { clockInServerTime: 'desc' },
    });
  },

  /**
   * POS-PERF-P51 — the open record plus its open break (if any), in one
   * query. Used by every gate that must tell "working" from "on break":
   * shiftGuard (checkout/sync/hold/proof uploads), select-employee,
   * refresh-employee-session and verify-pos.
   */
  findActiveRecordWithOpenBreak(employeeId: string, tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.attendanceRecord.findFirst({
      where: {
        employeeId,
        clockOutServerTime: null,
        deletedAt: null,
        administrativelyTerminatedAt: null,
      },
      orderBy: { clockInServerTime: 'desc' },
      include: {
        breaks: { where: { endedAt: null }, select: { id: true, startedAt: true }, take: 1 },
      },
    });
  },

  findById(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).attendanceRecord.findUnique({
      where: { id },
      include: { breaks: breaksInclude },
    });
  },

  /** POS-PERF-P51 — all intervals of one record (oldest first), read through the caller's tx so totals are computed under the same lock as the write. */
  findBreaks(attendanceRecordId: string, tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.attendanceBreak.findMany({
      where: { attendanceRecordId },
      orderBy: { startedAt: 'asc' },
    });
  },

  createBreak(data: CreateBreakRow, tx: Prisma.TransactionClient) {
    return tx.attendanceBreak.create({ data });
  },

  /** Closes the break only if it is still open — returns how many rows changed (0 = someone else already closed it). */
  async closeBreak(id: string, data: CloseBreakRow, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.attendanceBreak.updateMany({ where: { id, endedAt: null }, data });
    return result.count;
  },

  /** The record with its full break history — the shape every write endpoint returns. */
  findByIdWithBreaks(id: string, tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.attendanceRecord.findUnique({
      where: { id },
      include: { breaks: breaksInclude },
    });
  },

  findBranchAssignment(employeeId: string, branchId: string) {
    return prisma.userBranchAssignment.findFirst({
      where: { userId: employeeId, branchId, removedAt: null },
    });
  },

  /** Same check as findBranchAssignment but against a set of branch ids — used to test an employee against a supervisor's (or branch's) full accessible-branch scope from lib/branch-access.ts in one query. */
  findBranchAssignmentInBranches(employeeId: string, branchIds: string[]) {
    return prisma.userBranchAssignment.findFirst({
      where: { userId: employeeId, branchId: { in: branchIds }, removedAt: null },
    });
  },

  /** Used to read the branch's configured GPS center + radius for clock-in geofence validation. */
  findBranchById(branchId: string) {
    return prisma.branch.findUnique({ where: { id: branchId } });
  },

  clockIn(data: ClockInRow, tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.attendanceRecord.create({ data });
  },

  clockOut(id: string, data: ClockOutRow, tx?: Prisma.TransactionClient) {
    const client = tx ?? prisma;
    return client.attendanceRecord.update({
      where: { id },
      data,
      include: { breaks: breaksInclude },
    });
  },

  findCorrectionOverlap(
    employeeId: string,
    originalId: string,
    clockIn: Date,
    clockOut: Date | null,
    tx: Prisma.TransactionClient,
  ) {
    return tx.attendanceRecord.findFirst({
      where: {
        employeeId,
        id: { not: originalId },
        deletedAt: null,
        ...(clockOut ? { clockInServerTime: { lt: clockOut } } : {}),
        OR: [{ clockOutServerTime: null }, { clockOutServerTime: { gt: clockIn } }],
      },
      select: { id: true },
    });
  },

  createOverride(
    data: CreateOverrideRow,
    tx?: Prisma.TransactionClient,
    intervals?: Array<{ startedAt: Date; endedAt: Date }>,
  ) {
    return (tx ?? prisma).attendanceRecord.create({
      data: {
        ...data,
        status: 'corrected',
        ...(intervals
          ? {
              breaks: {
                create: intervals.map((interval) => ({
                  ...interval,
                  startedBy: data.correctedBy,
                  endedBy: data.correctedBy,
                  endReason: 'resumed',
                })),
              },
            }
          : {}),
      },
      ...(intervals ? { include: { breaks: breaksInclude } } : {}),
    });
  },

  softDelete(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? prisma).attendanceRecord.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  },

  /**
   * POS-PERF-P40 — Admin cross-branch list. One query filtered by
   * `branchId IN (...)`, so a record is returned at most once even when the
   * selected supervisors' branch assignments overlap. The employee's active
   * assignments are included so the service can apply the exact rule the
   * dashboard's "Staff Clocked In" count uses (countStaffTimedInByBranch).
   */
  async findForAdmin(
    filters: AttendanceListFilters & { branchIds?: string[]; openOnly?: boolean },
  ) {
    const range = filters.openOnly ? undefined : dateRangeWhere(filters.from, filters.to);
    const where: Prisma.AttendanceRecordWhereInput = {
      deletedAt: null,
      ...(filters.branchIds && { branchId: { in: filters.branchIds } }),
      ...(filters.employeeId && { employeeId: filters.employeeId }),
      ...(filters.openOnly && { clockOutServerTime: null, administrativelyTerminatedAt: null }),
      ...(range && { clockInServerTime: range }),
    };

    const [records, total] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where,
        include: {
          employee: {
            select: {
              firstName: true,
              lastName: true,
              employeeCode: true,
              account: {
                select: {
                  status: true,
                  isActive: true,
                  branchAssignments: { where: { removedAt: null }, select: { branchId: true } },
                },
              },
            },
          },
          // POS-PERF-P67 — the name from the historical record; status from the live branch (null once deleted).
          branch: { select: { name: true, branch: { select: { status: true } } } },
          breaks: breaksInclude,
        },
        orderBy: [{ clockInServerTime: 'desc' }, { id: 'asc' }],
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.attendanceRecord.count({ where }),
    ]);

    return {
      records: records.map(({ employee, ...record }) => ({
        ...record,
        employee: {
          ...withLiveAccount(employee),
          isActive: employee.account?.isActive ?? false,
          branchAssignments: employee.account?.branchAssignments ?? [],
        },
      })),
      total,
    };
  },

  /**
   * POS-PERF-P47 — inputs for the Supervisor dashboard's Attendance
   * Overview. Open rows are not day-bounded (a clock-in can span midnight,
   * same as branches.repository.ts's countStaffTimedIn); clock-outs are the
   * ones recorded inside the given Manila business day. Both carry the
   * employee's live status + same-branch assignment so the service can
   * apply the canonical "currently working" rule.
   */
  async findSummaryRows(branchId: string, dayStart: Date, dayEnd: Date) {
    const employeeSelect = {
      firstName: true,
      lastName: true,
      account: {
        select: {
          isActive: true,
          status: true,
          branchAssignments: { where: { branchId, removedAt: null }, select: { id: true } },
        },
      },
    } satisfies Prisma.PersonSelect;
    const [open, closedToday] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where: {
          branchId,
          clockOutServerTime: null,
          deletedAt: null,
          administrativelyTerminatedAt: null,
        },
        select: {
          id: true,
          employeeId: true,
          clockInServerTime: true,
          clockInGpsStatus: true,
          employee: { select: employeeSelect },
          // POS-PERF-P51 — the open break, if any (at most one per record).
          breaks: { where: { endedAt: null }, select: { startedAt: true }, take: 1 },
        },
        orderBy: { clockInServerTime: 'asc' },
      }),
      prisma.attendanceRecord.findMany({
        where: { branchId, deletedAt: null, clockOutServerTime: { gte: dayStart, lte: dayEnd } },
        select: {
          id: true,
          employeeId: true,
          clockInServerTime: true,
          clockOutServerTime: true,
          employee: { select: { firstName: true, lastName: true } },
        },
        orderBy: { clockOutServerTime: 'desc' },
      }),
    ]);
    return {
      // An open row always has a live account (deletion is refused while clocked in); a missing one counts as not working.
      open: open.map(({ employee, ...row }) => ({
        ...row,
        employee: {
          firstName: employee.firstName,
          lastName: employee.lastName,
          isActive: employee.account?.isActive ?? false,
          status: employee.account?.status ?? null,
          branchAssignments: employee.account?.branchAssignments ?? [],
        },
      })),
      closedToday,
    };
  },

  async findByBranch(branchId: string, filters: AttendanceListFilters) {
    const where: Prisma.AttendanceRecordWhereInput = {
      branchId,
      deletedAt: null,
      ...(filters.employeeId && { employeeId: filters.employeeId }),
      ...(dateRangeWhere(filters.from, filters.to) && {
        clockInServerTime: dateRangeWhere(filters.from, filters.to),
      }),
    };

    const [records, total] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where,
        // Employee name is displayed directly from this relation (not a
        // separate, filtered/capped roster query) so a reassigned,
        // deactivated, or terminated employee still shows a name instead of
        // a raw UUID — see Cross-Dashboard Correctness audit.
        include: { employee: { select: personWithAccountStatus }, breaks: breaksInclude },
        orderBy: [{ clockInServerTime: 'desc' }, { id: 'desc' }],
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.attendanceRecord.count({ where }),
    ]);

    return {
      records: records.map(({ employee, ...record }) => ({
        ...record,
        employee: withLiveAccount(employee),
      })),
      total,
    };
  },

  async findByEmployee(employeeId: string, filters: AttendanceListFilters) {
    const where: Prisma.AttendanceRecordWhereInput = {
      employeeId,
      deletedAt: null,
      ...(dateRangeWhere(filters.from, filters.to) && {
        clockInServerTime: dateRangeWhere(filters.from, filters.to),
      }),
    };

    const [records, total] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where,
        include: { breaks: breaksInclude },
        orderBy: { clockInServerTime: 'desc' },
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.attendanceRecord.count({ where }),
    ]);

    return { records, total };
  },
};
