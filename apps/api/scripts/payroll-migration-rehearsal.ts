import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import EmbeddedPostgres from 'embedded-postgres';

const migration = '20261203120000_employee_payroll_workflow';
const require = createRequire(import.meta.url);
const prismaCli = require.resolve('prisma/build/index.js');
const working = await mkdtemp(path.join(tmpdir(), 'pos-payroll-rehearsal-'));
const source = path.resolve('prisma');
const staged = path.join(working, 'prisma');
const port = 40000 + Math.floor(Math.random() * 20000);
const password = randomUUID();
const database = 'payroll_rehearsal';
const url = 'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/' + database;
const postgres = new EmbeddedPostgres({
  databaseDir: path.join(working, 'db'),
  user: 'postgres',
  password,
  port,
  persistent: false,
});
const client = new PrismaClient({ datasourceUrl: url });
let started = false;

function migrate() {
  const result = spawnSync(
    process.execPath,
    [prismaCli, 'migrate', 'deploy', '--schema', path.join(staged, 'schema.prisma')],
    {
      env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
      encoding: 'utf8',
    },
  );
  if (result.status === 0) return;
  const output = (result.stdout + result.stderr)
    .replaceAll(url, '[local database]')
    .replaceAll(password, '[redacted]');
  throw new Error('Migration failed\n' + output);
}

async function legacySnapshot() {
  const [entry] = await client.$queryRaw<Array<{ data: string }>>`
    SELECT jsonb_build_object(
      'run', (SELECT to_jsonb(r) - 'employee_id' - 'branch_name_snapshot' FROM payroll_runs r WHERE id = 'rehearsal-run'),
      'line', (SELECT to_jsonb(l) FROM payroll_run_lines l WHERE id = 'rehearsal-line'),
      'claim', (SELECT to_jsonb(c) FROM payroll_attendance_claims c WHERE id = 'rehearsal-claim'),
      'record', (SELECT to_jsonb(a) FROM attendance_records a WHERE id = 'rehearsal-attendance'),
      'policy', (SELECT to_jsonb(p) - 'effective_from' - 'regular_shift_minutes' - 'default_overtime_rate' - 'night_policy' - 'rest_day_policy' FROM payroll_policies p WHERE id = 'rehearsal-policy'),
      'rate', (SELECT to_jsonb(e) - 'overtime_rate' FROM employee_pay_rates e WHERE id = 'rehearsal-rate')
    )::text AS data
  `;
  assert.ok(entry);
  return entry.data;
}

try {
  await postgres.initialise();
  await postgres.start();
  started = true;
  await postgres.createDatabase(database);
  await cp(source, staged, {
    recursive: true,
    filter: (file) => path.basename(file) !== migration,
  });
  const stagedMigrations = await readdir(path.join(staged, 'migrations'));
  assert.ok(!stagedMigrations.includes(migration));
  migrate();

  const branch = await client.branch.create({
    data: {
      name: 'Rehearsal Branch',
      code: 'RHR01',
      address: 'Local fixture',
      city: 'Local',
      status: 'active',
    },
  });
  const person = await client.user.create({
    data: {
      firstName: 'Rehearsal',
      lastName: 'Employee',
      role: 'staff',
      employmentType: 'regular',
      employeeId: 'RHR-E1',
    },
  });
  await client.attendanceRecord.create({
    data: {
      id: 'rehearsal-attendance',
      employeeId: person.id,
      branchId: branch.id,
      clockInGpsStatus: 'within_radius',
      clockInServerTime: new Date('2026-10-01T00:00:00Z'),
      clockOutServerTime: new Date('2026-10-01T08:00:00Z'),
    },
  });
  await client.$executeRaw`INSERT INTO payroll_policies (id, branch_id, version, timezone, period_type, break_treatment, created_by, created_by_name)
    VALUES ('rehearsal-policy', ${branch.id}, 1, 'Asia/Manila', 'monthly', 'unpaid', ${person.id}, 'Fixture reviewer')`;
  await client.$executeRaw`INSERT INTO employee_pay_rates (id, employee_id, branch_id, effective_from, hourly_rate, reason, created_by, created_by_name)
    VALUES ('rehearsal-rate', ${person.id}, ${branch.id}, DATE '2026-10-01', 80.50, 'Fixture rate', ${person.id}, 'Fixture reviewer')`;
  await client.$executeRaw`INSERT INTO payroll_runs (id, branch_id, period_start, period_end, status, created_by, updated_at, finalized_at,
      finalized_by, finalized_by_name, policy_snapshot, rate_snapshot, issue_snapshot, scope_acknowledged_at, fingerprint, calculated_total)
    VALUES ('rehearsal-run', ${branch.id}, DATE '2026-10-01', DATE '2026-10-31', 'finalized', ${person.id}, NOW(), NOW(),
      ${person.id}, 'Fixture reviewer', '{"version":1}', '[{"rate":"80.50"}]', '[]', NOW(), repeat('a', 64), 644.00)`;
  await client.$executeRaw`INSERT INTO payroll_run_lines (id, run_id, employee_id, employee_name, payable_ms, basic_pay, earnings_adjustments, deductions, calculated_total, details)
    VALUES ('rehearsal-line', 'rehearsal-run', ${person.id}, 'Rehearsal Employee', 28800000, 644.00, 0, 0, 644.00, '{"calculated_total":"644.00"}')`;
  await client.$executeRaw`INSERT INTO payroll_attendance_claims (id, attendance_record_id, run_id, employee_id)
    VALUES ('rehearsal-claim', 'rehearsal-attendance', 'rehearsal-run', ${person.id})`;

  const before = await legacySnapshot();
  await cp(path.join(source, 'migrations', migration), path.join(staged, 'migrations', migration), {
    recursive: true,
  });
  migrate();
  assert.equal(await legacySnapshot(), before, 'Legacy rows differ after migration');
  const added = await client.payrollRun.findUniqueOrThrow({
    where: { id: 'rehearsal-run' },
    select: { employeeId: true, branchNameSnapshot: true },
  });
  assert.deepEqual(added, { employeeId: null, branchNameSnapshot: null });
  console.log(
    'PASS: populated legacy run, line, claim, attendance, policy and rate were unchanged',
  );
} finally {
  await client.$disconnect();
  if (started) await postgres.stop();
  assert.equal(path.dirname(path.resolve(working)), path.resolve(tmpdir()));
  assert.ok(path.basename(working).startsWith('pos-payroll-rehearsal-'));
  await rm(working, { recursive: true, force: true });
}
