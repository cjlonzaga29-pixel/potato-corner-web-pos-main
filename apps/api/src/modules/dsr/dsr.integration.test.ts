import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inflateSync } from 'node:zlib';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { hash } from 'bcryptjs';
import type { DsrDate, DsrDetail, DsrForm } from '@potato-corner/shared';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { pdfRenderPool } from '../../lib/reports/pdf-render-pool.js';
import { generateStaffToken, generateSupervisorToken } from '../../test-utils/auth-tokens.js';

const url = process.env.DATABASE_URL ?? '';
const disposable = url === process.env.TEST_DATABASE_URL && /@127\.0\.0\.1:\d+\/pos_test$/.test(url);
const evidenceDir = process.env.DSR_EVIDENCE_DIR;
const day = '2026-11-24';
const at = (iso: string) => new Date(iso);

function pdfText(bytes: Buffer) {
  // The DSR uses the PDF standard Helvetica font. React-pdf encodes its
  // WinAnsi glyphs in compressed TJ streams, including kerning offsets.
  const file = bytes.toString('latin1');
  return [...file.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((stream) => {
    try {
      const drawing = inflateSync(Buffer.from(stream[1] ?? '', 'latin1')).toString('latin1');
      return [...drawing.matchAll(/\[([^\]]+)\]\s*TJ/g)].map((line) =>
        [...(line[1] ?? '').matchAll(/<([0-9a-f]+)>/gi)].map((part) => Buffer.from(part[1] ?? '', 'hex').toString('latin1')).join(''),
      ).join(' ');
    } catch {
      return '';
    }
  }).join(' ');
}

describe.skipIf(!disposable)('Supervisor paper DSR with disposable PostgreSQL and Express', () => {
  const suffix = randomUUID().slice(0, 8);
  let server: Server;
  let base: string;
  let branchId: string;
  let otherBranchId: string;
  let staffId: string;
  let supervisorId: string;
  let supervisorToken: string;
  let staffToken: string;
  let expenseId: string;
  let stockId: string;
  let report: DsrDetail;
  let initial: DsrForm;
  let firstFinal: DsrForm;
  const browserPassword = randomBytes(18).toString('hex');
  const supervisorEmail = `Sam-${suffix}@example.test`.toLowerCase();

  async function call<T>(path: string, action?: object, token = supervisorToken) {
    const response = await fetch(`${base}/api/dsr/${path}`, {
      method: action ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: action ? JSON.stringify(action) : undefined,
    });
    return { status: response.status, ...(await response.json() as { data: T; error: { code: string } | null }) };
  }

  async function update(action: object) {
    const result = await call<DsrDetail>(`${branchId}/${day}`, { ...action, sequence: report.sequence });
    expect(result.status, JSON.stringify(result.error)).toBe(200);
    report = result.data;
    return report;
  }

  beforeAll(async () => {
    const makeBranch = (name: string) => prisma.branch.create({ data: { name, code: `${name}-${suffix}`, address: 'Test location', city: 'Manila' } });
    branchId = (await makeBranch('DSR Test')).id;
    otherBranchId = (await makeBranch('Unassigned')).id;
    const makeUser = (role: 'staff' | 'supervisor', firstName: string) => prisma.user.create({ data: {
      role, firstName, lastName: 'Fixture', employmentType: 'regular', email: `${firstName}-${suffix}@example.test`.toLowerCase(),
      employeeId: role === 'staff' ? `STAFF-${suffix}` : null, mustChangePassword: false,
    } });
    staffId = (await makeUser('staff', 'Casey')).id;
    supervisorId = (await makeUser('supervisor', 'Sam')).id;
    if (evidenceDir) await prisma.user.update({ where: { id: supervisorId }, data: { passwordHash: await hash(browserPassword, 12) } });
    await prisma.userBranchAssignment.createMany({ data: [staffId, supervisorId].map((userId) => ({ userId, branchId })) });
    supervisorToken = generateSupervisorToken([branchId, otherBranchId], { userId: supervisorId });
    staffToken = generateStaffToken(branchId, { userId: staffId });
    const shift = await prisma.shift.create({ data: {
      branchId, cashierId: staffId, openedBy: staffId, closedBy: staffId, status: 'closed', openingCashAmount: 0,
      startedAt: at('2026-11-23T16:00:00.000Z'), closedAt: at('2026-11-24T13:00:00.000Z'),
    } });
    await prisma.shift.create({ data: {
      branchId, cashierId: staffId, openedBy: staffId, status: 'active', openingCashAmount: 0,
      startedAt: at('2026-11-24T16:00:00.000Z'),
    } });
    await prisma.attendanceRecord.create({ data: {
      branchId, employeeId: staffId, clockInGpsStatus: 'within_radius', clockInServerTime: shift.startedAt, clockOutServerTime: shift.closedAt,
    } });
    const product = await prisma.product.create({ data: { name: 'Flavored Fries', status: 'active' } });
    const variant = await prisma.productVariant.create({ data: { productId: product.id, name: 'Large', sizeLabel: 'Large', basePrice: 125 } });
    async function sale(method: 'cash' | 'gcash', amount: number, createdAt: string, status: 'completed' | 'voided' | 'refunded' = 'completed') {
      return prisma.transaction.create({ data: {
        branchId, cashierId: staffId, shiftId: shift.id, status, transactionNumber: `DSR-${randomUUID()}`, inventoryDeductionStatus: 'completed',
        paymentMethod: method, totalAmount: amount, subtotal: amount + 5, discountAmount: 5, vatAmount: 0, createdAt: at(createdAt),
        refundedAt: status === 'refunded' ? at('2026-11-24T08:00:00.000Z') : null,
        items: { create: [{ productId: product.id, productVariantId: variant.id, productNameSnapshot: 'Flavored Fries', variantNameSnapshot: 'Large', unitPriceSnapshot: amount + 5, lineTotal: amount + 5, quantity: 1 }] },
      } });
    }
    await sale('cash', 64, '2026-11-23T16:00:00.000Z');
    await sale('gcash', 75, '2026-11-24T15:59:59.999Z');
    await sale('cash', 90, '2026-11-24T16:00:00.000Z');
    await sale('cash', 50, '2026-11-24T03:00:00.000Z', 'refunded');
    await sale('cash', 35, '2026-11-24T03:30:00.000Z', 'voided');
    await sale('cash', 25, '2026-11-23T15:59:59.999Z', 'refunded');
    const unit = await prisma.unitOfMeasure.create({ data: { code: `kg-${suffix}`, name: 'Test kilograms', dimension: 'WEIGHT' } });
    const category = await prisma.inventoryCategory.create({ data: { name: 'Test raw materials', code: 'RAW_MATERIAL' } });
    const item = await prisma.inventoryItem.create({ data: { name: 'Fries Base', baseUnitId: unit.id, categoryId: category.id } });
    stockId = item.id;
    await prisma.inventoryStock.create({ data: { branchId, inventoryItemId: item.id, quantityOnHand: 500, createdAt: at('2026-11-01') } });
    await prisma.inventoryStockMovement.createMany({ data: [
      { branchId, inventoryItemId: item.id, unitId: unit.id, quantityChange: 5, quantityBefore: 12, quantityAfter: 17, movementType: 'RECEIVING', createdAt: at('2026-11-24T01:00:00.000Z') },
      { branchId, inventoryItemId: item.id, unitId: unit.id, quantityChange: -2, quantityBefore: 17, quantityAfter: 15, movementType: 'SALE', createdAt: at('2026-11-24T02:00:00.000Z') },
      { branchId, inventoryItemId: item.id, unitId: unit.id, quantityChange: 1, quantityBefore: 15, quantityAfter: 16, movementType: 'SALE_REVERSAL', createdAt: at('2026-11-24T03:00:00.000Z') },
    ] });
    expenseId = (await prisma.expense.create({ data: { branchId, createdBy: supervisorId, category: 'supplies', amount: 20, incurredAt: at('2026-11-23T16:00:00.000Z') } })).id;

    server = app.listen(evidenceDir ? 4317 : 0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await pdfRenderPool.shutdown();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  it('lists past closed dates only and enforces fresh supervisor assignments', async () => {
    const result = await call<{ dates: DsrDate[] }>(branchId);
    expect(result.status, JSON.stringify(result.error)).toBe(200);
    expect(result.data.dates).toEqual([{ businessDate: day, closed: true, status: 'Not started', version: null }]);
    expect((await call(otherBranchId)).status).toBe(403);
    expect((await call(branchId, undefined, staffToken)).status).toBe(403);
    expect((await call(`${otherBranchId}/${day}`, { action: 'open' })).status).toBe(403);
    expect((await call(`${otherBranchId}/${day}/versions/1`)).status).toBe(403);
    expect((await call(`${branchId}/2026-11-25`, { action: 'open' })).error?.code).toBe('DSR_DATE_NOT_CLOSED');
  });

  it('uses Manila boundaries, checkout prices and a single canonical ledger', async () => {
    const result = await call<DsrDetail>(`${branchId}/${day}`, { action: 'open' });
    expect(result.status, JSON.stringify(result.error)).toBe(200);
    report = result.data;
    initial = report.form;
    expect(initial.baseline.sources).toMatchObject({ start: '2026-11-23T16:00:00.000Z', end: '2026-11-24T16:00:00.000Z' });
    expect(initial.values).toMatchObject({ cash: '64.00', gcash: '75.00', maya: '0.00', totalSales: '139.00', discounts: '10.00', voids: '35.00', refunds: '75.00', storeExpenses: '20.00', cashOnHand: null });
    expect(initial.values).toMatchObject({ [`stock.${stockId}.begin`]: null, [`stock.${stockId}.delivery`]: '5.000', [`stock.${stockId}.usage`]: '2.000' });
    expect(initial.baseline.rows.filter((row) => row.section === 'FLAVORED FRIES').map((row) => initial.values[`${row.id}.price`]).sort()).toEqual(['69.00', '80.00']);
    expect((await call(`${branchId}/${day}`, { action: 'finalize', sequence: report.sequence })).error?.code).toBe('DSR_INCOMPLETE');
    expect((await call(`${branchId}/${day}/versions/1`)).status).toBe(404);
  });

  it('requires reasons, preserves reversals and keeps operational rows intact', async () => {
    expect((await call(`${branchId}/${day}`, { action: 'correct', sequence: report.sequence, fields: { gcash: '80' }, reason: ' ' })).status).toBe(422);
    expect((await call(`${branchId}/${day}`, { action: 'correct', sequence: report.sequence, fields: { totalSales: '80' }, reason: 'Attempt to edit a derived total' })).status).toBe(422);
    await update({ action: 'correct', fields: { gcash: '80' }, reason: 'Verified against the synthetic receipt' });
    expect(report.form.values.totalSales).toBe('144.00');
    expect(report.corrections.at(-1)).toMatchObject({ actorId: supervisorId, original: '75.00', previous: '75.00', value: '80.00', version: 1 });
    await update({ action: 'revert', field: 'gcash', reason: 'Synthetic correction reverted' });
    expect(report.form.values.totalSales).toBe('139.00');
    expect(report.corrections).toHaveLength(2);
    expect(report.corrections.at(-1)).toMatchObject({ reverted: true, previous: '80.00', value: '75.00' });
    expect(await prisma.transaction.findFirst({ where: { branchId, paymentMethod: 'gcash' }, select: { totalAmount: true } }).then((sale) => sale?.totalAmount.toFixed(2))).toBe('75.00');
  });

  it('records source drift and finalizes exactly one immutable snapshot under concurrent requests', async () => {
    await update({ action: 'correct', fields: {
      'cash.1000': '1', 'cash.500': '0', 'cash.200': '0', 'cash.100': '2', 'cash.50': '0',
      'cash.20': '1', 'cash.10': '0', 'cash.5': '0', 'cash.1': '0', 'cash.coins': '0.25',
      [`stock.${stockId}.begin`]: '12', [`stock.${stockId}.pullout`]: '0', [`stock.${stockId}.total`]: '17', [`stock.${stockId}.ending`]: '16',
    }, reason: 'Verified against synthetic counts and the paper stock worksheet' });
    expect(report.blockers).toEqual([]);
    expect(report.form.values.cashOnHand).toBe('1220.25');
    await prisma.expense.update({ where: { id: expenseId }, data: { amount: 23 } });
    await update({ action: 'finalize' });
    expect(report.form.finalizedAt).toBeNull();
    expect(report.form.values.storeExpenses).toBe('20.00');
    expect(report.sourceReview?.fields.storeExpenses?.value).toBe('23.00');
    await update({ action: 'accept' });
    expect(report.form.values.storeExpenses).toBe('23.00');
    expect(report.form.values.cashOnHand).toBe('1220.25');
    const firstSequence = report.sequence;
    const retries = await Promise.all([update({ action: 'finalize' }), call<DsrDetail>(`${branchId}/${day}`, { action: 'finalize', sequence: firstSequence })]);
    firstFinal = retries[0].form;
    expect(retries[1].data.form).toEqual(firstFinal);
    const saved = await prisma.dsrReport.findFirstOrThrow({ where: { branchId }, include: { events: true } });
    expect(saved.events.filter((event) => event.kind === 'finalized')).toHaveLength(1);
    expect(saved.events.find((event) => event.kind === 'baseline')?.payload).toEqual(initial.baseline);
    await expect(prisma.dsrReportEvent.deleteMany({ where: { reportId: saved.id, kind: 'finalized' } })).rejects.toThrow('DSR report events are immutable');
    expect(await prisma.inventoryStock.findFirst({ where: { branchId }, select: { quantityOnHand: true } }).then((stock) => stock?.quantityOnHand.toString())).toBe('500');
  });

  it('exports selected saved values and preserves the old version after revision', async () => {
    await update({ action: 'revise' });
    await update({ action: 'correct', fields: { gcash: '777.11' }, reason: 'Verified synthetic version two adjustment' });
    await update({ action: 'finalize' });
    expect(report.form.version).toBe(2);
    expect(report.form.values.totalSales).toBe('841.11');
    expect((await call<DsrForm>(`${branchId}/${day}/versions/1`)).data).toEqual(firstFinal);
    const pdf = await fetch(`${base}/api/dsr/${branchId}/${day}/versions/1/pdf`, { headers: { Authorization: `Bearer ${supervisorToken}` } });
    expect(pdf.status, pdf.ok ? undefined : await pdf.text()).toBe(200);
    expect(pdf.headers.get('content-disposition')).toContain(`DSR-${day}-v1.pdf`);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    const content = pdfText(bytes);
    expect(content).toMatch(/DAILY SALES REPORT/);
    expect(content).toContain('1220.25');
    expect(content).toContain('139.00');
    expect(content).not.toContain('841.11');
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'sample-finalized-dsr.pdf'), bytes);
    }
  }, 120_000);

  it.runIf(Boolean(evidenceDir))('checks the real supervisor page and captures synthetic browser evidence', async () => {
    if (!evidenceDir) throw new Error('Set the evidence directory for the browser check.');
    const { chromium } = await import('@playwright/test');
    const webRoot = path.resolve(process.cwd(), '../web');
    const webUrl = 'http://127.0.0.1:3317';
    const dev = process.env.DSR_BROWSER_DEV === '1';
    await mkdir(evidenceDir, { recursive: true });
    const web = process.env.DSR_EXTERNAL_WEB === '1' ? null : spawn(process.execPath, ['node_modules/next/dist/bin/next', ...(dev ? ['dev', '--turbopack'] : ['start']), '--hostname', '127.0.0.1', '--port', '3317'], {
      cwd: webRoot, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, NODE_ENV: dev ? 'development' : 'production', NEXT_PUBLIC_API_URL: base, NEXT_PUBLIC_SOCKET_URL: base, NEXT_TELEMETRY_DISABLED: '1' },
    });
    try {
      let ready = false;
      for (let attempt = 0; attempt < 90 && !ready && (!web || web.exitCode === null); attempt++) {
        ready = await fetch(`${webUrl}/api/dsr/${branchId}`, { signal: AbortSignal.timeout(4000) }).then((response) => response.status === 401).catch(() => false);
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(ready).toBe(true);
      const browser = await chromium.launch({ headless: true, channel: process.env.DSR_BROWSER_CHANNEL });
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 1550 }, acceptDownloads: true });
        page.setDefaultTimeout(45_000);
        page.setDefaultNavigationTimeout(200_000);
        const device = randomUUID();
        await page.addInitScript((id) => localStorage.setItem('pc_device_id', id), device);
        const login = await page.request.post(`${webUrl}/api/auth/login`, {
          data: { email: supervisorEmail, password: browserPassword, device_id: device },
        });
        expect(login.status()).toBe(200);
        await page.goto(`${webUrl}/supervisor/reports/dsr`, { waitUntil: 'domcontentloaded' });
        const dateButton = page.getByRole('button', { name: new RegExp(day) });
        await dateButton.waitFor();
        await page.screenshot({ path: path.join(evidenceDir, 'completed-dates.png') });
        await dateButton.click();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('button', { name: 'Start new version' }).click();
        await dialog.getByLabel('Report field').selectOption('gcash');
        await dialog.getByLabel('Corrected value').fill('215.50');
        await dialog.getByLabel('Correction reason').fill('Verified with the synthetic collection worksheet.');
        await dialog.getByRole('button', { name: 'Save correction' }).click();
        await dialog.getByText('279.50', { exact: true }).waitFor();
        await dialog.evaluate((element) => Reflect.set(element, 'scrollTop', 0));
        await dialog.screenshot({ path: path.join(evidenceDir, 'report-modal-draft.png') });
        await dialog.getByRole('button', { name: 'Finalize version 3' }).click();
        await dialog.getByText('Finalized · Version 3', { exact: true }).last().waitFor();
        await dialog.screenshot({ path: path.join(evidenceDir, 'report-modal-finalized.png') });
        const file = page.waitForEvent('download');
        await dialog.getByRole('button', { name: 'Download PDF' }).click();
        const pdfPath = path.join(evidenceDir, 'sample-finalized-dsr.pdf');
        await (await file).saveAs(pdfPath);
        const content = pdfText(await readFile(pdfPath));
        expect(content).toContain('279.50');
        expect(content).toContain('1220.25');
        await dialog.getByLabel('Report version').selectOption('1');
        await dialog.getByText('139.00', { exact: true }).waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        const region = dialog.getByRole('region', { name: 'Scrollable DSR paper form' });
        expect(await region.evaluate((element) => Reflect.get(element, 'scrollWidth') > Reflect.get(element, 'clientWidth'))).toBe(true);
        await expect.poll(async () => {
          const bounds = await dialog.boundingBox();
          return Boolean(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
        }).toBe(true);
      } finally {
        await browser.close();
      }
    } finally {
      web?.kill();
    }
  }, 300_000);
});
