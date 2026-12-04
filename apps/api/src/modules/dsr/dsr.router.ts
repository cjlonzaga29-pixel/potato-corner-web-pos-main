import { Router, type ErrorRequestHandler, type Request } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { adminOnly, adminOrSupervisor, supervisorOnly } from '../../middleware/authorize.js';
import { requirePasswordChange } from '../../middleware/require-password-change.js';
import { cancelPdfWhenClientLeaves, renderPdfIsolated } from '../../lib/reports/pdf-render-pool.js';
import { ReportError } from '../reports/reports.types.js';
import { dsrAction, dsrService } from './dsr.service.js';
import { renderDsrCsv } from './dsr-csv.js';

const router: Router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
const date = z.iso.date();
const branch = z.object({ branchId: z.uuid() });
const day = branch.extend({ date });
const version = day.extend({ version: z.coerce.number().int().positive().max(2147483647) });
const response = (data: unknown) => ({ data, error: null, meta: null });
const refreshWorksheet = () => new ReportError(
  'DSR_WEB_UPGRADE_REQUIRED', 'Reload this POS tab once the worksheet update is available.', 409,
);

function actor(req: Request) {
  if (!req.user) throw new ReportError('TOKEN_MISSING', 'Sign in to access this report.', 401);
  return req.user;
}

router.use(authenticate, adminOrSupervisor, requirePasswordChange);

router.get('/published-branches', adminOnly, async (req, res) => {
  res.json(response(await dsrService.publishedBranches(actor(req))));
});

router.get('/:branchId', supervisorOnly, async (req, res) => {
  const params = branch.parse(req.params);
  const { before, on } = z.object({ before: date.optional(), on: date.optional() }).parse(req.query);
  res.json(response(await dsrService.list(params.branchId, actor(req), before, on)));
});

router.get('/:branchId/published', async (req, res) => {
  const params = branch.parse(req.params);
  const filters = z.object({ before: date.optional(), on: date.optional(), version: z.coerce.number().int().positive().max(2147483647).optional() }).parse(req.query);
  res.json(response(await dsrService.published(params.branchId, actor(req), filters)));
});

router.get('/:branchId/:date/source-status', supervisorOnly, async (req, res) => {
  const params = day.parse(req.params);
  res.json(response(await dsrService.sourceStatus(params.branchId, params.date, actor(req))));
});

// Older tabs may reopen historical finalizations. All worksheet writes use the new route.
router.post('/:branchId/:date', supervisorOnly, async (req, res) => {
  const params = day.parse(req.params);
  if (req.body?.action !== 'open') throw refreshWorksheet();
  const historical = await dsrService.readHistoricalFinalization(params.branchId, params.date, actor(req));
  if (!historical) throw refreshWorksheet();
  res.json(response(historical));
});

router.post('/:branchId/:date/paper', supervisorOnly, async (req, res) => {
  const params = day.parse(req.params);
  res.json(response(await dsrService.mutate(params.branchId, params.date, actor(req), dsrAction.parse(req.body))));
});

router.get('/:branchId/:date/versions/:version', async (req, res) => {
  const params = version.parse(req.params);
  const snapshot = await dsrService.version(params.branchId, params.date, params.version, actor(req));
  if (snapshot.snapshot && req.query.format !== 'paper') throw refreshWorksheet();
  res.json(response(snapshot));
});

router.get('/:branchId/:date/versions/:version/pdf', cancelPdfWhenClientLeaves, async (req, res) => {
  const params = version.parse(req.params);
  const snapshot = await dsrService.version(params.branchId, params.date, params.version, actor(req));
  const pdf = await renderPdfIsolated('dsr', [snapshot]);
  res.type('application/pdf').set('Content-Disposition', `attachment; filename="DSR-${params.date}-v${params.version}.pdf"`).send(pdf);
});

router.get('/:branchId/:date/versions/:version/csv', async (req, res) => {
  const params = version.parse(req.params);
  const snapshot = await dsrService.version(params.branchId, params.date, params.version, actor(req));
  res.type('text/csv').set('Content-Disposition', `attachment; filename="DSR-${params.date}-v${params.version}.csv"`).send(renderDsrCsv(snapshot));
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
