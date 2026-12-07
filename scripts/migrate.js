#!/usr/bin/env node
// Applies pending D1 migrations during a Cloudflare Pages build.
//
// Why here: Pages runs the build command before it publishes the deployment, so the
// schema is always ahead of the code that depends on it. Pages never applies D1
// migrations itself, and a plain `npm run build` locally must never touch a remote DB.
//
// Target selection:
//   CF_PAGES_BRANCH === PRODUCTION_BRANCH (default "main") -> production D1
//   any other branch                                      -> preview D1, via --preview,
//     which resolves `preview_database_id` from wrangler.toml
//
// Credentials: prefer the dedicated pair below. The account that OWNS the D1 database is
// not necessarily the account the application uses at runtime — a Pages project binds a
// database from its own account, while the app's own API token may point at a different
// (e.g. test) account. Falling back to CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID is
// only correct when those already belong to the database's account.
//   D1_MIGRATE_API_TOKEN   token with D1 write in the account that owns the database
//   D1_MIGRATE_ACCOUNT_ID  that account's ID
//
// Knobs:
//   MIGRATE_ON_BUILD=off   skip entirely (keep deployments shipping while debugging)
//   MIGRATE_DRY_RUN=1      print the command that would run, execute nothing
//   PRODUCTION_BRANCH      override the branch treated as production (default "main")
//   D1_DATABASE_NAME       override the database name/binding (default "mtls-db")
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const DEFAULT_DB = 'mtls-db';
const DB = process.env.D1_DATABASE_NAME || DEFAULT_DB;
const PRODUCTION_BRANCH = process.env.PRODUCTION_BRANCH || 'main';
const DRY_RUN = process.env.MIGRATE_DRY_RUN === '1';

const token = process.env.D1_MIGRATE_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || '';
const accountId = process.env.D1_MIGRATE_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || '';
const usesDedicatedCredentials = Boolean(process.env.D1_MIGRATE_API_TOKEN);
const dbNameOverridden = Boolean(process.env.D1_DATABASE_NAME);

const log = (msg) => console.log(`[migrate] ${msg}`);
const warn = (msg) => console.warn(`[migrate] ${msg}`);

if (process.env.MIGRATE_ON_BUILD === 'off') {
  log('disabled via MIGRATE_ON_BUILD=off — skipping');
  process.exit(0);
}

if (!process.env.CF_PAGES) {
  log('not a Pages build (CF_PAGES unset) — skipping, nothing remote was touched');
  process.exit(0);
}

const branch = process.env.CF_PAGES_BRANCH || '';
const isProduction = branch === PRODUCTION_BRANCH;
const args = ['d1', 'migrations', 'apply', DB, '--remote', ...(isProduction ? [] : ['--preview'])];

// Log only constants and booleans. Environment-derived values are never printed: the build
// log is widely readable and static analysis rightly flags env values as potentially secret.
log(`target: ${isProduction ? 'PRODUCTION' : 'PREVIEW'}`);
log(`database: ${dbNameOverridden ? 'name taken from D1_DATABASE_NAME' : DEFAULT_DB}`);
log(`credentials: ${usesDedicatedCredentials ? 'dedicated D1_MIGRATE_*' : 'fallback CLOUDFLARE_*'}`);
log(`account id configured: ${accountId ? 'yes' : 'no'}`);
if (isProduction) {
  log('this writes to the PRODUCTION database');
}
log(`command: wrangler d1 migrations apply <database> --remote${isProduction ? '' : ' --preview'}`);

if (!token || !accountId) {
  warn(
    'no D1 credentials in this environment — skipping migrations. Set D1_MIGRATE_API_TOKEN and ' +
      'D1_MIGRATE_ACCOUNT_ID (a token with D1 write in the account that owns the database).',
  );
  process.exit(0);
}

if (DRY_RUN) {
  log('dry run (MIGRATE_DRY_RUN=1) — not executed');
  process.exit(0);
}

// Prefer the locally installed wrangler (a devDependency) so the build does not depend on
// network resolution; fall back to npx without installing anything new.
const localBin = 'node_modules/.bin/wrangler';
const hasLocal = fs.existsSync(localBin);
const cmd = hasLocal ? localBin : 'npx';
const cmdArgs = hasLocal ? args : ['--no-install', 'wrangler', ...args];

const res = spawnSync(cmd, cmdArgs, {
  stdio: ['inherit', 'pipe', 'pipe'],
  encoding: 'utf8',
  env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId },
});

// Echo wrangler's output so the build log stays complete.
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);

if (res.error) {
  console.error(`[migrate] could not start wrangler: ${res.error.message}`);
  process.exit(1);
}

if (res.status !== 0) {
  const output = `${res.stdout || ''}${res.stderr || ''}`;
  if (/\b7403\b|not authorized to access this service|Authentication error|10000/i.test(output)) {
    console.error(
      '[migrate] these credentials cannot reach that database: the account owning the D1 database is not ' +
        'the account they belong to. Set D1_MIGRATE_API_TOKEN + D1_MIGRATE_ACCOUNT_ID to the account that ' +
        'hosts the Pages project and the database, or set MIGRATE_ON_BUILD=off to skip migrations here.',
    );
  }
  console.error(
    `[migrate] wrangler exited with ${res.status} — failing the build on purpose so a deployment ` +
      'cannot ship ahead of a schema it depends on',
  );
  process.exit(res.status ?? 1);
}

log('migrations applied');
