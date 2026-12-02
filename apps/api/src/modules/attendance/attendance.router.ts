import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  clockInSchema,
  clockOutSchema,
  manualOverrideSchema,
  attendanceQuerySchema,
  adminAttendanceQuerySchema,
  breakActionSchema,
} from '@potato-corner/shared';
import { attendanceService } from './attendance.service.js';
import { AttendanceError } from './attendance.types.js';
import { authenticate } from '../../middleware/authenticate.js';
import { adminOnly, adminOrSupervisor, allRoles, staffOnly } from '../../middleware/authorize.js';
import { requirePasswordChange } from '../../middleware/require-password-change.js';
import { branchGuard } from '../../middleware/branch-guard.js';
import { requireActiveEmployee } from '../../middleware/require-active-employee.js';
import { validate } from '../../middleware/validate.js';
import { resolveDateRangeBoundary } from '../../lib/manila-time.js';

const router: Router = Router();

function requireUser(
  req: Request,
  res: Response,
): req is Request & { user: NonNullable<Request['user']> } {
  if (!req.user) {
    res.status(401).json({ data: null, error: { code: 'TOKEN_MISSING' }, meta: null });
    return false;
  }
  return true;
}

function handleAttendanceError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof AttendanceError) {
    res
      .status(error.statusCode)
      .json({
        data: null,
        error: { code: error.code, message: error.message, details: error.details },
        meta: null,
      });
    return;
  }
  next(error);
}

function parseListQuery(
  req: Request,
  res: Response,
): { from?: Date; to?: Date; employeeId?: string; page: number; limit: number } | null {
  const parsed = attendanceQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(422).json({
      data: null,
      error: {
        code: 'VALIDATION_ERROR',
        fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
      },
      meta: null,
    });
    return null;
  }
  return {
    from: parsed.data.from ? resolveDateRangeBoundary(parsed.data.from, 'start') : undefined,
    to: parsed.data.to ? resolveDateRangeBoundary(parsed.data.to, 'end') : undefined,
    employeeId: parsed.data.employee_id,
    page: parsed.data.page,
    limit: parsed.data.limit,
  };
}

router.post(
  '/clock-in',
  authenticate,
  allRoles,
  requireActiveEmployee,
  branchGuard,
  validate(clockInSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as {
        employee_id: string;
        branch_id: string;
        device_time?: string;
        gps_lat: number;
        gps_lng: number;
      };
      const record = await attendanceService.clockIn(
        {
          employeeId: body.employee_id,
          branchId: body.branch_id,
          deviceTime: body.device_time ? new Date(body.device_time) : undefined,
          gpsLat: body.gps_lat,
          gpsLng: body.gps_lng,
        },
        { id: req.user.user_id, role: req.user.role },
      );
      res.status(201).json({ data: record, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

router.post(
  '/clock-out',
  authenticate,
  allRoles,
  requireActiveEmployee,
  branchGuard,
  validate(clockOutSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as {
        employee_id: string;
        branch_id: string;
        device_time?: string;
        gps_lat?: number;
        gps_lng?: number;
        break_minutes?: number;
      };
      const record = await attendanceService.clockOut(
        body.employee_id,
        {
          deviceTime: body.device_time ? new Date(body.device_time) : undefined,
          gpsLat: body.gps_lat,
          gpsLng: body.gps_lng,
          breakMinutes: body.break_minutes,
        },
        { id: req.user.user_id, role: req.user.role },
      );
      res.status(200).json({ data: record, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

// POS-PERF-P51 — Start Break / Resume Work. staffOnly: the actor is always the
// employee's own PIN-minted session, and the service acts on req.user only —
// there is no employee_id in the body, so one employee's token can never
// start or end another's break. Server confirmation is the only source of
// truth; neither route accepts a client timestamp.
router.post(
  '/break/start',
  authenticate,
  staffOnly,
  requireActiveEmployee,
  branchGuard,
  validate(breakActionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as { branch_id: string };
      const record = await attendanceService.startBreak(req.user.user_id, body.branch_id, {
        id: req.user.user_id,
        role: req.user.role,
      });
      res.status(201).json({ data: record, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

router.post(
  '/break/end',
  authenticate,
  staffOnly,
  requireActiveEmployee,
  branchGuard,
  validate(breakActionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as { branch_id: string };
      const record = await attendanceService.endBreak(req.user.user_id, body.branch_id, {
        id: req.user.user_id,
        role: req.user.role,
      });
      res.status(200).json({ data: record, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

// POS-PERF-P40 — Admin cross-branch monitoring with branch / supervisor /
// employee / date filters, plus the open-now view. Read-only.
router.get(
  '/admin',
  authenticate,
  adminOnly,
  requirePasswordChange,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const parsed = adminAttendanceQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(422).json({
          data: null,
          error: {
            code: 'VALIDATION_ERROR',
            fields: parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              message: i.message,
            })),
          },
          meta: null,
        });
        return;
      }
      const result = await attendanceService.getForAdmin(
        {
          branchId: parsed.data.branch_id,
          supervisorId: parsed.data.supervisor_id,
          employeeId: parsed.data.employee_id,
          openOnly: parsed.data.open_only,
          from: parsed.data.from ? resolveDateRangeBoundary(parsed.data.from, 'start') : undefined,
          to: parsed.data.to ? resolveDateRangeBoundary(parsed.data.to, 'end') : undefined,
          page: parsed.data.page,
          limit: parsed.data.limit,
        },
        req.user,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

// POS-PERF-P47 — Supervisor dashboard Attendance Overview: who is clocked
// in right now and who clocked out today, from attendance records only.
// Registered before '/branch/:branchId' purely for readability — Express
// matches the literal '/summary' segment either way.
router.get(
  '/branch/:branchId/summary',
  authenticate,
  adminOrSupervisor,
  requirePasswordChange,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const result = await attendanceService.getBranchSummary(req.params.branchId as string);
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

// POS-PERF-P26 — the Branch Account's Attendance and Reports pages (the
// only branch-role callers of this endpoint) were removed.
router.get(
  '/branch/:branchId',
  authenticate,
  adminOrSupervisor,
  branchGuard,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const filters = parseListQuery(req, res);
      if (!filters) return;
      const result = await attendanceService.getByBranch(req.params.branchId as string, filters);
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

router.get(
  '/employee/:employeeId',
  authenticate,
  // allRoles (not adminSupervisorOrBranch): the Branch Clock In page runs as
  // a staff session (use-auth.ts's selectEmployee) and calls this route to
  // read its own status — same self-scoped resource /clock-in and
  // /clock-out already allow staff to write to.
  allRoles,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const filters = parseListQuery(req, res);
      if (!filters) return;
      const result = await attendanceService.getByEmployee(
        req.params.employeeId as string,
        filters,
        req.user,
      );
      res.status(200).json({ data: result, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

router.post(
  '/override',
  authenticate,
  // POS-PERF-P26 — the Branch Account's Attendance page (the only caller of
  // this correction action) was removed; this now matches the documented
  // permission (ATTENDANCE_CORRECT: adminOrSupervisor in
  // config/permissions.ts), which the prior branchOnly chain had drifted
  // from (CR-003's branch-operational-scope rationale no longer applies
  // once branch has no Attendance UI left to call it from).
  adminOrSupervisor,
  validate(manualOverrideSchema),
  // branchGuard can't run here — the branch is only known once the original
  // record has been fetched by id, same reasoning as cash.router.ts's
  // GET /:shiftId. attendanceService.manualOverride does the branch check
  // inline after loading the record.
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!requireUser(req, res)) return;
      const body = req.body as {
        original_record_id: string;
        expected_updated_at?: string;
        correction_reason: string;
        clock_in_server_time?: string;
        clock_out_server_time?: string | null;
        break_minutes?: number;
        break_intervals?: Array<{ started_at: string; ended_at: string }>;
      };
      const record = await attendanceService.manualOverride(
        body.original_record_id,
        {
          correctionReason: body.correction_reason,
          expectedUpdatedAt: body.expected_updated_at,
          clockInServerTime: body.clock_in_server_time
            ? new Date(body.clock_in_server_time)
            : undefined,
          clockOutServerTime:
            body.clock_out_server_time === undefined
              ? undefined
              : body.clock_out_server_time === null
                ? null
                : new Date(body.clock_out_server_time),
          breakMinutes: body.break_minutes,
          breakIntervals: body.break_intervals?.map((interval) => ({
            startedAt: new Date(interval.started_at),
            endedAt: new Date(interval.ended_at),
          })),
        },
        { id: req.user.user_id, role: req.user.role },
      );
      res.status(201).json({ data: record, error: null, meta: null });
    } catch (error) {
      handleAttendanceError(error, res, next);
    }
  },
);

export { router as attendanceRouter };
