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
// Knobs:
//   MIGRATE_ON_BUILD=off   skip entirely (keep deployments shipping while debugging)
//   MIGRATE_DRY_RUN=1      print the command that would run, execute nothing
//   PRODUCTION_BRANCH      override the branch treated as production (default "main")
//   D1_DATABASE_NAME       override the database name/binding (default "mtls-db")
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const DB = process.env.D1_DATABASE_NAME || 'mtls-db';
const PRODUCTION_BRANCH = process.env.PRODUCTION_BRANCH || 'main';
const DRY_RUN = process.env.MIGRATE_DRY_RUN === '1';

const log = (msg) => console.log(`[migrate] ${msg}`);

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

log(`branch="${branch || '(unknown)'}" -> ${isProduction ? 'PRODUCTION' : 'PREVIEW'} database "${DB}"`);
if (isProduction) {
  log('this writes to the PRODUCTION database');
}
log(`command: wrangler ${args.join(' ')}`);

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

const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env: process.env });

if (res.error) {
  console.error(`[migrate] could not start wrangler: ${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  console.error(
    `[migrate] wrangler exited with ${res.status} — failing the build on purpose so a deployment ` +
      'cannot ship ahead of a schema it depends on',
  );
  process.exit(res.status ?? 1);
}

log('migrations applied');
