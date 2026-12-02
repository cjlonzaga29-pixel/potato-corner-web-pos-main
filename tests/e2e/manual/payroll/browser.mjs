import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { WEB, OUT, login, waitForController } from '../p62/lib.mjs';
import { prisma } from '../p62/db.mjs';

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const [year, month] = today.split('-').map(Number);
const previous = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
const cutoffStart = previous + '-01';
const day = previous + '-07';
const weekday = new Date(day + 'T00:00:00Z').getUTCDay();
const manila = (date, clock) => new Date(date + 'T' + clock + ':00+08:00');
const tag = Date.now().toString(36).slice(-6);
const branchName = 'Payroll Fixture ' + tag;
const staffName = 'Mira Example ' + tag;
const supervisorPath = '/supervisor/reports/payroll';

async function fixture() {
  const branch = await prisma.branch.create({
    data: {
      name: branchName,
      code: 'PY' + tag,
      address: 'Local fixture',
      city: 'Local',
      status: 'active',
    },
  });
  const supervisor = await prisma.user.findFirstOrThrow({
    where: { email: 'supervisor@potatocorner.test' },
  });
  const employee = await prisma.user.create({
    data: {
      firstName: 'Mira',
      lastName: 'Example ' + tag,
      employeeId: 'PY-' + tag,
      role: 'staff',
      employmentType: 'regular',
      mustChangePassword: false,
    },
  });
  await prisma.userBranchAssignment.createMany({
    data: [
      { branchId: branch.id, userId: supervisor.id },
      { branchId: branch.id, userId: employee.id, assignedAt: manila(cutoffStart, '00:00') },
    ],
  });
  const shift = await prisma.attendanceRecord.create({
    data: {
      branchId: branch.id,
      employeeId: employee.id,
      clockInServerTime: manila(day, '08:00'),
      clockOutServerTime: manila(day, '16:35'),
      clockInGpsStatus: 'within_radius',
    },
  });
  return { branch, employee, shift };
}

async function chooseBranch(page, to) {
  if (await page.getByRole('button', { name: to, exact: true }).count()) return;
  await page.locator('button[aria-haspopup=menu].justify-between').first().click();
  await page.getByRole('menuitem', { name: new RegExp(to) }).click();
}

async function screen(page, name) {
  await expect(page.locator('[data-sonner-toast][data-visible=true]')).toHaveCount(0);
  await page.screenshot({ path: path.join(OUT, name + '.png'), animations: 'disabled' });
}

await mkdir(OUT, { recursive: true });
const { branch, employee, shift } = await fixture();
const otherBranch = await prisma.branch.findUniqueOrThrow({
  where: { code: 'MAIN01' },
  select: { name: true },
});
const browser = await chromium.launch({
  headless: process.env.P62_HEADED !== '1',
  executablePath: process.env.PAYROLL_CHROMIUM_EXECUTABLE,
});
try {
  const supervisor = await browser.newContext({
    viewport: { width: 1366, height: 850 },
    timezoneId: 'Asia/Manila',
    serviceWorkers: 'allow',
    acceptDownloads: true,
  });
  const page = await supervisor.newPage();
  page.setDefaultTimeout(12000);
  await login(page, 'supervisor');
  await waitForController(page);
  await page.goto(WEB + supervisorPath);
  await chooseBranch(page, branchName);
  await page.getByRole('button', { name: 'Payroll Settings', exact: true }).click();
  await page.getByLabel('Business timezone').fill('Asia/Manila');
  await page.getByText('Semi-monthly (two cutoffs)', { exact: true }).click();
  await page.getByLabel('First cutoff day').fill('15');
  await page.getByRole('radio', { name: 'Breaks are unpaid', exact: true }).click();
  await page.getByLabel('Effective cutoff start').fill(cutoffStart);
  await page.getByLabel('Regular shift length in minutes').fill('480');
  await page.getByLabel('Branch hourly OT rate (optional)').fill('120');
  await page.getByLabel('Apply night differential').selectOption('off');
  await page.getByLabel('Extra percent on regular rate').fill('25');
  await page.getByLabel('Extra percent on approved OT rate').fill('25');
  await page.getByLabel('Include rest premium in night basis').selectOption('false');
  await page.getByRole('button', { name: 'Save policy' }).click();
  await page.getByRole('button', { name: 'Payroll Settings', exact: true }).waitFor();

  await page.getByRole('button', { name: 'Payroll Settings', exact: true }).click();
  const schedule = page
    .locator('form')
    .filter({ has: page.getByRole('heading', { name: 'Recurring rest days' }) });
  await schedule.getByRole('combobox').selectOption(employee.id);
  await schedule.getByLabel('Effective from').fill(cutoffStart);
  await schedule
    .getByLabel(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][weekday], { exact: true })
    .check();
  await schedule.getByLabel('Reason', { exact: true }).fill('Record planned rest day');
  await schedule.getByRole('button', { name: 'Save recurring rest days' }).click();
  await expect(schedule.getByLabel('Effective from')).toHaveValue('');
  await screen(page, 'payroll-settings');
  await page.getByRole('button', { name: 'Back to payroll', exact: true }).first().click();
  await page.getByLabel('Pay period').selectOption(cutoffStart + '/' + previous + '-15');
  const row = page.getByRole('row').filter({ hasText: staffName });
  await expect(row).toContainText('Needs review');
  await row.getByRole('button', { name: 'Edit Pay Rate' }).click();
  const rate = page.getByRole('dialog', { name: 'Add hourly rate' });
  await rate.locator('#rate-effective').fill(cutoffStart);
  await rate.locator('#rate-hourly').fill('80');
  await rate.getByLabel('Hourly OT rate (optional)').fill('120');
  await rate.locator('#rate-reason').fill('Recorded base rate');
  await rate.getByRole('button', { name: 'Add rate' }).click();
  await expect(rate).toBeHidden();

  await row.getByRole('button', { name: 'Review', exact: true }).click();
  const calendar = page.getByRole('dialog', { name: staffName });
  await expect(calendar).toBeVisible();
  const firstDay = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(day + 'T00:00:00Z'));
  await expect(calendar.getByRole('button', { name: firstDay })).toContainText('35m OT');
  await expect(calendar.getByRole('button', { name: firstDay })).toContainText(
    'Worked on Rest Day',
  );
  await expect(calendar.getByRole('button', { name: 'Finalize & Create Payslip' })).toBeDisabled();
  await screen(page, 'payroll-calendar-desktop');
  for (const [width, height, label] of [
    [1366, 540, 'short'],
    [820, 960, 'tablet'],
    [390, 844, 'phone'],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(
      calendar.getByRole('button', { name: 'Close', exact: true }).last(),
    ).toBeInViewport();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await screen(page, 'payroll-calendar-' + label);
  }

  await page.setViewportSize({ width: 1366, height: 850 });
  await calendar.getByRole('button', { name: firstDay }).focus();
  await page.keyboard.press('Enter');
  const dayDialog = page.getByRole('dialog', { name: firstDay });
  await dayDialog.getByRole('button', { name: 'Correct Attendance' }).click();
  const correction = page.getByRole('dialog', { name: 'Correct attendance' });
  await correction.getByLabel('Proposed clock-out').fill(day + 'T16:40');
  await correction
    .getByLabel('Reason', { exact: true })
    .fill('Test cancellation of a proposed change');
  await screen(page, 'payroll-correction');
  await correction.getByRole('button', { name: 'Cancel' }).click();
  await expect(correction).toBeHidden();
  expect(await prisma.attendanceRecord.count({ where: { originalRecordId: shift.id } })).toBe(0);

  await dayDialog.getByRole('button', { name: 'Correct Attendance' }).click();
  await correction.getByLabel('Proposed clock-in').fill(day + 'T08:05');
  await correction.getByLabel('Proposed clock-out').fill(day + 'T16:40');
  await correction
    .getByLabel('Reason', { exact: true })
    .fill('Correct clock times from the signed attendance sheet');
  await correction.getByRole('button', { name: 'Preview pay change' }).click();
  await expect(correction.getByRole('status')).toContainText('640.00');
  await correction.getByRole('button', { name: 'Save Correction' }).click();
  await expect(correction).toBeHidden();
  expect(await prisma.attendanceRecord.count({ where: { originalRecordId: shift.id } })).toBe(1);

  await dayDialog.getByRole('button', { name: 'Review overtime' }).click();
  const overtime = page.getByRole('dialog', { name: 'Overtime decision' });
  await overtime
    .getByLabel('Reason', { exact: true })
    .fill('Supervisor confirms extra worked time');
  await overtime.getByRole('button', { name: 'Preview pay change' }).click();
  await expect(overtime.getByRole('status')).toContainText('70.00');
  await overtime.getByRole('button', { name: 'Save decision' }).click();
  await expect(overtime).toBeHidden();
  await dayDialog.getByRole('button', { name: 'Review rest-day work' }).click();
  const rest = page.getByRole('dialog', { name: 'Rest-day work decision' });
  await rest
    .getByLabel('Reason', { exact: true })
    .fill('Supervisor confirms work on the scheduled rest day');
  await rest.getByRole('button', { name: 'Save decision' }).click();
  await expect(rest).toBeHidden();
  await dayDialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(calendar.getByRole('button', { name: firstDay })).toBeFocused();
  await calendar.getByRole('button', { name: 'Finalize & Create Payslip' }).click();
  const confirm = page.getByRole('dialog', { name: 'Finalize payroll' });
  await confirm.getByRole('checkbox').check();
  await confirm.getByRole('button', { name: 'Finalize', exact: true }).click();
  const payslip = page.getByRole('dialog', { name: 'Payslip', exact: true });
  await expect(payslip).toContainText('887.50');
  await expect(payslip).toContainText('Not marked paid');
  await screen(page, 'payroll-payslip');
  const pdf = page.waitForEvent('download');
  await payslip.getByRole('button', { name: 'Download PDF', exact: true }).click();
  await (await pdf).saveAs(path.join(OUT, 'payroll-payslip.pdf'));
  await page.evaluate(() => {
    window.print = () => {
      document.body.dataset.payrollPrint = 'true';
    };
  });
  await payslip.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-payroll-print', 'true');
  await page.pdf({
    path: path.join(OUT, 'payroll-print.pdf'),
    preferCSSPageSize: true,
    format: 'A4',
  });
  await payslip.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(row).toContainText('Finalized');
  await row.getByRole('button', { name: 'View Payslip' }).click();
  await expect(payslip).toContainText('887.50');
  await payslip.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('link', { name: 'Payroll Reports', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: staffName })).toContainText('887.50');
  await screen(page, 'payroll-supervisor-reports');
  await page.evaluate(
    ({ employeeName, branchLabel }) => {
      const content = document.querySelector('main');
      window.payrollBranchFlash = false;
      if (!content) throw new Error('Missing report content');
      const observer = new MutationObserver(() => {
        const text = content.textContent ?? '';
        if (
          text.includes(branchLabel) &&
          [...content.querySelectorAll('tr')].some((row) => row.textContent?.includes(employeeName))
        ) {
          window.payrollBranchFlash = true;
        }
      });
      observer.observe(content, { childList: true, subtree: true, characterData: true });
      window.stopPayrollBranchObserver = () => observer.disconnect();
    },
    { employeeName: staffName, branchLabel: otherBranch.name },
  );
  await chooseBranch(page, otherBranch.name);
  await expect(page.getByRole('row').filter({ hasText: staffName })).toHaveCount(0);
  expect(
    await page.evaluate(() => {
      window.stopPayrollBranchObserver();
      return window.payrollBranchFlash;
    }),
  ).toBe(false);
  expect(await prisma.payrollRunLine.count({ where: { run: { branchId: branch.id } } })).toBe(1);

  const admin = await browser.newContext({
    viewport: { width: 1366, height: 850 },
    timezoneId: 'Asia/Manila',
    serviceWorkers: 'allow',
  });
  const adminPage = await admin.newPage();
  await login(adminPage, 'admin');
  await waitForController(adminPage);
  await adminPage.goto(WEB + '/admin/reports/payroll');
  await expect(adminPage.getByRole('row').filter({ hasText: staffName })).toContainText('887.50');
  await expect(adminPage.getByRole('button', { name: 'Payroll Settings' })).toHaveCount(0);
  await screen(adminPage, 'payroll-admin-reports');
  console.log(
    'PASS: production browser flow, service worker, four viewports, cancellation, approval, snapshot, download, print CSS and reports',
  );
} finally {
  await browser.close();
  await prisma.$disconnect();
}
