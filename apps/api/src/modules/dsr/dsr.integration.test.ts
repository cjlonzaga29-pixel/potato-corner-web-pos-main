import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { hash } from 'bcryptjs';
import type { DsrDate, DsrDetail, DsrForm } from '@potato-corner/shared';
import { prisma } from '../../lib/prisma.js';
import { generateStaffToken, generateSupervisorToken, generateSuperAdminToken } from '../../test-utils/auth-tokens.js';

const url = process.env.DATABASE_URL ?? '';
const disposable = url === process.env.TEST_DATABASE_URL && /@127\.0\.0\.1:\d+\/pos_test$/.test(url);
const useBuild = disposable && process.env.DSR_COMPILED_API === '1';
const built = (file: string) => pathToFileURL(path.resolve('dist', file)).href;
const { app }: typeof import('../../app.js') = useBuild ? await import(built('app.js')) : await import('../../app.js');
const { config }: typeof import('../../config/index.js') = useBuild ? await import(built('config/index.js')) : await import('../../config/index.js');
const { pdfRenderPool }: typeof import('../../lib/reports/pdf-render-pool.js') = useBuild
  ? await import(built('lib/reports/pdf-render-pool.js')) : await import('../../lib/reports/pdf-render-pool.js');
const evidenceDir = process.env.DSR_EVIDENCE_DIR;
const day = '2026-11-24';
const inventoryDay = '2026-11-22';
const suppliesDay = '2026-11-21';
const expenseDay = '2026-11-20';
const overnightDay = '2026-11-18';
const at = (iso: string) => new Date(iso);

function pdfText(bytes: Buffer) {
  // The DSR uses the PDF standard Helvetica font. React-pdf encodes its
  // WinAnsi glyphs in compressed TJ streams, including kerning offsets.
  const file = bytes.toString('latin1');
  return [...file.matchAll(/\/Length\s+(\d+)[^<>]*>>\s*stream\r?\n/g)].map((stream) => {
    try {
      const start = stream.index + stream[0].length;
      const drawing = inflateSync(bytes.subarray(start, start + Number(stream[1]))).toString('latin1');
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
  let secondSupervisorToken: string;
  let secondSupervisorId: string;
  let staffToken: string;
  let adminToken: string;
  let adminId: string;
  let productId: string;
  let stockRow: string;
  let finalizedSequence: number;
  let expenseId: string;
  let expenseTypeId: string;
  let report: DsrDetail;
  let initial: DsrForm;
  let firstFinal: DsrForm;
  const browserPassword = randomBytes(18).toString('hex');
  const supervisorEmail = `Sam-${suffix}@example.test`.toLowerCase();
  const adminEmail = `Admin-${suffix}@example.test`.toLowerCase();

  async function call<T>(path: string, action?: object, token = supervisorToken, legacy = false) {
    const suffix = legacy ? '' : action ? '/paper' : /\/versions\/\d+$/.test(path) ? '?format=paper' : '';
    const response = await fetch(`${base}/api/dsr/${path}${suffix}`, {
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
    const makeUser = (role: 'staff' | 'supervisor' | 'super_admin', firstName: string) => prisma.user.create({ data: {
      role, firstName, lastName: 'Fixture', employmentType: 'regular', email: `${firstName}-${suffix}@example.test`.toLowerCase(),
      employeeId: role === 'staff' ? `STAFF-${suffix}` : null, mustChangePassword: false,
    } });
    staffId = (await makeUser('staff', 'Casey')).id;
    supervisorId = (await makeUser('supervisor', 'Sam')).id;
    secondSupervisorId = (await makeUser('supervisor', 'Morgan')).id;
    adminId = (await makeUser('super_admin', 'Admin')).id;
    adminToken = generateSuperAdminToken({ userId: adminId });
    if (evidenceDir) await prisma.user.updateMany({ where: { id: { in: [supervisorId, adminId] } }, data: { passwordHash: await hash(browserPassword, 12) } });
    await prisma.userBranchAssignment.createMany({ data: [staffId, supervisorId, secondSupervisorId].map((userId) => ({ userId, branchId })) });
    supervisorToken = generateSupervisorToken([branchId, otherBranchId], { userId: supervisorId });
    secondSupervisorToken = generateSupervisorToken([branchId], { userId: secondSupervisorId });
    staffToken = generateStaffToken(branchId, { userId: staffId });
    const shift = await prisma.shift.create({ data: {
      branchId, cashierId: staffId, openedBy: staffId, closedBy: staffId, status: 'closed', openingCashAmount: 0, closingCashAmount: 1220.25,
      startedAt: at('2026-11-23T16:00:00.000Z'), closedAt: at('2026-11-24T13:00:00.000Z'),
    } });
    await prisma.shiftCashDenomination.createMany({ data: [
      { shiftId: shift.id, countType: 'closing', denomination: 1000, count: 1, totalValue: 1000 },
      { shiftId: shift.id, countType: 'closing', denomination: 100, count: 2, totalValue: 200 },
      { shiftId: shift.id, countType: 'closing', denomination: 20, count: 1, totalValue: 20 },
      { shiftId: shift.id, countType: 'closing', denomination: 0.25, count: 1, totalValue: 0.25 },
    ] });
    await prisma.shift.create({ data: {
      branchId, cashierId: staffId, openedBy: staffId, status: 'active', openingCashAmount: 0,
      startedAt: at('2026-11-24T16:00:00.000Z'),
    } });
    await prisma.attendanceRecord.create({ data: {
      branchId, employeeId: staffId, clockInGpsStatus: 'within_radius', clockInServerTime: shift.startedAt, clockOutServerTime: shift.closedAt,
    } });
    const product = await prisma.product.create({ data: { name: 'Flavored Fries', status: 'active' } });
    productId = product.id;
    const variant = await prisma.productVariant.create({ data: { productId: product.id, name: 'Large', sizeLabel: 'Large', basePrice: 125 } });
    async function sale(method: 'cash' | 'gcash', amount: number, createdAt: string, status: 'completed' | 'voided' | 'refunded' = 'completed') {
      return prisma.transaction.create({ data: {
        branchId, cashierId: staffId, cashierNameSnapshot: 'Casey at checkout', shiftId: shift.id, status, transactionNumber: `DSR-${randomUUID()}`, inventoryDeductionStatus: 'completed',
        paymentMethod: method, totalAmount: amount, subtotal: amount + 5, discountAmount: 5, vatAmount: 0, createdAt: at(createdAt),
        voidedAt: status === 'voided' ? at('2026-11-24T09:00:00.000Z') : null,
        refundedAt: status === 'refunded' ? at('2026-11-24T08:00:00.000Z') : null,
        items: { create: [{ productId: product.id, productVariantId: variant.id, productNameSnapshot: 'Flavored Fries',
          variantNameSnapshot: 'Large', unitPriceSnapshot: amount + 5, lineTotal: amount + 5, quantity: 1, deductionSnapshot: [] }] },
      } });
    }
    const paidSale = await sale('cash', 64, '2026-11-23T16:00:00.000Z');
    await sale('gcash', 75, '2026-11-24T15:59:59.999Z');
    await sale('cash', 90, '2026-11-24T16:00:00.000Z');
    await sale('cash', 50, '2026-11-24T03:00:00.000Z', 'refunded');
    await sale('cash', 35, '2026-11-24T03:30:00.000Z', 'voided');
    await sale('cash', 25, '2026-11-23T15:59:59.999Z', 'refunded');
    const delayed = await sale('gcash', 75, '2026-11-19T11:00:00Z');
    const unit = await prisma.unitOfMeasure.create({ data: { code: `kg-${suffix}`, name: 'Test kilograms', dimension: 'WEIGHT' } });
    const category = await prisma.inventoryCategory.create({ data: { name: 'Test raw materials', code: 'RAW_MATERIAL' } });
    const item = await prisma.inventoryItem.create({ data: { name: 'Fries Base', baseUnitId: unit.id, categoryId: category.id } });
    stockRow = `stock.${item.id}.${unit.id}`;
    await prisma.inventoryStock.create({ data: { branchId, inventoryItemId: item.id, quantityOnHand: 500, createdAt: at('2026-11-01') } });
    const inventoryKey = { branchId, inventoryItemId: item.id, unitId: unit.id };
    const transferIn = randomUUID();
    const transferOut = randomUUID();
    await prisma.inventoryStockMovement.createMany({ data: [
      { ...inventoryKey, quantityChange: 12, quantityBefore: 0, quantityAfter: 12, movementType: 'RECEIVING', createdAt: at('2026-11-21T12:00:00Z') },
      { ...inventoryKey, quantityChange: 5, quantityBefore: 12, quantityAfter: 17, movementType: 'RECEIVING', unitCost: 0, totalCost: 0, createdAt: at(`${inventoryDay}T01:00:00Z`) },
      { ...inventoryKey, quantityChange: 3, quantityBefore: 17, quantityAfter: 20, movementType: 'TRANSFER_IN', referenceType: 'transfer', referenceId: transferIn, totalCost: 3, createdAt: at(`${inventoryDay}T02:00:00Z`) },
      { ...inventoryKey, quantityChange: -4, quantityBefore: 20, quantityAfter: 16, movementType: 'TRANSFER_OUT', referenceType: 'transfer', referenceId: transferOut, totalCost: 4, createdAt: at(`${inventoryDay}T03:00:00Z`) },
      { ...inventoryKey, quantityChange: -1, quantityBefore: 16, quantityAfter: 15, movementType: 'ADJUSTMENT_OUT', referenceType: 'stock_return', referenceId: randomUUID(), totalCost: 1, createdAt: at(`${inventoryDay}T04:00:00Z`) },
      { ...inventoryKey, quantityChange: -2, quantityBefore: 15, quantityAfter: 13, movementType: 'SALE', totalCost: 2, referenceType: 'transaction',
        referenceId: delayed.id, processedBy: 'inventory_deduction_worker', createdAt: at(`${inventoryDay}T05:00:00Z`) },
      { ...inventoryKey, quantityChange: -1, quantityBefore: 13, quantityAfter: 12, movementType: 'ADJUSTMENT_OUT', referenceType: 'extra_supply_issue', referenceId: randomUUID(), totalCost: 1, createdAt: at(`${inventoryDay}T06:00:00Z`) },
      { ...inventoryKey, quantityChange: -1, quantityBefore: 12, quantityAfter: 11, movementType: 'WASTE', totalCost: 1, createdAt: at(`${inventoryDay}T07:00:00Z`) },
      { ...inventoryKey, quantityChange: 2, quantityBefore: 11, quantityAfter: 13, movementType: 'ADJUSTMENT_IN', totalCost: 2, createdAt: at(`${inventoryDay}T08:00:00Z`) },
      { ...inventoryKey, quantityChange: -0.5, quantityBefore: 13, quantityAfter: 12.5, movementType: 'ADJUSTMENT_OUT', totalCost: 0.5, createdAt: at(`${inventoryDay}T09:00:00Z`) },
      { ...inventoryKey, quantityChange: 1, quantityBefore: 12.5, quantityAfter: 13.5, movementType: 'SALE_REVERSAL', totalCost: 1, createdAt: at(`${inventoryDay}T10:00:00Z`) },
    ] });
    const gram = await prisma.unitOfMeasure.create({ data: { code: `g-${suffix}`, name: 'Fixture grams', dimension: 'WEIGHT' } });
    await prisma.unitConversion.create({ data: { fromUnitId: gram.id, toUnitId: unit.id, factor: 0.001 } });
    await prisma.inventoryStockMovement.create({ data: { branchId, inventoryItemId: item.id, unitId: gram.id,
      quantityChange: 500, quantityBefore: 13500, quantityAfter: 14000, movementType: 'RECEIVING', totalCost: 0.5, createdAt: at(`${inventoryDay}T11:00:00Z`) } });
    const piece = await prisma.unitOfMeasure.create({ data: { code: `pc-${suffix}`, name: 'Fixture pieces', dimension: 'COUNT' } });
    const countedItem = await prisma.inventoryItem.create({ data: { name: 'Fixture counted items', baseUnitId: piece.id, categoryId: category.id } });
    await prisma.inventoryStockMovement.create({ data: { branchId, inventoryItemId: countedItem.id, unitId: piece.id, quantityChange: 2,
      quantityBefore: 0, quantityAfter: 2, movementType: 'RECEIVING', createdAt: at(`${inventoryDay}T12:00:00Z`) } });
    await prisma.inventoryStockMovement.create({ data: { ...inventoryKey, quantityChange: 1, quantityBefore: 99, quantityAfter: 100,
      movementType: 'ADJUSTMENT_IN', createdAt: at('2026-11-23T05:00:00Z') } });
    // The browser date has distinct product sales and recorded ingredient deductions.
    for (const [name, categoryName, code] of [
      ['DEMO Potato Strips', 'Raw Materials', 'CUSTOM_RAW'],
      ['BBQ Flavor Powder', 'Flavorings', null],
      ['Giga Cup', 'Packaging', 'PACKAGING'],
    ] as const) {
      const category = await prisma.inventoryCategory.create({ data: { name: categoryName, code } });
      const ingredientUnit = name === 'Giga Cup' ? piece.id : unit.id;
      const { id } = await prisma.inventoryItem.create({ data: { name, categoryId: category.id, baseUnitId: ingredientUnit } });
      const quantity = { branchId, inventoryItemId: id, unitId: ingredientUnit, unitCost: 2 };
      await prisma.inventoryStockMovement.createMany({ data: [
        { ...quantity, movementType: 'RECEIVING', quantityChange: 10, quantityBefore: 0, quantityAfter: 10, createdAt: at('2026-11-23T10:00:00Z') },
        { ...quantity, movementType: 'RECEIVING', quantityChange: 4, quantityBefore: 10, quantityAfter: 14, createdAt: at(day + 'T01:00:00Z') },
        { ...quantity, movementType: 'SALE', referenceType: 'transaction', referenceId: paidSale.id,
          quantityChange: -2, quantityBefore: 14, quantityAfter: 12, createdAt: at(day + 'T01:00:00Z') },
        { ...quantity, movementType: 'PHYSICAL_COUNT', quantityChange: 0, quantityBefore: 14, quantityAfter: 14, createdAt: at(day + 'T01:00:00Z') },
      ] });
    }
    const legacy = await prisma.ingredient.create({ data: { branchId, name: 'Legacy potato fixture', unit: 'g', category: 'RAW', lowStockThreshold: 0, criticalThreshold: 0 } });
    await prisma.inventoryMovement.createMany({ data: [
      { branchId, ingredientId: legacy.id, movementType: 'stock_in', quantityBefore: 4, quantityAfter: 7, quantityChange: 3, createdAt: at(day + 'T01:00:00Z') },
      { branchId, ingredientId: legacy.id, movementType: 'sale_deduction', quantityBefore: 7, quantityAfter: 6, quantityChange: -1, createdAt: at(day + 'T02:00:00Z') },
    ] });
    const expenseType = await prisma.expenseType.create({ data: { name: 'Original supplies type', normalizedName: 'original supplies type', createdById: supervisorId } });
    expenseTypeId = expenseType.id;
    expenseId = (await prisma.expense.create({ data: { branchId, createdBy: supervisorId, category: 'supplies', amount: 20,
      expenseTypeId, expenseTypeName: expenseType.name, description: 'Fixture paper wraps', incurredAt: at('2026-11-23T16:00:00.000Z') } })).id;

    await prisma.attendanceRecord.create({ data: { branchId, employeeId: staffId, clockInGpsStatus: 'within_radius',
      clockInServerTime: at('2026-11-17T15:00:00Z'), clockOutServerTime: at('2026-11-17T17:00:00Z') } });
    await prisma.expense.createMany({ data: Array.from({ length: 125 }, () => ({
      branchId, createdBy: supervisorId, category: 'supplies' as const, amount: 1, incurredAt: at(`${expenseDay}T02:00:00Z`),
    })) });
    await prisma.expense.createMany({ data: Array.from({ length: 32 }, (_, index) => ({
      branchId, createdBy: supervisorId, category: 'utilities' as const, amount: 1, incurredAt: new Date(Date.UTC(2026, 9, index + 1, 2)),
    })) });
    const supply = await prisma.extraSupply.create({ data: { name: 'Fixture Cup', normalizedName: 'fixture cup', inventoryItemId: item.id, issueUnitName: 'cup',
      enteredQuantity: 1, enteredUnitId: unit.id, baseQuantity: 1, baseUnitId: unit.id, sellingPrice: 8, createdById: supervisorId } });
    for (const kind of ['free', 'paid'] as const) {
      await prisma.extraSupplyIssue.create({ data: {
        referenceNumber: `SUP-${kind}-${suffix}`, branchId, cashierId: staffId, kind, createdAt: at(`${suppliesDay}T02:00:00Z`),
        paymentMethod: kind === 'paid' ? 'gcash' : null, amountCollected: kind === 'paid' ? 8 : 0, lines: { create: [{
          extraSupplyId: supply.id, supplyName: supply.name, supplyVersion: 1, issueUnitName: 'cup', quantity: 1, inventoryItemId: item.id,
          inventoryItemName: item.name, baseUnitCode: unit.code, baseQuantityEach: 1, baseQuantityTotal: 1,
          unitPrice: kind === 'paid' ? 8 : null, lineAmount: kind === 'paid' ? 8 : 0, costSource: kind === 'free' ? 'inventory' : 'unknown',
          unitCost: kind === 'free' ? 0 : null, lineCost: kind === 'free' ? 0 : null,
          branchId, kind, paymentMethod: kind === 'paid' ? 'gcash' : null, cashierId: staffId, createdAt: at(`${suppliesDay}T02:00:00Z`),
        }] },
      } });
    }

    server = app.listen(evidenceDir ? 4317 : 0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await pdfRenderPool.shutdown();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  it('lists activity without closed shifts, de-duplicates dates, and enforces current assignments', async () => {
    const result = await call<{ dates: DsrDate[]; nextBefore: string }>(branchId);
    expect(result.status, JSON.stringify(result.error)).toBe(200);
    for (const businessDate of [day, expenseDay, inventoryDay, suppliesDay, overnightDay]) {
      expect(result.data.dates.filter((entry) => entry.businessDate === businessDate)).toEqual([
        { businessDate, hasActivity: true, status: 'Needs Review', version: null },
      ]);
    }
    expect(result.data.dates).toHaveLength(30);
    const older = await call<{ dates: DsrDate[] }>(`${branchId}?before=${result.data.nextBefore}`);
    expect(older.data.dates.length).toBeGreaterThan(0);
    expect(older.data.dates.every((entry) => entry.businessDate < result.data.nextBefore)).toBe(true);
    expect((await call<{ dates: DsrDate[] }>(`${branchId}?on=2026-11-10`)).data.dates[0]?.status).toBe('No Activity');
    expect((await call(`${branchId}/2026-11-10`, { action: 'open' })).status).toBe(200);
    expect((await call(otherBranchId)).status).toBe(403);
    expect((await call(branchId, undefined, staffToken)).status).toBe(403);
    expect((await call(`${otherBranchId}/${day}`, { action: 'open' })).status).toBe(403);
    expect((await call(`${otherBranchId}/${day}/versions/1`)).status).toBe(403);
    expect((await call(`${branchId}/${day}`, { action: 'open' }, adminToken)).status).toBe(403);
  });

  it('reads every source row and preserves overnight and supply accounting', async () => {
    const expenses = await call<DsrDetail>(`${branchId}/${expenseDay}`, { action: 'open' });
    expect(expenses.data.form.baseline.sources.records.expenses).toHaveLength(125);
    expect(expenses.data.form.values.storeExpenses).toBe('125.00');
    const expenseFinal = await call<DsrDetail>(`${branchId}/${expenseDay}`, { action: 'finalize', sequence: expenses.data.sequence });
    expect(expenseFinal.status, JSON.stringify(expenseFinal.error)).toBe(200);
    const pdf = await fetch(`${base}/api/dsr/${branchId}/${expenseDay}/versions/1/pdf`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(pdf.status, pdf.ok ? undefined : await pdf.text()).toBe(200);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'continuation-dsr.pdf'), bytes);
    }
    expect([...bytes.toString('latin1').matchAll(/\/Type\s*\/Page\b/g)].length).toBeGreaterThan(1);
    expect(pdfText(bytes).match(/supplies 1\.00/g)).toHaveLength(125);
    expect(pdfText(bytes)).toContain('125.00');
    expect(pdfText(bytes)).not.toMatch(/Sales Channels|Product Payment Methods|Cash Reconciliation|Costs and Amounts|Section Quantity Subtotals/);
    const variant = await prisma.productVariant.findFirstOrThrow({ where: { productId } });
    const offline = await prisma.transaction.create({ data: {
      branchId, cashierId: staffId, cashierNameSnapshot: 'Offline cashier snapshot', transactionNumber: `DSR-LATE-${suffix}`,
      status: 'completed', inventoryDeductionStatus: 'completed', isOfflineTransaction: true,
      paymentMethod: 'gcash', subtotal: 69, totalAmount: 69, vatAmount: 0, createdAt: at(`${expenseDay}T18:00:00Z`), clientOccurredAt: at(`${expenseDay}T10:00:00Z`),
      items: { create: [{ productId, productVariantId: variant.id, productNameSnapshot: 'Flavored Fries', variantNameSnapshot: 'Large',
        unitPriceSnapshot: 69, lineTotal: 69, quantity: 1, deductionSnapshot: [] }] },
    } });
    const lateStatus = await call<{ changed: boolean; changes: { added: { id: string; facts?: Record<string, string> }[] } }>(`${branchId}/${expenseDay}/source-status`);
    expect(lateStatus.data.changed).toBe(true);
    expect(lateStatus.data.changes.added.find((entry) => entry.id === offline.id)?.facts?.offline).toBe('true');
    expect(lateStatus.data.changes.added.find((entry) => entry.id === offline.id)?.facts).toMatchObject({
      occurredAt: `${expenseDay}T10:00:00.000Z`, enteredAt: `${expenseDay}T18:00:00.000Z`,
    });
    expect((await call<DsrForm>(`${branchId}/${expenseDay}/versions/1`, undefined, adminToken)).data.values.totalSales).toBeNull();
    const supplies = await call<DsrDetail>(`${branchId}/${suppliesDay}`, { action: 'open' });
    expect(supplies.data.form.values).toMatchObject({ totalSales: null, supplyCollections: '8.00', 'supplies.gcash': '8.00', totalCollected: '8.00' });
    expect(supplies.data.form.baseline.rows.filter((row) => row.kind === 'supply')).toHaveLength(2);
    expect(supplies.data.form.values).toMatchObject({ 'supplyCost.free': '0.0000', 'supplyCost.paid': null });
    const overnight = await call<DsrDetail>(`${branchId}/${overnightDay}`, { action: 'open' });
    const [crew] = overnight.data.form.baseline.crewIds;
    expect(overnight.data.form.values[`crew.${crew}.in`]).toBe('2026-11-17 23:00');
    expect(overnight.data.form.values[`crew.${crew}.out`]).toBe('01:00');
    expect(overnight.data.form.values[`crew.${crew}.hours`]).toBe('1.000');
  }, 120_000);

  it('uses the Manila window and canonical ledger, and keeps missing evidence unknown while allowing report corrections', async () => {
    const inventoryPath = `${branchId}/${inventoryDay}`;
    const inventory = await call<DsrDetail>(inventoryPath, { action: 'open' });
    expect(inventory.data.form.rows?.filter((row) => row.kind === 'stock' && row.sourcePresent)).toHaveLength(2);
    expect(Object.entries(inventory.data.form.values).filter(([key]) => key.startsWith('stockSubtotal.') && key.endsWith('.ending'))
      .map(([, value]) => value).sort()).toEqual(['14.000', '2.000']);
    expect(inventory.data.form.values).toMatchObject(Object.fromEntries(Object.entries({
      begin: '12.000', delivery: '5.500', transferIn: '3.000', pullout: '5.000', transferOut: '4.000', otherPullouts: '1.000',
      total: '15.500', salesUsage: '2.000', supplyUsage: '1.000', waste: '1.000', adjustments: '1.500', reversals: '1.000', ending: '14.000', inventoryCost: '-3.0000',
    }).map(([key, value]) => [`${stockRow}.${key}`, value])));
    expect(inventory.data.form.values[stockRow + '.usage']).toBe('3.000');
    const editedStock = (await call<DsrDetail>(inventoryPath, { action: 'correct', sequence: inventory.data.sequence,
      fields: { [`${stockRow}.delivery`]: '6.5' }, reason: 'Fixture report-only delivery adjustment' })).data;
    expect(editedStock.form.values[`${stockRow}.ending`]).toBe('15.000');
    expect(editedStock.form.baseline.fields[`${stockRow}.ending`]?.value).toBe('14.000');
    const revertedStock = (await call<DsrDetail>(inventoryPath, { action: 'revert', sequence: editedStock.sequence,
      field: `${stockRow}.delivery`, reason: 'Restore recorded delivery' })).data;
    const fixed = await call<DsrDetail>(inventoryPath, { action: 'finalize', sequence: revertedStock.sequence });
    expect(fixed.data.form.finalizedAt).toBeTruthy();
    expect(fixed.data.form.baseline.evidence?.find((row) => row.facts?.processedBy === 'inventory_deduction_worker')).toMatchObject({
      at: `${inventoryDay}T05:00:00.000Z`, facts: { saleRecordedAt: '2026-11-19T11:00:00.000Z' },
    });
    expect(fixed.data.form.values.inventoryCost).toBeNull();
    await prisma.inventoryStock.updateMany({ where: { branchId }, data: { unitCost: 99 } });
    expect((await call<{ changed: boolean }>(`${inventoryPath}/source-status`)).data.changed).toBe(false);
    const brokenPath = `${branchId}/2026-11-23`;
    const broken = await call<DsrDetail>(brokenPath, { action: 'open' });
    expect(broken.data.form.values[stockRow + '.begin']).toBeNull();
    expect(broken.data.form.values[stockRow + '.adjustments']).toBe('1.000');
    const edited = await call<DsrDetail>(brokenPath, { action: 'correct', sequence: broken.data.sequence, fields: { [`${stockRow}.begin`]: '0' }, reason: 'Exercise missing source validation' });
    expect(edited.status).toBe(200);
    expect(edited.data.form.values[stockRow + '.begin']).toBe('0.000');
    expect(edited.data.form.values[stockRow + '.ending']).toBeNull();
    const excluded = await call<DsrDetail>(brokenPath, { action: 'exclude', sequence: edited.data.sequence, rowId: stockRow, reason: 'Exercise exclusion validation' });
    expect(excluded.data.form.excludedRows?.[0]?.id).toBe(stockRow);
    expect((await call<DsrDetail>(brokenPath, { action: 'finalize', sequence: excluded.data.sequence })).data.form.finalizedAt).toBeTruthy();
    const uncounted = await call<DsrDetail>(`${branchId}/2026-11-25`, { action: 'open' });
    expect(uncounted.data.form.baseline.blockers.join(' ')).toContain('open or unsettled shifts');

    const result = await call<DsrDetail>(`${branchId}/${day}`, { action: 'open' });
    expect(result.status, JSON.stringify(result.error)).toBe(200);
    report = result.data;
    initial = report.form;
    expect(initial.baseline.sources).toMatchObject({ start: '2026-11-23T16:00:00.000Z', end: '2026-11-24T16:00:00.000Z' });
    expect(initial.values).toMatchObject({ cash: '64.00', gcash: '75.00', maya: null, totalSales: '139.00', discounts: '10.00', voids: '35.00', refunds: '75.00', storeExpenses: '20.00', cashOnHand: '1220.25' });
    expect(initial.baseline.rows.filter((row) => row.section === 'FLAVORED FRIES').map((row) => initial.values[`${row.id}.price`]).sort()).toEqual(['69.00', '80.00']);
    for (const [name, section] of [
      ['DEMO Potato Strips', 'RAW MATERIALS'], ['BBQ Flavor Powder', 'FLAVORINGS'], ['Giga Cup', 'OTHERS SUPPLIES'],
    ]) {
      const rows = initial.rows?.filter((row) => row.name === name) ?? [];
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) throw new Error('Missing stock fixture');
      expect(row.section).toBe(section);
      for (const [field, value] of Object.entries({ begin: '10.000', delivery: '4.000', ending: '12.000', usage: '2.000',
        price: '2.0000', amount: '4.00', adjustments: '0.000' })) {
        expect(initial.values[row.id + '.' + field]).toBe(value);
      }
    }
    const legacyRow = initial.rows?.find((row) => row.name === 'Legacy potato fixture');
    expect(legacyRow?.section).toBe('RAW MATERIALS');
    expect(initial.values[legacyRow?.id + '.ending']).toBe('6.000');
    expect(initial.rows?.find((row) => row.id === 'expense.' + expenseId)?.detail).toBe('Fixture paper wraps');
    expect((await call(`${branchId}/${day}/versions/1`)).status).toBe(404);
  });

  it('merges concurrent disjoint changes and flags competing edits to the same cell', async () => {
    const endpoint = `${branchId}/${suppliesDay}`;
    const draft = (await call<DsrDetail>(endpoint, { action: 'open' })).data;
    const row = draft.form.rows?.find((item) => item.kind === 'supply');
    expect(row).toBeDefined();
    const parallel = await Promise.all([
      call(endpoint, { action: 'exclude', sequence: draft.sequence, rowId: row?.id, reason: 'Race exclusion' }),
      call(endpoint, { action: 'manual', sequence: draft.sequence, section: 'OTHERS SUPPLIES', name: 'Race annotation', unit: 'pc', quantity: '1', reason: 'Race manual row' }, secondSupervisorToken),
    ]);
    expect(parallel.map((result) => result.status).sort()).toEqual([200, 200]);
    const latest = (await call<DsrDetail>(endpoint, { action: 'open' })).data;
    expect(latest.rowChanges).toHaveLength(2);
    const sameCell = await Promise.all([
      call(endpoint, { action: 'correct', sequence: latest.sequence, fields: { gcash: '1' } }),
      call(endpoint, { action: 'correct', sequence: latest.sequence, fields: { gcash: '2' } }, secondSupervisorToken),
    ]);
    expect(sameCell.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(sameCell.find((result) => result.status === 409)?.error?.code).toBe('DSR_UPDATE_CONFLICT');
  });

  it('reconciles the drawer once across shifts and separates channels, payments and expense funding', async () => {
    const cashDay = '2026-11-15';
    const moment = (time: string) => at(`${cashDay}T${time}Z`);
    const shifts = await Promise.all([['01:00', '05:00', 100, 150], ['06:00', '10:00', 150, 145]].map(([startedAt, closedAt, opening, closing]) =>
      prisma.shift.create({ data: { branchId, cashierId: staffId, openedBy: staffId, closedBy: staffId, status: 'closed',
        startedAt: moment(String(startedAt)), closedAt: moment(String(closedAt)), openingCashAmount: Number(opening), closingCashAmount: Number(closing) } })));
    const [first, next] = shifts;
    if (!first || !next) throw new Error('Missing drawer fixture shifts');
    const counts = (id: string, countType: 'opening' | 'closing', denominations: [number, number][]) =>
      denominations.map(([denomination, count]) => ({ shiftId: id, countType, denomination, count, totalValue: denomination * count }));
    await prisma.shiftCashDenomination.createMany({ data: [
      ...counts(first.id, 'opening', [[100, 1]]), ...counts(first.id, 'closing', [[100, 1], [50, 1]]),
      ...counts(next.id, 'opening', [[100, 1], [50, 1]]), ...counts(next.id, 'closing', [[100, 1], [20, 2], [5, 1]]),
    ] });
    for (const [paymentMethod, salesChannel, amount] of [['cash', 'pos', 60], ['gcash', 'foodpanda', 30], ['other', 'grab', 20]] as const) {
      await prisma.transaction.create({ data: { branchId, cashierId: staffId, shiftId: first.id, status: 'completed', inventoryDeductionStatus: 'completed',
        transactionNumber: `DSR-DRAWER-${randomUUID()}`, paymentMethod, salesChannel, totalAmount: amount, subtotal: amount, vatAmount: 0, createdAt: moment('01:30') } });
    }
    const expenseBase = { branchId, createdBy: supervisorId, category: 'miscellaneous' as const, incurredAt: moment('04:00') };
    const linked = await prisma.expense.create({ data: { ...expenseBase, amount: 15, funding: 'drawer' } });
    const historical = await prisma.expenseType.create({ data: { name: 'Renamed fixture category', normalizedName: `renamed-fixture-${suffix}`, createdById: supervisorId } });
    const newer = await prisma.expenseType.create({ data: { name: 'Shared fixture category', normalizedName: `shared-fixture-${suffix}`, createdById: supervisorId } });
    await prisma.expense.createMany({ data: [
      { ...expenseBase, amount: 5, funding: 'drawer', expenseTypeId: historical.id, expenseTypeName: 'Shared fixture category' },
      { ...expenseBase, createdBy: staffId, amount: 12, funding: 'digital', expenseTypeId: newer.id, expenseTypeName: 'Shared fixture category' },
    ] });
    const drawerEvent = (data: object, token = supervisorToken) => fetch(`${base}/api/cash/drawer-events`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const cashIn = { id: randomUUID(), branch_id: branchId, direction: 'cash_in', amount: 20, occurred_at: moment('02:00').toISOString(), reason: 'Fixture deposit' };
    const cashOut = { id: randomUUID(), branch_id: branchId, direction: 'cash_out', amount: 15, occurred_at: moment('04:00').toISOString(),
      expense_id: linked.id, reason: 'Fixture expense cash out' };
    expect((await drawerEvent(cashIn, staffToken)).status).toBe(403);
    expect((await drawerEvent({ ...cashIn, branch_id: otherBranchId })).status).toBe(403);
    expect((await drawerEvent(cashIn)).status).toBe(200);
    expect((await drawerEvent(cashIn)).status).toBe(200);
    expect((await drawerEvent({ ...cashIn, amount: 21 })).status).toBe(409);
    expect((await drawerEvent(cashOut)).status).toBe(200);
    expect((await drawerEvent({ ...cashOut, id: randomUUID() })).status).toBe(409);
    expect((await drawerEvent({ ...cashOut, id: randomUUID(), expense_id: undefined, amount: 10, occurred_at: moment('07:00').toISOString() })).status).toBe(200);
    await expect(prisma.drawerCashEvent.update({ where: { id: cashIn.id }, data: { amount: 21 } })).rejects.toThrow('Drawer cash events are immutable');
    const endpoint = `${branchId}/${cashDay}`;
    const draft = (await call<DsrDetail>(endpoint, { action: 'open' })).data;
    expect(draft.form.values).toMatchObject({ totalSales: '110.00', 'channel.pos': '60.00', 'channel.foodpanda': '30.00', 'channel.grab': '20.00',
      cash: '60.00', gcash: '30.00', other: '20.00', drawerOpening: '100.00', drawerCollections: '60.00', drawerCashIn: '20.00',
      drawerExpenses: '20.00', drawerCashOut: '10.00', drawerExpected: '150.00', drawerCounted: '145.00', drawerVariance: '-5.00', storeExpenses: '32.00',
      [`expenseSubtotal.${historical.id}`]: '5.00', [`expenseSubtotal.${newer.id}`]: '12.00' });
    const cashEdit = (await call<DsrDetail>(endpoint, { action: 'correct', sequence: draft.sequence, fields: { 'cash.100': '2' }, reason: 'Report-only count assertion' })).data;
    expect(cashEdit.form.values).toMatchObject({ drawerCounted: '145.00', drawerVariance: '-5.00', cashOnHand: '245.00' });
    await prisma.expense.create({ data: { ...expenseBase, amount: 7 } });
    const review = (await call<DsrDetail>(endpoint, { action: 'check', sequence: cashEdit.sequence })).data;
    expect(review.form.baseline.fields.drawerExpected?.value).toBeNull();
    expect(review.form.baseline.fields.drawerCounted?.value).toBe('145.00');
    expect(review.form.baseline.notes).toContain('Cash reconciliation incomplete. At least one expense has unknown funding.');

    const noCloseDate = '2026-11-14';
    expect((await drawerEvent({ ...cashIn, id: randomUUID(), occurred_at: `${noCloseDate}T03:00:00Z` })).status).toBe(200);
    const noClosePath = `${branchId}/${noCloseDate}`;
    const noClose = (await call<DsrDetail>(noClosePath, { action: 'open' })).data;
    expect(noClose.form.values).toMatchObject({ drawerCashIn: '20.00', drawerExpected: null, drawerCounted: null, drawerVariance: null });
    expect(noClose.blockers).toEqual([]);
    const noCloseFinal = (await call<DsrDetail>(noClosePath, { action: 'finalize', sequence: noClose.sequence })).data;
    expect(noCloseFinal.form.finalizedAt).toBeTruthy();
  });

  it('records direct corrections with audit history and leaves operational rows intact', async () => {
    await update({ action: 'correct', fields: { gcash: '80' } });
    expect(report.form.values.totalSales).toBe('144.00');
    expect(report.corrections.at(-1)).toMatchObject({ actorId: supervisorId, original: '75.00', previous: '75.00', value: '80.00', version: 1 });
    await update({ action: 'revert', field: 'gcash', reason: 'Synthetic correction reverted' });
    expect(report.form.values.totalSales).toBe('139.00');
    expect(report.corrections).toHaveLength(2);
    expect(report.corrections.at(-1)).toMatchObject({ reverted: true, previous: '80.00', value: '75.00' });
    expect(await prisma.transaction.findFirst({ where: { branchId, paymentMethod: 'gcash' }, select: { totalAmount: true } }).then((sale) => sale?.totalAmount.toFixed(2))).toBe('75.00');
  });

  it('audits row edits across source refresh and deduplicates concurrent finalization', async () => {
    const rowId = `expense.${expenseId}`;
    await update({ action: 'exclude', rowId, reason: 'Expense classification under review' });
    expect(report.form.values.storeExpenses).toBeNull();
    expect(report.form.recordedTotals?.storeExpenses).toBe('20.00');
    expect(await prisma.expense.findUnique({ where: { id: expenseId }, select: { amount: true } }).then((item) => item?.amount.toFixed(2))).toBe('20.00');
    await update({ action: 'restore', rowId, reason: 'Expense verified' });
    await update({ action: 'manual', name: 'Paper count note', section: 'OTHERS SUPPLIES', unit: 'pc', quantity: '1', reason: 'Synthetic reconciliation detail' });
    expect(report.form.rows?.some((row) => row.name === 'Paper count note')).toBe(true);
    expect(report.rowChanges?.map((entry) => entry.action)).toEqual(['exclude', 'restore', 'manual']);
    await update({ action: 'correct', fields: { [`${rowId}.amount`]: '22' }, reason: 'Verified report amount' });
    await prisma.expense.update({ where: { id: expenseId }, data: { amount: 23 } });
    const type = await prisma.expenseType.create({ data: { name: 'Late fixture travel', normalizedName: 'late fixture travel', createdById: secondSupervisorId } });
    const late = await prisma.expense.create({ data: { branchId, createdBy: secondSupervisorId, category: 'supplies', amount: 3,
      expenseTypeId: type.id, expenseTypeName: type.name, description: 'Late travel receipt', incurredAt: at(day + 'T11:00:00Z') } });
    const live = await call<{ changed: boolean; changes: { added: { id: string }[]; edited: { id: string }[] } }>(`${branchId}/${day}/source-status`);
    expect(live.data.changed).toBe(true);
    expect(live.data.changes.added.some((entry) => entry.id === late.id)).toBe(true);
    expect(live.data.changes.edited.some((entry) => entry.id === expenseId)).toBe(true);
    await update({ action: 'finalize' });
    expect(report.form.finalizedAt).toBeNull();
    expect(report.notice).toMatch(/Review the refreshed form/);
    expect(report.form.baseline.fields.storeExpenses?.value).toBe('26.00');
    expect(report.form.values.storeExpenses).toBe('25.00');
    expect(report.form.recordedTotals?.storeExpenses).toBe('26.00');
    expect(report.form.rows?.find((row) => row.id === 'expense.' + late.id)).toMatchObject({ name: type.name, detail: 'Late travel receipt' });
    expect(report.form.baseline.evidence?.find((row) => row.id === late.id)?.actor?.id).toBe(secondSupervisorId);
    expect(report.blockers).toEqual([]);
    const firstSequence = report.sequence;
    finalizedSequence = firstSequence;
    const retries = await Promise.all([update({ action: 'finalize' }), call<DsrDetail>(`${branchId}/${day}`, { action: 'finalize', sequence: firstSequence })]);
    firstFinal = retries[0].form;
    expect(retries[1].data.form).toEqual(firstFinal);
    const saved = await prisma.dsrReport.findFirstOrThrow({ where: { branchId, businessDate: at(day) }, include: { events: true } });
    expect(saved.events.filter((event) => event.kind === 'finalized')).toHaveLength(1);
    expect(saved.events.find((event) => event.kind === 'baseline')?.payload).toMatchObject({ fingerprint: initial.baseline.fingerprint });
    await expect(prisma.dsrReportEvent.deleteMany({ where: { reportId: saved.id, kind: 'finalized' } })).rejects.toThrow('DSR report events are immutable');
    expect(await prisma.inventoryStock.findFirst({ where: { branchId }, select: { quantityOnHand: true } }).then((stock) => stock?.quantityOnHand.toString())).toBe('500');
  });

  it('keeps distinct sale identities and preserves a manual expense and exclusion across refresh', async () => {
    const date = '2026-11-13';
    const endpoint = branchId + '/' + date;
    const happened = at(date + 'T02:00:00Z');
    const products = await Promise.all([1, 2].map(() => prisma.product.create({ data: {
      name: 'Same-name fries fixture', category: 'Flavored Fries', status: 'active', branchAvailability: { create: { branchId } },
    } })));
    const [firstProduct, secondProduct] = products;
    if (!firstProduct || !secondProduct) throw new Error('Missing product fixtures');
    const variants = await Promise.all([firstProduct, firstProduct, secondProduct].map(({ id }) => prisma.productVariant.create({ data: {
      productId: id, name: 'Large', sizeLabel: randomUUID(), basePrice: 99,
    } })));
    const firstVariant = variants[0];
    if (!firstVariant) throw new Error('Missing variant fixture');
    await prisma.transaction.create({ data: {
      branchId, cashierId: staffId, status: 'completed', transactionNumber: 'DSR-' + randomUUID(), inventoryDeductionStatus: 'completed',
      paymentMethod: 'cash', totalAmount: 330, subtotal: 330, vatAmount: 0, createdAt: happened,
      items: { create: [...variants, firstVariant].map((variant, index) => ({
        productId: variant.productId, productVariantId: variant.id, productNameSnapshot: 'Same-name fries fixture',
        variantNameSnapshot: 'Large', unitPriceSnapshot: index === 3 ? 90 : 80, lineTotal: index === 3 ? 90 : 80,
        quantity: 1, deductionSnapshot: [],
      })) },
    } });
    const expense = (creator: string, description: string, amount: number) => prisma.expense.create({ data: {
      branchId, createdBy: creator, category: 'supplies', description, amount, incurredAt: happened,
    } });
    const excluded = await expense(supervisorId, 'Expense intentionally excluded', 30);
    const corrected = await expense(secondSupervisorId, 'Expense manually zeroed', 20);
    let draft = (await call<DsrDetail>(endpoint, { action: 'open' })).data;
    const sold = draft.form.rows?.filter((row) => row.name === 'Same-name fries fixture / Large') ?? [];
    expect(sold).toHaveLength(4);
    expect(new Set(sold.map((row) => row.id)).size).toBe(4);
    expect(sold.map((row) => draft.form.values[row.id + '.price']).sort()).toEqual(['80.00', '80.00', '80.00', '90.00']);
    expect(sold.every((row) => row.section === 'FLAVORED FRIES' && draft.form.values[row.id + '.begin'] == null)).toBe(true);
    const apply = async (action: object) => {
      const result = await call<DsrDetail>(endpoint, { ...action, sequence: draft.sequence });
      expect(result.status, JSON.stringify(result.error)).toBe(200);
      draft = result.data;
    };
    await apply({ action: 'exclude', rowId: 'expense.' + excluded.id });
    const field = 'expense.' + corrected.id + '.amount';
    const originalSequence = draft.sequence;
    await apply({ action: 'correct', fields: { [field]: '20.000' } });
    expect(draft.sequence).toBe(originalSequence);
    await apply({ action: 'correct', fields: { [field]: '0' } });
    await apply({ action: 'manual', section: 'EXPENSES', name: 'Manual expense', unit: 'PHP', quantity: '5' });
    const newExpense = await expense(secondSupervisorId, 'Expense added during review', 15);
    await apply({ action: 'check' });
    expect(draft.form.excludedRows?.map((row) => row.id)).toContain('expense.' + excluded.id);
    expect(draft.form.rows?.map((row) => row.id)).toContain('expense.' + newExpense.id);
    expect(draft.form.values).toMatchObject({ [field]: '0.00', storeExpenses: '20.00' });
    expect(draft.corrections).toHaveLength(1);
    expect(await prisma.expense.findUniqueOrThrow({ where: { id: corrected.id } }).then(({ amount }) => amount.toFixed(2))).toBe('20.00');
  });

  it('exports selected saved values and preserves the old version after revision', async () => {
    await prisma.product.update({ where: { id: productId }, data: { name: 'Renamed product' } });
    await prisma.productVariant.updateMany({ where: { productId }, data: { basePrice: 999 } });
    const fixtureConfig = config as { productPermanentDeleteEnabled: boolean };
    const deletionEnabled = fixtureConfig.productPermanentDeleteEnabled;
    fixtureConfig.productPermanentDeleteEnabled = true;
    const deletedProduct = await fetch(`${base}/api/products/${productId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${supervisorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'PERMANENTLY_DELETE' }),
    }).finally(() => {
      fixtureConfig.productPermanentDeleteEnabled = deletionEnabled;
    });
    expect(deletedProduct.status, deletedProduct.ok ? undefined : await deletedProduct.text()).toBe(200);
    expect(await prisma.product.findUnique({ where: { id: productId } })).toBeNull();
    const retiredAt = new Date();
    await prisma.user.update({ where: { id: staffId }, data: {
      firstName: 'Renamed employee', isActive: false, status: 'inactive', deletedAt: retiredAt,
    } });
    await prisma.expenseType.update({ where: { id: expenseTypeId }, data: {
      name: 'Renamed expense type', normalizedName: 'renamed expense type', isActive: false, deactivatedAt: retiredAt,
    } });
    const late = await prisma.expense.findFirstOrThrow({ where: { branchId, amount: 3 } });
    await prisma.expense.update({ where: { id: late.id }, data: { deletedAt: new Date() } });
    const status = await call<{ changes: { removed: { id: string }[] } }>(`${branchId}/${day}/source-status`);
    expect(status.data.changes.removed.some((entry) => entry.id === late.id)).toBe(true);
    await update({ action: 'revise' });
    await update({ action: 'check' });
    await update({ action: 'accept' });
    expect(report.form.rows?.filter((row) => row.kind === 'sale' && row.sourcePresent)).toEqual(firstFinal.rows?.filter((row) => row.kind === 'sale' && row.sourcePresent));
    expect(report.form.rows?.find((row) => row.id === `expense.${expenseId}`)?.name).toBe('Original supplies type');
    expect(firstFinal.baseline.evidence?.find((entry) => entry.source === 'attendance_records')?.actor?.name).toBe('Casey Fixture');
    expect(report.form.baseline.evidence?.find((entry) => entry.source === 'attendance_records')?.actor?.id).toBe(staffId);
    expect((await call<DsrDetail>(`${branchId}/${day}`, { action: 'finalize', sequence: finalizedSequence })).data.form).toEqual(firstFinal);
    await update({ action: 'correct', fields: { gcash: '777.11' }, reason: 'Verified synthetic version two adjustment' });
    await update({ action: 'finalize' });
    expect(report.form.version).toBe(2);
    expect(report.form.values.totalSales).toBe('841.11');
    expect((await call<DsrForm>(`${branchId}/${day}/versions/1`, undefined, adminToken)).data).toEqual(firstFinal);
    const csv = await fetch(`${base}/api/dsr/${branchId}/${day}/versions/2/csv`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(await csv.text()).toContain('841.11');
    const published = await call<{ dates: { businessDate: string; versions: { version: number }[] }[] }>(`${branchId}/published?on=${day}&version=1`, undefined, adminToken);
    expect(published.data.dates[0]?.versions.map((entry) => entry.version)).toEqual([2, 1]);
    expect((await call(`${branchId}/published`, undefined, staffToken)).status).toBe(403);
    const pdf = await fetch(`${base}/api/dsr/${branchId}/${day}/versions/1/pdf`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(pdf.status, pdf.ok ? undefined : await pdf.text()).toBe(200);
    expect(pdf.headers.get('content-disposition')).toContain(`DSR-${day}-v1.pdf`);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    const content = pdfText(bytes);
    expect(content).toMatch(/DAILY SALES REPORT/);
    expect(content).toContain('1220.25');
    expect(content).toContain('139.00');
    expect(content).not.toContain('841.11');
    for (const name of ['DEMO Potato Strips', 'BBQ Flavor Powder', 'Giga Cup']) {
      expect(content.split(name)).toHaveLength(2);
    }
    expect(content).not.toMatch(/Sales Channels|Product Payment Methods|Cash Reconciliation|Costs and Amounts|Section Quantity Subtotals|Calculation policy/);
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'sample-finalized-dsr.pdf'), bytes);
    }
  }, 120_000);

  it('freezes visible activity by stable row ID and exports blank, zero and signed entries consistently', async () => {
    const date = '2026-11-10';
    const endpoint = branchId + '/' + date;
    const unit = await prisma.unitOfMeasure.findFirstOrThrow({ where: { name: 'Test kilograms' } });
    const category = await prisma.inventoryCategory.findFirstOrThrow({ where: { code: 'RAW_MATERIAL' } });
    const addItem = async (name: string) => {
      const { id } = await prisma.inventoryItem.create({ data: { name, baseUnitId: unit.id, categoryId: category.id } });
      await prisma.inventoryStock.create({ data: { branchId, inventoryItemId: id, quantityOnHand: 0 } });
      return { inventoryItemId: id, id: ['stock', id, unit.id].join('.') };
    };
    const draftProduct = await prisma.product.create({ data: {
      name: 'Flavored Fries', status: 'active', branchAvailability: { create: { branchId } },
    } });
    await prisma.productVariant.create({ data: {
      productId: draftProduct.id, name: 'Blank catalog variant', sizeLabel: 'Fixture', basePrice: 19,
    } });
    const supply = await prisma.extraSupply.findFirstOrThrow({ where: { normalizedName: 'fixture cup' } });
    await prisma.extraSupplyBranch.create({ data: { branchId, extraSupplyId: supply.id, normalizedName: supply.normalizedName, isActive: true } });
    const [blank, zero, net, negative] = await Promise.all([
      addItem('Blank stock fixture'), addItem('Actual zero fixture'), addItem('Net zero fixture'), addItem('Negative fixture'),
    ]);
    const movement = (inventoryItemId: string, hour: number, quantityChange: number, quantityBefore: number) => ({
      inventoryItemId, branchId, unitId: unit.id, quantityChange, quantityBefore, quantityAfter: quantityBefore + quantityChange,
      movementType: quantityChange >= 0 ? 'ADJUSTMENT_IN' as const : 'ADJUSTMENT_OUT' as const,
      totalCost: Math.abs(quantityChange), createdAt: new Date(Date.UTC(2026, 10, 10, hour)),
    });
    await prisma.inventoryStockMovement.createMany({ data: [
      movement(zero.inventoryItemId, 1, 0, 0), movement(net.inventoryItemId, 2, 3, 0),
      movement(net.inventoryItemId, 3, -3, 3), movement(negative.inventoryItemId, 4, -4, 4),
    ] });
    let draft = (await call<DsrDetail>(endpoint, { action: 'open' })).data;
    async function edit(action: object) {
      const result = await call<DsrDetail>(endpoint, { ...action, sequence: draft.sequence });
      expect(result.status, JSON.stringify(result.error)).toBe(200);
      draft = result.data;
    }
    expect(draft.form.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ section: 'FLAVORED FRIES', name: 'Flavored Fries / Blank catalog variant', sourcePresent: false }),
      expect.objectContaining({ section: 'OTHERS SUPPLIES', name: 'Fixture Cup', sourcePresent: false }),
    ]));
    expect(draft.form.rows?.find((row) => row.id === blank.id)?.sourcePresent).toBe(false);
    expect(draft.form.values[blank.id + '.begin']).toBeNull();
    expect(draft.form.values[zero.id + '.adjustments']).toBe('0.000');
    expect(draft.form.values[net.id + '.adjustments']).toBe('0.000');
    expect(draft.form.values[negative.id + '.adjustments']).toBe('-4.000');

    await edit({ action: 'manual', section: 'RAW MATERIALS', name: 'Manual zero fixture', unit: 'pc' });
    await edit({ action: 'manual', section: 'FLAVORINGS', name: 'Identity only fixture', unit: 'pc' });
    const manual = draft.form.rows?.find((row) => row.name === 'Manual zero fixture');
    const identity = draft.form.rows?.find((row) => row.name === 'Identity only fixture');
    if (!manual || !identity) throw new Error('Both manual fixture rows should be present in the draft.');
    await edit({ action: 'correct', fields: {
      [manual.id + '.usage']: '0', [identity.id + '.usage']: '0', [zero.id + '.begin']: '0', totalSales: '0',
    } });
    await edit({ action: 'correct', fields: { [identity.id + '.usage']: null } });
    await edit({ action: 'exclude', rowId: negative.id });
    await edit({ action: 'restore', rowId: negative.id });
    await edit({ action: 'finalize' });
    const first = draft.form;
    expect(first.finalizedAt).toBeTruthy();
    expect(first.rows?.map((row) => row.id).sort()).toEqual([zero.id, net.id, negative.id, manual.id].sort());
    expect(first.values).toMatchObject({ [manual.id + '.usage']: '0.000', [identity.id + '.usage']: null, totalSales: '0.00' });
    expect(first.calculatedTotals?.totalSales).toBeNull();
    expect(draft.corrections).toEqual(expect.arrayContaining([expect.objectContaining({
      field: 'totalSales', original: null, calculated: null, value: '0.00', override: true, actorId: supervisorId,
    })]));

    async function download(version: number, kind: 'pdf' | 'csv') {
      const response = await fetch(base + '/api/dsr/' + endpoint + '/versions/' + version + '/' + kind, { headers: { Authorization: 'Bearer ' + adminToken } });
      expect(response.status).toBe(200);
      return Buffer.from(await response.arrayBuffer());
    }
    const pdf = await download(1, 'pdf');
    for (const content of [pdfText(pdf), (await download(1, 'csv')).toString()]) {
      expect(content).toContain('Actual zero fixture');
      expect(content).toContain('Net zero fixture');
      expect(content).toContain('Manual zero fixture');
      expect(content).toContain('-4.00');
      expect(content).not.toMatch(/Blank stock fixture|Identity only fixture|FLAVORINGS|Blank catalog variant|Fixture Cup/);
    }
    await prisma.inventoryStockMovement.create({ data: movement(blank.inventoryItemId, 5, 1, 0) });
    expect((await call<DsrDetail>(endpoint, { action: 'open' })).data.form).toEqual(first);
    await edit({ action: 'revise' });
    expect(draft.form.rows?.some((row) => row.id === blank.id && row.sourcePresent)).toBe(true);
    expect(draft.form.values[manual.id + '.usage']).toBe('0.000');
    await edit({ action: 'finalize' });
    expect(draft.form.version).toBe(2);
    expect((await call<DsrForm>(endpoint + '/versions/1', undefined, adminToken)).data).toEqual(first);
    expect(pdfText(await download(2, 'pdf'))).toContain('Blank stock fixture');
    expect(await prisma.inventoryStockMovement.count({ where: { inventoryItemId: { in: [zero.inventoryItemId, net.inventoryItemId, negative.inventoryItemId, blank.inventoryItemId] } } })).toBe(5);

    const emptyEndpoint = branchId + '/2026-11-09';
    const empty = (await call<DsrDetail>(emptyEndpoint, { action: 'open' })).data;
    const finalized = (await call<DsrDetail>(emptyEndpoint, { action: 'finalize', sequence: empty.sequence })).data;
    expect(finalized.form.snapshot?.fields).toEqual([]);
    const emptyPdfResponse = await fetch(base + '/api/dsr/' + emptyEndpoint + '/versions/1/pdf', { headers: { Authorization: 'Bearer ' + adminToken } });
    expect(emptyPdfResponse.status).toBe(200);
    const emptyPdf = Buffer.from(await emptyPdfResponse.arrayBuffer());
    expect(pdfText(emptyPdf)).toContain('No reported activity');
    expect([...emptyPdf.toString('latin1').matchAll(/\/Type\s*\/Page\b/g)]).toHaveLength(1);
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'compact-zero-and-signed.pdf'), pdf);
      await writeFile(path.join(evidenceDir, 'compact-empty.pdf'), emptyPdf);
    }
  }, 120_000);

  it('serves an older finalized version with its original calculation policy', async () => {
    const businessDate = '2026-10-03';
    const original: DsrForm = { ...firstFinal, baseline: { ...firstFinal.baseline, businessDate } };
    delete original.baseline.calculationPolicyVersion;
    delete original.baseline.paper;
    delete original.snapshot;
    delete original.calculatedTotals;
    const stored = await prisma.dsrReport.create({ data: { branchId, businessDate: at(businessDate), events: { create: [
      { sequence: 1, version: 1, kind: 'baseline', actorId: supervisorId, actorName: 'Sam Fixture', payload: original.baseline as unknown as Prisma.InputJsonValue },
      { sequence: 2, version: 1, kind: 'finalized', actorId: supervisorId, actorName: 'Sam Fixture',
        payload: { form: original, corrections: [], baselineSequence: 1 } as unknown as Prisma.InputJsonValue },
    ] } } });
    expect(stored.id).toBeTruthy();
    expect((await call<DsrForm>(`${branchId}/${businessDate}/versions/1`, undefined, adminToken)).data).toEqual(original);
    const endpoint = branchId + '/' + businessDate;
    const legacyRead = await call<DsrForm>(endpoint + '/versions/1', undefined, adminToken, true);
    expect(legacyRead.data).toEqual(original);
    const legacyOpen = await call<DsrDetail>(endpoint, { action: 'open' }, supervisorToken, true);
    expect(legacyOpen.data.form).toEqual(original);
    const legacyWrite = await call(endpoint, { action: 'revise', sequence: 2 }, supervisorToken, true);
    expect(legacyWrite).toMatchObject({ status: 409, error: { code: 'DSR_WEB_UPGRADE_REQUIRED' } });
    const compactRead = await call(branchId + '/' + day + '/versions/1', undefined, adminToken, true);
    expect(compactRead).toMatchObject({ status: 409, error: { code: 'DSR_WEB_UPGRADE_REQUIRED' } });
    const blockedOpen = await call(branchId + '/2026-10-04', { action: 'open' }, supervisorToken, true);
    expect(blockedOpen.status).toBe(409);
    expect(await prisma.dsrReport.count({ where: { branchId, businessDate: at('2026-10-04') } })).toBe(0);
    expect(await prisma.dsrReportEvent.count({ where: { reportId: stored.id } })).toBe(2);

    const pdf = await fetch(`${base}/api/dsr/${branchId}/${businessDate}/versions/1/pdf`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(pdf.status).toBe(200);
    const content = pdfText(Buffer.from(await pdf.arrayBuffer()));
    expect(content).toContain('Cash On Hand');
    expect(content).not.toContain('Expected Cash on Hand');
  });

  it('rehearses the row-event migration on a populated disposable copy', async () => {
    const migration = await readFile('prisma/migrations/20261203140000_dsr_report_row_changes/migration.sql', 'utf8');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE dsr_report_events (LIKE public.dsr_report_events INCLUDING ALL) ON COMMIT DROP');
      await tx.$executeRawUnsafe('ALTER TABLE dsr_report_events DROP CONSTRAINT dsr_report_events_kind_check');
      await tx.$executeRawUnsafe("ALTER TABLE dsr_report_events ADD CONSTRAINT dsr_report_events_kind_check CHECK (kind IN ('baseline','correction','source-change','source-accepted','finalized','revision'))");
      await tx.$executeRawUnsafe("INSERT INTO pg_temp.dsr_report_events SELECT * FROM public.dsr_report_events WHERE kind <> 'row-change'");
      const before = await tx.$queryRaw<{ payload: object }[]>`SELECT payload FROM pg_temp.dsr_report_events WHERE kind = 'finalized' ORDER BY report_id, sequence`;
      expect(before.length).toBeGreaterThan(0);
      // Apply the checked-in DDL against the populated shadow table. Prisma's transaction supplies BEGIN/COMMIT.
      for (const command of migration.split(';').map((entry) => entry.trim()).filter((entry) => entry && !['BEGIN', 'COMMIT'].includes(entry))) {
        await tx.$executeRawUnsafe(command);
      }
      const after = await tx.$queryRaw<{ payload: object }[]>`SELECT payload FROM pg_temp.dsr_report_events WHERE kind = 'finalized' ORDER BY report_id, sequence`;
      expect(after).toEqual(before);
      await tx.$executeRaw`INSERT INTO pg_temp.dsr_report_events (report_id, sequence, version, kind, actor_id, actor_name, payload)
        VALUES ('migration-fixture', 1, 1, 'row-change', 'test', 'Test', '{}')`;
    });
  });

  it('applies the actual calculation-evidence migration to populated pre-policy tables', async () => {
    const migration = await readFile('prisma/migrations/20261203150000_dsr_calculation_evidence/migration.sql', 'utf8');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE SCHEMA dsr_policy_rehearsal`;
      await tx.$executeRaw`SET LOCAL search_path TO dsr_policy_rehearsal, public`;
      await tx.$executeRaw`CREATE TABLE people (id TEXT PRIMARY KEY)`;
      await tx.$executeRaw`CREATE TABLE branch_records (id TEXT PRIMARY KEY)`;
      await tx.$executeRaw`CREATE TABLE expenses (id TEXT PRIMARY KEY, amount DECIMAL(12,2) NOT NULL)`;
      await tx.$executeRaw`CREATE TABLE transactions (id TEXT PRIMARY KEY, branch_id TEXT, created_at TIMESTAMP(3), total_amount DECIMAL(10,2))`;
      await tx.$executeRaw`INSERT INTO people SELECT id FROM public.people WHERE id = ${supervisorId}`;
      await tx.$executeRaw`INSERT INTO branch_records SELECT id FROM public.branch_records WHERE id = ${branchId}`;
      await tx.$executeRaw`INSERT INTO expenses SELECT id, amount FROM public.expenses WHERE branch_id = ${branchId}`;
      await tx.$executeRaw`INSERT INTO transactions SELECT id, branch_id, created_at, total_amount FROM public.transactions WHERE branch_id = ${branchId}`;
      const before = await tx.$queryRaw<{ count: bigint; total: Prisma.Decimal }[]>`SELECT COUNT(*) AS count, SUM(total_amount) AS total FROM transactions`;
      for (const segment of migration.split(/;(?=(?:[^$]*\$\$[^$]*\$\$)*[^$]*$)/)) {
        const command = segment.trim();
        if (command && !['BEGIN', 'COMMIT'].includes(command)) await tx.$executeRawUnsafe(command);
      }
      const after = await tx.$queryRaw<{ count: bigint; total: Prisma.Decimal }[]>`SELECT COUNT(*) AS count, SUM(total_amount) AS total FROM transactions`;
      expect(after).toEqual(before);
      expect(after[0]?.count).toBeGreaterThan(0n);
      expect(await tx.$queryRaw`SELECT COUNT(*) AS count FROM transactions WHERE client_occurred_at IS NOT NULL OR sales_channel IS NOT NULL`).toEqual([{ count: 0n }]);
      expect(await tx.$queryRaw`SELECT COUNT(*) AS count FROM expenses WHERE funding IS NOT NULL`).toEqual([{ count: 0n }]);
      expect(await tx.$queryRaw`SELECT relrowsecurity AS enabled FROM pg_class WHERE oid = 'drawer_cash_events'::regclass`).toEqual([{ enabled: true }]);
      await tx.$executeRaw`INSERT INTO drawer_cash_events (id, branch_id, actor_id, direction, reason, amount, occurred_at)
        VALUES ('legacy-cash-fixture', ${branchId}, ${supervisorId}, 'cash_in', 'Synthetic evidence', 1.00, '2026-11-15')`;
      await tx.$executeRaw`DROP SCHEMA dsr_policy_rehearsal CASCADE`;
    });
  });

  it.runIf(Boolean(evidenceDir) && process.env.DSR_SKIP_BROWSER !== '1')('checks the real supervisor page and captures synthetic browser evidence', async () => {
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
        const summary = dialog.getByRole('table', { name: 'Sales and expenses summary' });
        const captureDirectory = evidenceDir;
        async function saveEdits() {
          const [response] = await Promise.all([
            page.waitForResponse((response) => response.url().endsWith('/paper')
              && response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'correct'),
            dialog.getByRole('button', { name: 'Save edits' }).click(),
          ]);
          expect(response.status()).toBe(200);
        }

        async function requestPdf(version: number, button: string) {
          const matches = (response: { url: () => string }) => response.url().endsWith('/versions/' + version + '/pdf');
          const [response] = await Promise.all([
            page.waitForResponse(matches), dialog.getByRole('button', { name: button, exact: true }).click(),
          ]);
          return response;
        }

        async function downloadPdf(version: number, filename: string) {
          const event = page.waitForEvent('download', { timeout: 85_000 }).catch(() => null);
          const response = await requestPdf(version, 'Download PDF');
          expect(response.status()).toBe(200);
          const download = await event;
          if (!download) throw new Error('The browser did not download ' + filename);
          const target = path.join(captureDirectory, filename);
          await download.saveAs(target);
          return pdfText(await readFile(target));
        }
        await dialog.getByRole('button', { name: 'Start revision' }).click();
        const paperRegion = dialog.getByRole('region', { name: 'Scrollable DSR paper form' });
        const lastExpense = dialog.locator('[data-dsr-cell="expense.' + expenseId + '.amount"]');
        await lastExpense.waitFor();
        const stockAmount = dialog.getByRole('row').filter({ hasText: 'DEMO Potato Strips' }).locator('[data-dsr-cell$=".amount"]');
        for (const { width, height, capture } of [
          { width: 1440, height: 900, capture: 'desktop-editable.png' },
          { width: 820, height: 1024, capture: 'tablet-editable.png' },
          { width: 390, height: 844, capture: 'phone-editable.png' },
        ]) {
          await page.setViewportSize({ width, height });
          await stockAmount.scrollIntoViewIfNeeded();
          const right = (await stockAmount.boundingBox());
          const bounds = (await paperRegion.boundingBox());
          if (!right || !bounds) throw new Error('Missing paper bounds');
          expect(right.x + right.width).toBeLessThanOrEqual(bounds.x + bounds.width);
          expect(await stockAmount.inputValue()).toBe('4.00');
          await lastExpense.scrollIntoViewIfNeeded();
          const expenseBounds = (await lastExpense.boundingBox());
          const finalizeBounds = (await dialog.getByRole('button', { name: 'Finalize Version 3' }).boundingBox());
          if (!expenseBounds || !finalizeBounds) throw new Error('Missing footer bounds');
          expect(expenseBounds.y + expenseBounds.height).toBeLessThanOrEqual(finalizeBounds.y);
          expect(finalizeBounds.y + finalizeBounds.height).toBeLessThanOrEqual(height);
          expect(await paperRegion.evaluate((region) => Reflect.get(region, 'scrollHeight') <= Reflect.get(region, 'clientHeight') + 1)).toBe(true);
          await dialog.screenshot({ path: path.join(evidenceDir, capture) });
        }
        await page.setViewportSize({ width: 1440, height: 1550 });
        const gcash = dialog.getByRole('textbox', { name: 'GCash collections', exact: true }).first();
        await gcash.click();
        await gcash.press('Tab');
        expect(await dialog.getByRole('button', { name: 'Save edits' }).isDisabled()).toBe(true);
        await gcash.fill('777.110');
        await gcash.press('Tab');
        expect(await dialog.getByRole('button', { name: 'Save edits' }).isDisabled()).toBe(true);
        expect(await gcash.inputValue()).toBe('777.11');
        await gcash.click();
        await gcash.press('Control+a');
        await gcash.pressSequentially('215.50');
        await expect.poll(() => gcash.inputValue()).toBe('215.50');
        expect(await gcash.evaluate((input) => Reflect.get(Reflect.get(input, 'ownerDocument'), 'activeElement') === input)).toBe(true);
        await saveEdits();
        await expect.poll(() => summary.locator('[data-dsr-cell="totalSales"]').inputValue()).toBe('279.50');
        expect(await dialog.getByText('Report-only corrections', { exact: true }).count()).toBe(0);

        const browserExpense = await prisma.expense.create({ data: { branchId, createdBy: supervisorId, category: 'miscellaneous', amount: 4, incurredAt: at(`${day}T12:00:00Z`) } });
        await prisma.expense.update({ where: { id: expenseId }, data: { amount: 24 } });
        await dialog.getByRole('button', { name: 'Refresh source activity' }).click();
        const expense = dialog.locator('[data-dsr-cell="expense.' + browserExpense.id + '.amount"]');
        await expense.waitFor();
        expect(await dialog.locator('[data-dsr-cell="expense.' + expenseId + '.amount"]').inputValue()).toBe('22.00');
        await expense.locator('xpath=../..').getByRole('button', { name: /Exclude/ }).click();
        await dialog.getByText('Excluded rows (1)').click();
        await dialog.getByRole('button', { name: /Restore miscellaneous/ }).click();
        await expense.waitFor();
        await dialog.getByRole('button', { name: 'Add row to OTHER SUPPLIES' }).click();
        await dialog.getByLabel('Particular', { exact: true }).fill('Fixture manual annotation');
        await dialog.getByLabel('Unit', { exact: true }).fill('pc');
        await dialog.getByRole('button', { name: 'Add manual row' }).click();
        await dialog.getByRole('textbox', { name: 'Fixture manual annotation quantity' }).fill('0');
        await saveEdits();
        await dialog.getByRole('button', { name: 'Finalize Version 3' }).waitFor();
        await expect.poll(() => dialog.getByRole('button', { name: 'Finalize Version 3' }).isEnabled()).toBe(true);
        await dialog.evaluate((element) => Reflect.set(element, 'scrollTop', 0));
        await dialog.screenshot({ path: path.join(evidenceDir, 'report-modal-draft.png') });
        await dialog.getByRole('button', { name: 'Finalize Version 3' }).click();
        await dialog.getByText('Finalized · Version 3', { exact: true }).last().waitFor();
        await dialog.screenshot({ path: path.join(evidenceDir, 'report-modal-finalized.png') });
        const content = await downloadPdf(3, 'sample-finalized-dsr.pdf');
        expect(content).toContain('279.50');
        expect(content).toContain('1220.25');
        expect(content).not.toMatch(/Sales Channels|Product Payment Methods|Cash Reconciliation|Costs and Amounts|Section Quantity Subtotals|Calculation policy/);
        expect(content).toContain('Prepared by');
        await page.evaluate(`(() => {
          const open = window.open;
          window.open = (...args) => {
            const popup = open.apply(window, args);
            document.documentElement.dataset.dsrPrintOpened = String(Boolean(popup));
            return popup;
          };
        })()`);
        const printResponse = await requestPdf(3, 'Open / print PDF');
        expect(printResponse.ok()).toBe(true);
        expect(pdfText(await printResponse.body())).toBe(content);
        expect(await page.locator('html').getAttribute('data-dsr-print-opened')).toBe('true');
        const csvDownload = page.waitForEvent('download');
        await dialog.getByRole('button', { name: 'Download CSV' }).click();
        const csvPath = path.join(evidenceDir, 'sample-finalized-dsr.csv');
        await (await csvDownload).saveAs(csvPath);
        const csvText = await readFile(csvPath, 'utf8');
        expect(csvText).toContain('279.50');
        expect(csvText).toContain('1220.25');
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await dateButton.click();
        await dialog.getByText('Finalized · Version 3', { exact: true }).last().waitFor();
        await dialog.getByLabel('Report version').selectOption('2');
        await summary.getByText('841.11', { exact: true }).waitFor();
        expect(await downloadPdf(2, 'version-2.pdf')).toContain('841.11');
        await dialog.getByLabel('Report version').selectOption('1');
        await summary.getByText('139.00', { exact: true }).waitFor();
        expect(await downloadPdf(1, 'version-1.pdf')).toContain('139.00');
        const region = dialog.getByRole('region', { name: 'Scrollable DSR paper form' });
        for (const { width, height, capture } of [
          { width: 1280, height: 650, capture: 'short-desktop-modal.png' },
          { width: 820, height: 1024, capture: 'tablet-modal.png' },
          { width: 390, height: 844, capture: 'phone-modal.png' },
        ]) {
          await page.setViewportSize({ width, height });
          await expect.poll(async () => {
            const bounds = await dialog.boundingBox();
            return Boolean(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
          }).toBe(true);
          await dialog.screenshot({ path: path.join(evidenceDir, capture) });
        }
        expect(await region.evaluate((element) => Reflect.get(element, 'scrollWidth') > Reflect.get(element, 'clientWidth'))).toBe(true);
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await page.setViewportSize({ width: 1440, height: 1550 });
        await page.getByRole('button', { name: new RegExp(inventoryDay) }).click();
        const inventory = dialog.getByRole('table', { name: 'Sales and stock particulars' });
        const friesBase = inventory.getByRole('row').filter({ hasText: 'Fries Base' });
        await inventory.waitFor();
        await writeFile(path.join(evidenceDir, 'stock-main-text.txt'), await inventory.innerText());
        await friesBase.getByRole('cell', { name: '14.000', exact: true }).waitFor();
        await friesBase.getByText('Transfer in', { exact: true }).waitFor();
        await inventory.screenshot({ path: path.join(evidenceDir, 'stock-main-form.png') });
        expect(await downloadPdf(1, 'stock-reconciliation.pdf')).toContain('14.000');

        const mobile = await browser.newPage({
          viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
          storageState: await page.context().storageState(),
        });
        try {
          mobile.setDefaultTimeout(45_000);
          await mobile.goto(webUrl + '/supervisor/reports/dsr', { waitUntil: 'domcontentloaded' });
          await mobile.getByLabel('Business date').fill('2026-11-09');
          await mobile.getByRole('button', { name: /2026-11-09/ }).tap();
          const mobileReport = mobile.getByRole('dialog');
          await mobileReport.getByRole('button', { name: 'Start revision' }).tap();
          const mobileCash = mobileReport.getByRole('textbox', { name: 'Cash collections', exact: true }).first();
          await mobileCash.tap();
          expect(await mobileCash.evaluate((element) => Reflect.get(Reflect.get(element, 'ownerDocument'), 'activeElement') === element)).toBe(true);
          await mobileCash.fill('0');
          await mobileReport.screenshot({ path: path.join(evidenceDir, 'phone-editing.png') });
          await mobileReport.getByRole('button', { name: 'Save edits' }).tap();
          await mobileReport.getByRole('button', { name: 'Finalize Version 2' }).tap();
          await mobileReport.getByText('Finalized · Version 2', { exact: true }).last().waitFor();
          const mobileCashRow = mobileReport.getByRole('table', { name: 'Sales and collections (PHP)', exact: true })
            .getByRole('row').filter({ has: mobile.getByRole('rowheader', { name: 'Cash', exact: true }) });
          expect(await mobileCashRow.getByRole('cell').textContent()).toMatch(/^0\s*\*?$/);
        } finally {
          await mobile.close();
        }

        const admin = await browser.newPage({ viewport: { width: 1440, height: 1250 } });
        const adminDevice = randomUUID();
        await admin.addInitScript((id) => localStorage.setItem('pc_device_id', id), adminDevice);
        expect((await admin.request.post(`${webUrl}/api/auth/login`, {
          data: { email: adminEmail, password: browserPassword, device_id: adminDevice },
        })).status()).toBe(200);
        await admin.goto(`${webUrl}/admin/reports/dsr`, { waitUntil: 'domcontentloaded' });
        await admin.getByLabel('Business date').fill(day);
        await admin.getByRole('button', { name: 'Current finalized · v3' }).click();
        const adminReport = admin.getByRole('dialog');
        await adminReport.getByRole('table', { name: 'Sales and expenses summary' }).getByText('279.50', { exact: true }).waitFor();
        expect(await adminReport.getByRole('button', { name: /Finalize Version|Start revision/ }).count()).toBe(0);
        await adminReport.screenshot({ path: path.join(evidenceDir, 'admin-finalized.png') });

        // The old API only has the legacy POST path and sends this 404 for worksheet requests.
        await page.route('**/api/dsr/**/2026-10-03/paper', (route) => route.fulfill({
          status: 404, json: { data: null, error: { code: 'NOT_FOUND' }, meta: null },
        }));
        await page.goto(webUrl + '/supervisor/reports/dsr', { waitUntil: 'domcontentloaded' });
        await page.getByLabel('Business date').fill('2026-10-03');
        await page.getByRole('button', { name: /2026-10-03/ }).click();
        const compatibleReport = page.getByRole('dialog');
        await compatibleReport.getByText('Editing becomes available after the worksheet API update.').waitFor();
        await compatibleReport.getByRole('rowheader', { name: 'Cash On Hand', exact: true }).waitFor();
        expect(await compatibleReport.getByRole('button', { name: /Start revision|Finalize Version|Save edits/ }).count()).toBe(0);

      } finally {
        await browser.close();
      }
    } finally {
      web?.kill();
    }
  }, 300_000);
});
