import { Router, type ErrorRequestHandler, type Request } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { supervisorOnly } from '../../middleware/authorize.js';
import { requirePasswordChange } from '../../middleware/require-password-change.js';
import { cancelPdfWhenClientLeaves, renderPdfIsolated } from '../../lib/reports/pdf-render-pool.js';
import { ReportError } from '../reports/reports.types.js';
import { dsrAction, dsrService } from './dsr.service.js';

const router: Router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
const date = z.iso.date();
const branch = z.object({ branchId: z.uuid() });
const day = branch.extend({ date });
const version = day.extend({ version: z.coerce.number().int().positive().max(2147483647) });
const response = (data: unknown) => ({ data, error: null, meta: null });

function actor(req: Request) {
  if (!req.user) throw new ReportError('TOKEN_MISSING', 'Sign in to access this report.', 401);
  return req.user;
}

router.use(authenticate, supervisorOnly, requirePasswordChange);

router.get('/:branchId', async (req, res) => {
  const params = branch.parse(req.params);
  const { before } = z.object({ before: date.optional() }).parse(req.query);
  res.json(response(await dsrService.list(params.branchId, actor(req), before)));
});

router.post('/:branchId/:date', async (req, res) => {
  const params = day.parse(req.params);
  res.json(response(await dsrService.mutate(params.branchId, params.date, actor(req), dsrAction.parse(req.body))));
});

router.get('/:branchId/:date/versions/:version', async (req, res) => {
  const params = version.parse(req.params);
  res.json(response(await dsrService.version(params.branchId, params.date, params.version, actor(req))));
});

router.get('/:branchId/:date/versions/:version/pdf', cancelPdfWhenClientLeaves, async (req, res) => {
  const params = version.parse(req.params);
  const snapshot = await dsrService.version(params.branchId, params.date, params.version, actor(req));
  const pdf = await renderPdfIsolated('dsr', [snapshot]);
  res.type('application/pdf').set('Content-Disposition', `attachment; filename="DSR-${params.date}-v${params.version}.pdf"`).send(pdf);
});

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof ReportError) {
    res.status(error.statusCode).json({ data: null, error: { code: error.code, message: error.message }, meta: null });
  } else if (error instanceof z.ZodError) {
    res.status(422).json({ data: null, error: { code: 'VALIDATION_ERROR', message: error.issues[0]?.message ?? 'Invalid DSR request.' }, meta: null });
  } else {
    next(error);
  }
};
router.use(handleError);

export { router as dsrRouter };
