// Run from any directory. Both the production Webpack build and browser fixture use loopback.
import { spawn } from 'node:child_process';
import { error as reportError } from 'node:console';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, createWriteStream, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

const root = path.resolve(import.meta.dirname, '../../..');
const api = path.join(root, 'apps', 'api');
const web = path.join(root, 'apps', 'web');
const build = process.argv.includes('--build-web');
const browser = process.argv.includes('--browser');
const artifacts = process.env.DSR_EVIDENCE_DIR || path.join(root, 'docs', 'runbooks', 'supervisor-dsr-paper-evidence');
const logs = path.join(root, '.turbo');
mkdirSync(logs, { recursive: true });

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:NEXT_PUBLIC_|SENTRY_|SUPABASE_|RESEND_|VERCEL_|DATABASE_URL$|DIRECT_URL$|TEST_PG_|DSR_|PDF_REQUEST_DEADLINE_MS$)/i.test(key)));
Object.assign(env, {
  CI: '1', npm_config_offline: 'true', NEXT_TELEMETRY_DISABLED: '1',
  NEXT_PUBLIC_API_URL: 'http://127.0.0.1:4317', NEXT_PUBLIC_SOCKET_URL: 'http://127.0.0.1:4317',
  NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:3317', NODE_ENV: build ? 'production' : 'test',
  SENTRY_AUTH_TOKEN: '', SENTRY_DSN: '', NEXT_PUBLIC_SENTRY_DSN: '',
});
const secrets = [];

if (build) {
  const lintConfig = realpathSync(path.join(web, 'node_modules', 'eslint-config-next'));
  env.NODE_PATH = [path.join(web, 'node_modules'), path.dirname(lintConfig)].join(path.delimiter);
  if (process.env.DSR_INTER_FONT) {
    // Keep the supplied cached Inter bytes outside .next, which Webpack can replace.
    const font = path.join(logs, 'dsr-validation-inter.woff2');
    copyFileSync(process.env.DSR_INTER_FONT, font);
    const url = process.platform === 'win32' ? font.replace(/^[A-Z]:/i, '').replaceAll('\\', '/') : font;
    const responses = path.join(logs, 'dsr-validation-fonts.json');
    writeFileSync(responses, JSON.stringify({
      'https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap':
        `/* latin */\n@font-face { font-family: 'Inter'; font-style: normal; font-weight: 100 900; font-display: swap; src: url(${url}) format('woff2'); }`,
    }));
    env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES = responses;
  }
} else {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fixtureSecrets = {
    JWT_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    JWT_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
    JWT_REFRESH_SECRET: randomBytes(48).toString('hex'),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    HASH_KEY: randomBytes(32).toString('base64'),
    STAFF_PIN_HMAC_SECRET: randomBytes(32).toString('hex'),
  };
  Object.assign(env, fixtureSecrets, {
    SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'dsr-local-fixture-only',
    DSR_BROWSER_CHANNEL: process.env.DSR_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : ''),
  });
  secrets.push(...Object.values(fixtureSecrets).flatMap((value) => value.split('\n')).filter((line) => line.length > 24));
  if (browser || process.argv.includes('--capture')) env.DSR_EVIDENCE_DIR = artifacts;
  if (browser) env.DSR_COMPILED_API = '1';
  if (!browser) env.DSR_SKIP_BROWSER = '1';
}

const suite = process.argv.includes('--full') ? '' : process.argv.includes('--regression')
  ? [
    'src/modules/dsr/dsr.integration.test.ts', 'src/modules/extra-supplies/p61-extra-supplies.integration.test.ts',
    'src/modules/expenses/expenses.service.test.ts', 'src/modules/cash/cash.service.test.ts', 'src/modules/product-components/unit-conversion.util.test.ts',
    'src/lib/reports/p62-pdf-isolation.test.ts', 'src/lib/reports/p62-pdf-routes.integration.test.ts',
  ].join(' ')
  : 'src/modules/dsr/dsr.integration.test.ts';
const args = build ? ['node_modules/next/dist/bin/next', 'build'] : [
  'node_modules/tsx/dist/cli.mjs', 'scripts/with-test-postgres.ts',
  `node node_modules/vitest/vitest.mjs run --no-file-parallelism ${suite}`,
];
const log = createWriteStream(path.join(logs, build ? 'dsr-paper-webpack.log' : 'dsr-paper-api.log'), { flags: 'a' });
log.write(`\n${new Date().toISOString()} ${build ? 'Production Webpack build' : browser ? 'API and production browser checks' : 'API checks'}\n`);
const child = spawn(process.execPath, args, { cwd: build ? web : api, env, windowsHide: true });
for (const stream of [child.stdout, child.stderr]) {
  createInterface({ input: stream }).on('line', (line) => {
    let safe = line.replace(/(postgres(?:ql)?:\/\/)[^\s@]+@/gi, '$1[redacted]@');
    for (const secret of secrets) safe = safe.replaceAll(secret, '[redacted]');
    log.write(`${safe}\n`);
    process.stdout.write(`${safe}\n`);
  });
}
child.on('error', (error) => { reportError(error.code); process.exitCode = 1; });
child.on('close', (code) => { log.end(); process.exitCode = code ?? 1; });
