/// <reference types="@cloudflare/workers-types" />

import { Hono } from 'hono';
import { handle } from 'hono/cloudflare-pages';
import { HTTPException } from 'hono/http-exception';
import { drizzle } from 'drizzle-orm/d1';
import { certificates, users, appMetadata, hostnameAssociations } from '../../src/db/schema';
import { eq, desc, and, isNull, lt } from 'drizzle-orm';
import forge from 'node-forge';
import { encryptText } from './utils/crypto';
import { checkAndSendExpiryNotifications, sendTestNotification } from './utils/notificationService';
import { isServiceKey, isFlagEnabled, validateTeamDomain, serviceUserKey, CLIENT_ID_CLAIM, SERVICE_FLAG_KEY } from './utils/accessPolicy';
import { verifyAccessJwt } from './utils/access';

type Env = {
  DB: D1Database;
  CLOUDFLARE_ZONE_ID: string;
  CLOUDFLARE_API_TOKEN: string;
  MOCK_USER_EMAIL?: string;
  ADMIN_USER?: string;
  ENVIRONMENT?: string;
  ENCRYPTION_SECRET?: string;
  CLOUDFLARE_MTLS_RULESET_ID?: string;
  CLOUDFLARE_MTLS_RULE_ID?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_DEBUG_CLAIMS?: string;
};

const app = new Hono<{ Bindings: Env; Variables: { userEmail: string; identity: { kind: 'human' } | { kind: 'service'; id: string } } }>().basePath('/api');

function newErrorId(): string {
  return crypto.randomUUID().slice(0, 8);
}

const NO_SUCH_TABLE_HINT = 'Database schema looks missing. Pages does not run D1 migrations on deploy: run `npm run db:migrate:remote` (or `db:migrate:local` for local dev).';

/** Walk the err.cause chain (Drizzle wraps the driver error) looking for "no such table". */
function hasNoSuchTable(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: any = err;
  for (let i = 0; cur && i < 10 && !seen.has(cur); i++) {
    seen.add(cur);
    const msg = typeof cur === 'string' ? cur : cur.message;
    if (typeof msg === 'string' && /no such table/i.test(msg)) return true;
    cur = cur.cause;
  }
  return false;
}

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.message, status: err.status }, err.status);
  }
  // A malformed request body (c.req.json() on invalid JSON) is the client's fault.
  if (err instanceof SyntaxError) {
    return c.json({ error: 'Invalid JSON in request body', status: 400 }, 400);
  }
  // Log full detail (may contain SQL and bound params) server-side only.
  const errorId = newErrorId();
  console.error(`[${errorId}] Unhandled error on ${c.req.method} ${c.req.path}:`, err);
  const body: { error: string; status: 500; errorId: string; hint?: string } = {
    error: `Internal server error (ref ${errorId})`,
    status: 500,
    errorId
  };
  if (hasNoSuchTable(err)) body.hint = NO_SUCH_TABLE_HINT;
  return c.json(body, 500);
});

app.use('*', async (c, next) => {
  const isProduction = c.env.ENVIRONMENT === 'production';
  const headerEmail = c.req.header('cf-access-authenticated-user-email');
  const assertion = headerEmail ? undefined : c.req.header('cf-access-jwt-assertion');

  // A human email never carries the service prefix; keep the two namespaces apart.
  if (headerEmail && headerEmail.startsWith('service:')) {
    return c.json({ error: 'Unauthorized: Invalid Cloudflare Access header' }, 401);
  }

  let email: string;
  if (headerEmail || !assertion) {
    // Human path (unchanged): Access header, or the non-production mock fallback.
    if (isProduction && !headerEmail) {
      return c.json({ error: 'Unauthorized: Missing Cloudflare Access headers' }, 401);
    }
    email = headerEmail || c.env.MOCK_USER_EMAIL || '';
    c.set('identity', { kind: 'human' });
  } else {
    // Service path: Access service token, verified from the JWT assertion.
    const teamDomain = validateTeamDomain(c.env.ACCESS_TEAM_DOMAIN);
    const audience = c.env.ACCESS_AUD;
    if (CLIENT_ID_CLAIM === null || !teamDomain || !audience) {
      // Claim-name observation step (design §9.3, S0): when ACCESS_DEBUG_CLAIMS=1 and the
      // verifier is otherwise configured, verify the token once and log which claim *names*
      // are present and which of them look like an Access service-token Client ID. Values
      // are never logged. Nothing is granted: this branch always ends in the same 401.
      if (c.env.ACCESS_DEBUG_CLAIMS === '1' && teamDomain && audience) {
        const probe = await verifyAccessJwt(assertion, { teamDomain, audience, allowMissingClientId: true });
        if ('error' in probe) {
          console.error(`[claims] probe failed: ${probe.error} (${probe.reason})`);
        } else {
          const names = Object.keys(probe.claims);
          const clientIdLike = names.filter((name) => {
            const value = probe.claims[name];
            return typeof value === 'string' && /^[0-9a-f]{32}\.access$/i.test(value);
          });
          const exp = Number(probe.claims.exp);
          const iat = Number(probe.claims.iat);
          const lifetime = Number.isFinite(exp) && Number.isFinite(iat) ? exp - iat : 'unknown';
          console.log(
            `[claims] names=${names.join(',')} clientIdLike=${clientIdLike.join(',') || 'none'} lifetime=${lifetime}`,
          );
        }
      }
      console.error(`[${newErrorId()}] service auth not configured`);
      return c.json({ error: 'Unauthorized: Missing Cloudflare Access headers' }, 401);
    }

    const result = await verifyAccessJwt(assertion, { teamDomain, audience });
    if ('error' in result) {
      const errorId = newErrorId();
      console.error(`[${errorId}] service token rejected (${result.error}): ${result.reason}`);
      if (result.error === 'unavailable') {
        c.header('Retry-After', '30');
        return c.json({ error: 'Service unavailable: cannot verify Access token', status: 503, errorId }, 503);
      }
      return c.json({ error: 'Unauthorized: Invalid Access token', status: 401, errorId }, 401);
    }

    // Flag is read after verification (a forged token learns nothing) and never cached.
    let flag: string | undefined;
    try {
      const row = await drizzle(c.env.DB).select().from(appMetadata).where(eq(appMetadata.key, SERVICE_FLAG_KEY)).get();
      flag = row?.value;
    } catch (e) {
      const errorId = newErrorId();
      console.error(`[${errorId}] service flag read failed`, e);
      c.header('Retry-After', '30');
      return c.json({ error: 'Service unavailable: cannot determine service account status', status: 503, errorId }, 503);
    }
    if (!isFlagEnabled(flag)) {
      const errorId = newErrorId();
      console.error(`[${errorId}] service accounts disabled; rejected id=${result.clientId}`);
      return c.json({ error: 'Forbidden: service accounts are disabled', status: 403, errorId }, 403);
    }

    email = serviceUserKey(result.clientId);
    c.set('identity', { kind: 'service', id: result.clientId });
    console.log(`audit: service id=${result.clientId} ${c.req.method} ${c.req.path}`);
  }
  c.set('userEmail', email);

  const db = drizzle(c.env.DB);
  try {
    // Seed ADMIN_USER if specified
    if (c.env.ADMIN_USER) {
      await db.insert(users).values({
        email: c.env.ADMIN_USER,
        role: 'admin',
        createdAt: new Date().toISOString()
      }).onConflictDoNothing().run();
    }
    // Insert currently logged-in user (role is 'admin' if they match ADMIN_USER, else 'user')
    await db.insert(users).values({
      email,
      role: email === c.env.ADMIN_USER ? 'admin' : 'user',
      createdAt: new Date().toISOString()
    }).onConflictDoNothing().run();
  } catch (e) {
    console.error('Failed to sync user', e);
  }

  // Cloudflare Certificate Sync
  try {
    const lastSyncMeta = await db.select().from(appMetadata).where(eq(appMetadata.key, 'last_sync')).get();
    const lastSyncTime = lastSyncMeta ? new Date(lastSyncMeta.value).getTime() : 0;
    const now = Date.now();

    let claimed = false;
    if (now - lastSyncTime > 10 * 60 * 1000) {
      // Claim the slot before doing any work: a single atomic upsert that only updates when the
      // previous claim is older than the stale window, so exactly one concurrent caller wins and a
      // crashed run cannot block sync for longer than that window.
      const staleCutoff = new Date(now - 5 * 60 * 1000).toISOString();
      const won = await db.insert(appMetadata).values({
        key: 'sync_started_at',
        value: new Date(now).toISOString()
      }).onConflictDoUpdate({
        target: appMetadata.key,
        set: { value: new Date(now).toISOString() },
        setWhere: lt(appMetadata.value, staleCutoff)
      }).returning({ key: appMetadata.key }).all();
      claimed = won.length > 0;
    }

    if (claimed) {
      console.log('Sync: Initiating Cloudflare sync...');
      const zoneId = c.env.CLOUDFLARE_ZONE_ID;
      const apiToken = c.env.CLOUDFLARE_API_TOKEN;
      const hasCredentials = zoneId && apiToken;

      if (hasCredentials) {
        // Collect every page. Any failure aborts before the database is touched, because a
        // partial list must never drive the revoke step.
        const PER_PAGE = 50;
        const MAX_PAGES = 20;
        const cfCerts: any[] = [];
        let listComplete = false;
        let totalPages = 1;
        for (let page = 1; page <= totalPages; page++) {
          const cfResponse = await fetch(
            `https://api.cloudflare.com/client/v4/zones/${zoneId}/client_certificates?per_page=${PER_PAGE}&page=${page}`,
            { headers: { 'Authorization': `Bearer ${apiToken}` } }
          );
          if (!cfResponse.ok) {
            console.error(`Sync: Aborted, Cloudflare API returned status ${cfResponse.status} for page ${page}`);
            break;
          }
          let body: any;
          try {
            body = await cfResponse.json();
          } catch {
            console.error(`Sync: Aborted, malformed response on page ${page}`);
            break;
          }
          const info = body?.result_info;
          if (!body || !Array.isArray(body.result) || body.success === false
              || !info || !Number.isInteger(info.total_pages) || info.total_pages < 0
              || !Number.isInteger(info.total_count) || info.total_count < 0) {
            console.error(`Sync: Aborted, malformed response on page ${page}`);
            break;
          }
          if (info.total_pages > MAX_PAGES) {
            console.error(`Sync: Aborted, Cloudflare reports ${info.total_pages} pages (limit ${MAX_PAGES}); not syncing a partial list`);
            break;
          }
          totalPages = info.total_pages;
          cfCerts.push(...body.result);
          if (page >= totalPages) {
            if (cfCerts.length !== info.total_count) {
              console.error(`Sync: Aborted, collected ${cfCerts.length} certificates but Cloudflare reports ${info.total_count}`);
              break;
            }
            listComplete = true;
          }
        }

        if (listComplete) {
          const cfCertIds = new Set<string>();

          // Drop abandoned reservations: pending, never finalised, older than 15 minutes.
          const cutoff = new Date(now - 15 * 60 * 1000).toISOString();
          const stale = await db.select({ id: certificates.id }).from(certificates).where(and(
            eq(certificates.status, 'pending'),
            isNull(certificates.cfCertificateId),
            lt(certificates.createdAt, cutoff)
          )).all();
          for (const row of stale) {
            await db.delete(certificates).where(and(
              eq(certificates.id, row.id),
              eq(certificates.status, 'pending'),
              isNull(certificates.cfCertificateId)
            )).run();
            console.log(`Sync: Deleted abandoned pending reservation ${row.id}`);
          }

          let loggedPendingSkip = false;

          for (const cfCert of cfCerts) {
            cfCertIds.add(cfCert.id);

            // Rows created by this app carry the Cloudflare id in cf_certificate_id;
            // older and imported rows use it as their primary key.
            const existing = (await db.select().from(certificates).where(eq(certificates.cfCertificateId, cfCert.id)).get())
              ?? (await db.select().from(certificates).where(eq(certificates.id, cfCert.id)).get());

            let serialNumber = cfCert.serial_number || '';
            if (!serialNumber && cfCert.certificate) {
              try {
                const forgeCert = forge.pki.certificateFromPem(cfCert.certificate);
                serialNumber = forgeCert.serialNumber;
              } catch (err) {
                console.error('Sync: Failed to parse serial number', err);
              }
            }

            if (!existing) {
              const commonName = cfCert.common_name || '';

              // An in-flight POST /certs reservation owns this certificate; do not duplicate it.
              const owner = await db.select({ id: certificates.id }).from(certificates).where(and(
                eq(certificates.status, 'pending'),
                eq(certificates.commonName, commonName)
              )).get();
              if (owner) {
                if (!loggedPendingSkip) {
                  console.log('Sync: Skipping import of certificate(s) owned by a pending reservation');
                  loggedPendingSkip = true;
                }
                continue;
              }

              const isEmail = commonName.includes('@');
              const issuedTo = isEmail ? commonName : 'imported-cloudflare-cert';

              // Ensure user exists
              await db.insert(users).values({
                email: issuedTo,
                role: 'user',
                createdAt: new Date().toISOString()
              }).onConflictDoNothing().run();

              await db.insert(certificates).values({
                id: cfCert.id,
                issuedTo,
                commonName,
                validityDays: cfCert.validity_days,
                certificatePem: cfCert.certificate,
                status: cfCert.status,
                expiresOn: cfCert.expires_on,
                fingerprintSha256: cfCert.fingerprint_sha256,
                serialNumber,
                createdAt: cfCert.issued_on || new Date().toISOString()
              }).run();
            } else {
              // Update status to active since it exists on Cloudflare
              await db.update(certificates).set({
                status: cfCert.status,
                fingerprintSha256: cfCert.fingerprint_sha256,
                serialNumber: serialNumber || existing.serialNumber
              }).where(eq(certificates.id, existing.id)).run();
            }
          }

          // Mark absent ones as revoked (pending rows have no Cloudflare id yet and are skipped)
          const localCerts = await db.select().from(certificates).all();
          for (const localCert of localCerts) {
            const localCfId = localCert.cfCertificateId ?? localCert.id;
            if (!localCfId.startsWith('mock-') && !cfCertIds.has(localCfId) && localCert.status === 'active') {
              console.log(`Sync: Certificate ${localCert.id} missing from Cloudflare list. Revoking locally...`);
              await db.update(certificates).set({ status: 'revoked' }).where(eq(certificates.id, localCert.id)).run();
            }
          }

          // Update sync time
          await db.insert(appMetadata).values({
            key: 'last_sync',
            value: new Date().toISOString()
          }).onConflictDoUpdate({
            target: appMetadata.key,
            set: { value: new Date().toISOString() }
          }).run();
          console.log('Sync: Cloudflare sync completed successfully.');
        }
      } else {
        console.log('Sync: Skip, Cloudflare credentials not set.');
      }
    }
  } catch (err) {
    console.error('Sync: Error syncing with Cloudflare API', err);
  }

  await next();
});

// Admin validation helper
async function isAdmin(c: any, db: any): Promise<boolean> {
  const email = c.get('userEmail');
  if (!email) return false;
  const user = await db.select().from(users).where(eq(users.email, email)).get();
  return user?.role === 'admin';
}

/**
 * Authorization for certificate mutations (revoke / restore): an admin may act on any
 * certificate, everyone else only on certificates issued to their own identity.
 *
 * Consequences worth knowing: imported rows carry `issued_to = 'imported-cloudflare-cert'`,
 * so only an admin can revoke them, and a service identity keyed `service:<clientId>` owns
 * exactly the certificates issued to that key — the same rule as for humans, role for role.
 */
async function canManageCertificate(c: any, db: any, row: { issuedTo?: string } | undefined): Promise<boolean> {
  if (await isAdmin(c, db)) return true;
  const me = c.get('userEmail');
  return Boolean(me) && Boolean(row) && row?.issuedTo === me;
}

// True when the caller is a service (Access service token) identity, keyed `service:<clientId>`.
function isServiceIdentity(c: any): boolean {
  return isServiceKey(c.get('userEmail') ?? '');
}

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
function isValidHostname(h: unknown): h is string {
  return typeof h === 'string' && HOSTNAME_RE.test(h);
}

// mTLS Security Rule description marker used to identify our managed rule
const MTLS_RULE_DESCRIPTION = '[mTLS Manager] Enforce mTLS authentication';

// Finds our managed rule by exact description match (never by substring, so a foreign rule
// that merely mentions the marker is not adopted). Logs when several exact matches exist.
function findManagedRule(rules: any[] | undefined): any | undefined {
  const matches = (rules || []).filter((r: any) => r.description === MTLS_RULE_DESCRIPTION);
  if (matches.length > 1) {
    console.warn(
      `SecurityRule: ${matches.length} rules match the managed description (${matches.map((r: any) => r.id).join(', ')}). Using the first (${matches[0].id}).`
    );
  }
  return matches[0];
}

/**
 * Syncs the mTLS security rule in the Cloudflare WAF Custom Rules phase.
 * - Discovers the ruleset via phase entrypoint
 * - Finds existing rule by description marker or creates a new one
 * - Updates the rule expression to match all current hostnames
 * - Disables the rule when no hostnames remain
 */
async function syncMtlsSecurityRule(
  db: ReturnType<typeof drizzle>,
  env: Env
): Promise<{ success: boolean; error?: string; created?: boolean; ruleId?: string }> {
  const zoneId = env.CLOUDFLARE_ZONE_ID;
  const apiToken = env.CLOUDFLARE_API_TOKEN;

  if (!zoneId || !apiToken) {
    return { success: false, error: 'Cloudflare credentials not configured' };
  }

  try {
    // 1. Read all current hostnames from DB
    const allAssocs = await db.select().from(hostnameAssociations).all();
    const hostnames = allAssocs.map(a => a.hostname).filter(h => {
      if (isValidHostname(h)) return true;
      console.warn('SecurityRule: skipping invalid stored hostname:', JSON.stringify(h));
      return false;
    });

    // 2. Build the expression
    const hostnamesExpr = hostnames.map(h => `"${h}"`).join(' ');
    const expression = hostnames.length > 0
      ? `(not cf.tls_client_auth.cert_verified or cf.tls_client_auth.cert_revoked) and http.host in {${hostnamesExpr}}`
      : '(not cf.tls_client_auth.cert_verified or cf.tls_client_auth.cert_revoked) and http.host in {"_placeholder_.invalid"}';
    const shouldBeEnabled = hostnames.length > 0;

    // 3. Try to get cached IDs from app_metadata (or env vars as fallback)
    const cachedRulesetMeta = await db.select().from(appMetadata).where(eq(appMetadata.key, 'mtls_ruleset_id')).get();
    const cachedRuleMeta = await db.select().from(appMetadata).where(eq(appMetadata.key, 'mtls_rule_id')).get();
    let rulesetId = cachedRulesetMeta?.value || env.CLOUDFLARE_MTLS_RULESET_ID || '';
    let ruleId = cachedRuleMeta?.value || env.CLOUDFLARE_MTLS_RULE_ID || '';

    // 4. If we have cached IDs, try to PATCH directly
    if (rulesetId && ruleId) {
      const patchRes = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`,
        {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            description: MTLS_RULE_DESCRIPTION,
            expression,
            action: 'block',
            enabled: shouldBeEnabled
          })
        }
      );

      if (patchRes.ok) {
        console.log('SecurityRule: Successfully updated existing rule via cached IDs.');
        return { success: true, created: false, ruleId };
      }

      // If 404, the cached IDs are stale — clear them and fall through to discovery
      const status = patchRes.status;
      console.warn(`SecurityRule: PATCH with cached IDs failed (status ${status}). Falling back to discovery.`);
      rulesetId = '';
      ruleId = '';
    }

    // 5. Discover via phase entrypoint
    let rulesetCreated = false;
    const entrypointRes = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets/phases/http_request_firewall_custom/entrypoint`,
      {
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (entrypointRes.ok) {
      const entrypointData = await entrypointRes.json() as any;
      const ruleset = entrypointData.result;
      rulesetId = ruleset.id;

      // Search for our rule by description marker
      const existingRule = findManagedRule(ruleset.rules);

      if (existingRule) {
        ruleId = existingRule.id;
        console.log(`SecurityRule: Found existing rule ${ruleId} in ruleset ${rulesetId}. Updating...`);

        // PATCH the found rule
        const patchRes = await fetch(
          `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`,
          {
            method: 'PATCH',
            headers: {
              'Authorization': `Bearer ${apiToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              description: MTLS_RULE_DESCRIPTION,
              expression,
              action: 'block',
              enabled: shouldBeEnabled
            })
          }
        );

        if (!patchRes.ok) {
          const errText = await patchRes.text();
          console.error('SecurityRule: Failed to update found rule:', errText);
          return { success: false, error: `Failed to update security rule: ${errText}` };
        }
      } else {
        // 6. No existing rule found — create a new one
        console.log(`SecurityRule: No existing mTLS rule found in ruleset ${rulesetId}. Creating...`);

        const createRes = await fetch(
          `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets/${rulesetId}/rules`,
          {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${apiToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              description: MTLS_RULE_DESCRIPTION,
              expression,
              action: 'block',
              enabled: shouldBeEnabled,
              position: { index: 1 }
            })
          }
        );

        if (!createRes.ok) {
          const errText = await createRes.text();
          console.error('SecurityRule: Failed to create rule:', errText);
          return { success: false, error: `Failed to create security rule: ${errText}` };
        }

        const createData = await createRes.json() as any;
        // The response returns the full ruleset; find our newly created rule
        const newRule = findManagedRule(createData.result?.rules);
        ruleId = newRule?.id || '';
        console.log(`SecurityRule: Created new rule ${ruleId}.`);
      }
    } else if (entrypointRes.status === 404) {
      // No custom rules ruleset exists yet (the zone has never had a custom rule).
      // Create the phase entrypoint with our rule in a single PUT. This is safe only
      // because the ruleset does not exist: PUT replaces the whole rule list.
      console.log('SecurityRule: No custom rules phase entrypoint found. Creating ruleset with mTLS rule...');

      const putRes = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets/phases/http_request_firewall_custom/entrypoint`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            rules: [
              {
                action: 'block',
                description: MTLS_RULE_DESCRIPTION,
                expression,
                enabled: shouldBeEnabled
              }
            ]
          })
        }
      );

      if (!putRes.ok) {
        const errText = await putRes.text();
        console.error('SecurityRule: Failed to create ruleset:', errText);
        return { success: false, error: `Failed to create WAF ruleset: ${errText}` };
      }

      const putData = await putRes.json() as any;
      rulesetId = putData.result?.id || '';
      const newRule = findManagedRule(putData.result?.rules);
      ruleId = newRule?.id || '';
      rulesetCreated = true;
      console.log(`SecurityRule: Created ruleset ${rulesetId} with rule ${ruleId}.`);
    } else {
      const errText = await entrypointRes.text();
      console.error('SecurityRule: Failed to get phase entrypoint:', errText);
      return { success: false, error: `Failed to discover WAF ruleset: ${errText}` };
    }

    // 7. Cache the discovered/created IDs
    if (rulesetId) {
      await db.insert(appMetadata).values({ key: 'mtls_ruleset_id', value: rulesetId })
        .onConflictDoUpdate({ target: appMetadata.key, set: { value: rulesetId } }).run();
    }
    if (ruleId) {
      await db.insert(appMetadata).values({ key: 'mtls_rule_id', value: ruleId })
        .onConflictDoUpdate({ target: appMetadata.key, set: { value: ruleId } }).run();
    }

    return { success: true, created: rulesetCreated || !ruleId, ruleId };
  } catch (e: any) {
    console.error('SecurityRule: Unexpected error during sync:', e);
    return { success: false, error: `Unexpected error: ${e.message || e}` };
  }
}

app.get('/me', async (c) => {
  const email = c.get('userEmail');
  const db = drizzle(c.env.DB);
  const user = await db.select().from(users).where(eq(users.email, email)).get();
  return c.json({ user });
});

app.get('/certs', async (c) => {
  const db = drizzle(c.env.DB);
  const allCerts = await db.select().from(certificates).orderBy(desc(certificates.createdAt)).all();
  return c.json({ certs: allCerts });
});

app.post('/certs', async (c) => {
  const { commonName, validityDays, csrPem, issuedTo: bodyIssuedTo } = await c.req.json();
  const email = c.get('userEmail');

  if (!commonName || !csrPem) {
    return c.json({ error: 'Missing required fields' }, 400);
  }

  // Validate before anything is reserved. Omitted/empty keeps the 365-day default.
  let validity = 365;
  if (validityDays !== undefined && validityDays !== null && validityDays !== '') {
    const parsed =
      typeof validityDays === 'number' ? validityDays
      : typeof validityDays === 'string' && /^\d+$/.test(validityDays.trim()) ? Number(validityDays.trim())
      : NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
      return c.json({ error: 'validityDays must be an integer between 1 and 3650' }, 400);
    }
    validity = parsed;
  }

  const db = drizzle(c.env.DB);
  const user = await db.select().from(users).where(eq(users.email, email)).get();
  const role = user?.role || 'user';

  let issuedTo = email;
  if (role === 'admin' && bodyIssuedTo) {
    issuedTo = bodyIssuedTo;
  }

  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;

  const isProduction = c.env.ENVIRONMENT === 'production';
  const hasCredentials = zoneId && apiToken;

  if (isProduction && !hasCredentials) {
    return c.json({ error: 'Cloudflare credentials not configured' }, 500);
  }

  const mockCert = () => {
    const expires = new Date();
    expires.setDate(expires.getDate() + validity);
    return {
      id: `mock-${Math.random().toString(36).substr(2, 9)}`,
      common_name: commonName,
      validity_days: validity,
      certificate: `-----BEGIN CERTIFICATE-----\nMOCK_PEM_DATA_FOR_${commonName}\n-----END CERTIFICATE-----`,
      status: 'active',
      expires_on: expires.toISOString(),
      fingerprint_sha256: 'mock_fingerprint_sha256_placeholder',
      serial_number: Math.floor(100000000 + Math.random() * 900000000).toString()
    };
  };

  // Step 1: reserve the row BEFORE touching Cloudflare. It is the durable handle:
  // whatever happens next, the operator can still see this attempt in the app.
  const rowId = crypto.randomUUID();
  try {
    // Ensure the target user exists to satisfy foreign key constraints
    await db.insert(users).values({
      email: issuedTo,
      role: 'user',
      createdAt: new Date().toISOString()
    }).onConflictDoNothing().run();

    await db.insert(certificates).values({
      id: rowId,
      cfCertificateId: null,
      issuedTo,
      commonName,
      validityDays: validity,
      certificatePem: '', // NOT NULL column; filled in once Cloudflare answers
      status: 'pending',
      expiresOn: '',
      createdAt: new Date().toISOString(),
      createdBy: c.get('userEmail')
    }).run();
  } catch (reserveErr) {
    // Nothing exists at Cloudflare yet, so nothing can be orphaned.
    const errorId = newErrorId();
    console.error(`[${errorId}] Could not reserve certificate row for ${commonName}; Cloudflare was NOT called`, reserveErr);
    return c.json({
      error: 'Certificate could not be created: the database write failed before contacting Cloudflare. Nothing was created. Please retry.',
      status: 500,
      errorId,
      hint: hasNoSuchTable(reserveErr) ? NO_SUCH_TABLE_HINT : undefined
    }, 500);
  }

  // Step 2: call Cloudflare.
  let certData: any;
  let cfFailure: string | null = null;

  if (!hasCredentials) {
    console.log('Cloudflare API credentials not configured. Generating mock certificate...');
    certData = mockCert();
  } else {
    try {
      const cfResponse = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/client_certificates`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          csr: csrPem,
          validity_days: validity
        })
      });

      if (!cfResponse.ok) {
        const errorText = await cfResponse.text();
        console.error('Cloudflare API call failed:', errorText);
        cfFailure = `Cloudflare API error: ${errorText}`;
      } else {
        const cfData = await cfResponse.json() as any;
        certData = cfData.result;
      }
    } catch (e: any) {
      console.error('Fetch to Cloudflare API failed with error:', e);
      cfFailure = `Cloudflare API request failed: ${e.message || e}`;
    }
  }

  // Step 4: Cloudflare failed. Nothing was created there. The pending row is
  // deleted (not kept as "failed"): it carries no certificate and no Cloudflare
  // id, so keeping it would only be noise the operator cannot act on.
  if (cfFailure || !certData) {
    try {
      await db.delete(certificates).where(eq(certificates.id, rowId)).run();
    } catch (cleanupErr) {
      console.error(`Could not remove pending row ${rowId} after Cloudflare failure (it stays visible as 'pending')`, cleanupErr);
    }
    return c.json({ error: cfFailure || 'Cloudflare returned no certificate', status: 500 }, 500);
  }

  // Step 3: record the result on the reserved row.
  try {
    await db.update(certificates).set({
      cfCertificateId: certData.id,
      certificatePem: certData.certificate,
      expiresOn: certData.expires_on,
      fingerprintSha256: certData.fingerprint_sha256,
      serialNumber: certData.serial_number,
      status: 'active'
    }).where(eq(certificates.id, rowId)).run();
  } catch (dbErr) {
    // Step 5: the certificate exists at Cloudflare but the row could not be
    // finalised. Revoke it and make sure the operator keeps a handle on it.
    // Cloudflare never hard-deletes a client certificate: DELETE revokes, and
    // the revoked record stays at Cloudflare.
    const errorId = newErrorId();
    const cfId = String(certData.id);
    const isMockCert = cfId.startsWith('mock-');
    let revoked = isMockCert; // mock certs exist nowhere else
    if (!isMockCert && hasCredentials) {
      try {
        const delRes = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/client_certificates/${cfId}`, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${apiToken}` }
        });
        const body = await delRes.text().catch(() => '');
        // 1407 "Certificate is already deleted." means it is already revoked.
        revoked = delRes.ok || body.includes('1407');
        if (!revoked) {
          console.error(`[${errorId}] Revoking Cloudflare certificate ${cfId} FAILED: HTTP ${delRes.status}`, body);
        }
      } catch (revokeErr) {
        console.error(`[${errorId}] Revoking Cloudflare certificate ${cfId} FAILED:`, revokeErr);
      }
    }
    // Best effort: keep the Cloudflare id and the true status on the row.
    try {
      await db.update(certificates).set({
        cfCertificateId: cfId,
        status: revoked ? 'revoked' : 'pending'
      }).where(eq(certificates.id, rowId)).run();
    } catch (rowErr) {
      console.error(`[${errorId}] Could not update row ${rowId} after finalize failure`, rowErr);
    }
    console.error(`[${errorId}] Finalizing row ${rowId} failed after creating certificate ${cfId} (${certData.common_name}); revoked=${revoked}`, dbErr);
    return c.json({
      error: revoked
        ? `The certificate was created but could not be saved, so it was revoked at Cloudflare (Cloudflare id ${cfId}). Cloudflare keeps revoked certificates and they cannot be removed; find it in the Cloudflare dashboard by that id. Please retry with a new request.`
        : `The certificate was created at Cloudflare (Cloudflare id ${cfId}) but could not be saved, and revoking it FAILED. Revoke it manually in Cloudflare using that id.`,
      status: 500,
      errorId,
      hint: hasNoSuchTable(dbErr) ? NO_SUCH_TABLE_HINT : undefined,
      revoked,
      certificate: { id: rowId, cfCertificateId: cfId, commonName: certData.common_name }
    }, 500);
  }

  return c.json({
    success: true,
    certificate: {
      id: rowId,
      cfCertificateId: certData.id,
      commonName: certData.common_name,
      certificatePem: certData.certificate,
      isMock: !hasCredentials || String(certData.id).startsWith('mock-')
    }
  });
});

/** The id Cloudflare knows a row by, or null if it has none (pending reservation). */
function cfIdOf(row: { id: string; cfCertificateId: string | null; status: string } | undefined, fallback: string): string | null {
  if (!row) return fallback;
  if (row.cfCertificateId) return row.cfCertificateId;
  return row.status === 'pending' ? null : row.id;
}

app.delete('/certs/:id', async (c) => {
  const id = c.req.param('id');
  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;

  const db = drizzle(c.env.DB);
  const row = await db.select().from(certificates).where(eq(certificates.id, id)).get();

  if (!(await canManageCertificate(c, db, row))) {
    console.log(`audit: denied revoke of ${id} by ${c.get('userEmail')}`);
    return c.json({ error: 'Forbidden: you can only revoke your own certificates', status: 403 }, 403);
  }

  const cfId = cfIdOf(row, id);
  const isMock = !cfId || cfId.startsWith('mock-');

  if (!isMock && !(zoneId && apiToken) && c.env.ENVIRONMENT === 'production') {
    return c.json({ error: 'Cloudflare credentials not configured', status: 500 }, 500);
  }

  if (!isMock && zoneId && apiToken) {
    let upstreamError: string | null = null;
    try {
      const cfResponse = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/client_certificates/${cfId}`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${apiToken}`
        }
      });
      if (cfResponse.status === 404) {
        // Already gone at the edge: the desired state is reached, so treat it as a success
        // instead of blocking the operator on a certificate that no longer exists.
        console.log(`Cloudflare does not know certificate ${cfId} (404); treating revoke as done.`);
      } else if (!cfResponse.ok) {
        const errText = await cfResponse.text();
        console.warn('Cloudflare API revoke failed. Error:', errText);
        let message = errText;
        try {
          const parsed = JSON.parse(errText) as { errors?: Array<{ message?: string }> };
          message = parsed.errors?.map((e) => e.message).filter(Boolean).join('; ') || errText;
        } catch { /* not JSON, use raw text */ }
        upstreamError = message || `HTTP ${cfResponse.status}`;
      }
    } catch (e) {
      console.error('Failed to revoke certificate via Cloudflare API:', e);
      upstreamError = e instanceof Error ? e.message : 'Failed to communicate with Cloudflare API';
    }
    if (upstreamError !== null) {
      return c.json({ error: `Cloudflare could not revoke the certificate: ${upstreamError}`, status: 502 }, 502);
    }
  }

  await db.update(certificates).set({ status: 'revoked' }).where(eq(certificates.id, id)).run();

  return c.json({ success: true });
});

app.post('/certs/:id/restore', async (c) => {
  const id = c.req.param('id');
  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;

  const db = drizzle(c.env.DB);
  const row = await db.select().from(certificates).where(eq(certificates.id, id)).get();

  if (!(await canManageCertificate(c, db, row))) {
    console.log(`audit: denied restore of ${id} by ${c.get('userEmail')}`);
    return c.json({ error: 'Forbidden: you can only restore your own certificates', status: 403 }, 403);
  }

  if (row && row.status === 'pending' && !row.cfCertificateId) {
    return c.json({ error: 'This certificate is still pending and has no Cloudflare record to restore.' }, 409);
  }
  const cfId = cfIdOf(row, id);
  const isMock = !cfId || cfId.startsWith('mock-');

  if (!isMock) {
    if (!zoneId || !apiToken) {
      if (c.env.ENVIRONMENT === 'production') {
        return c.json({ error: 'Server misconfiguration: Cloudflare credentials are missing, cannot restore certificate.' }, 500);
      }
    } else {
      try {
        const cfResponse = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/client_certificates/${cfId}`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            reactivate: true
          })
        });
        if (!cfResponse.ok) {
          const errText = await cfResponse.text();
          console.warn('Cloudflare API restore failed:', cfResponse.status, errText);
          return c.json({ error: 'Cloudflare refused to restore the certificate.' }, 502);
        }
      } catch (e) {
        console.error('Failed to restore certificate via Cloudflare API:', e);
        return c.json({ error: 'Could not reach Cloudflare to restore the certificate.' }, 502);
      }
    }
  }

  await db.update(certificates).set({ status: 'active' }).where(eq(certificates.id, id)).run();

  return c.json({ success: true });
});

app.put('/certs/:id', async (c) => {
  const id = c.req.param('id');
  const db = drizzle(c.env.DB);

  // Verify admin authorization
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const { commonName, issuedTo } = await c.req.json();
  if (!commonName || !issuedTo) {
    return c.json({ error: 'Missing parameters' }, 400);
  }

  // Ensure the target user exists in users table to prevent FK constraint violation
  await db.insert(users).values({
    email: issuedTo,
    role: 'user',
    createdAt: new Date().toISOString()
  }).onConflictDoNothing().run();

  // Update certificate metadata
  await db.update(certificates).set({
    commonName,
    issuedTo
  }).where(eq(certificates.id, id)).run();

  return c.json({ success: true });
});

app.get('/users', async (c) => {
  const db = drizzle(c.env.DB);

  // Verify admin authorization
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const allUsers = await db.select().from(users).all();
  return c.json({ users: allUsers });
});

app.put('/users/:targetEmail/role', async (c) => {
  const targetEmail = decodeURIComponent(c.req.param('targetEmail'));
  const loggedInEmail = c.get('userEmail');
  const db = drizzle(c.env.DB);

  // Service identities can never change roles, for any target (including themselves)
  if (isServiceIdentity(c)) {
    return c.json({ error: 'Forbidden: service identities cannot change roles' }, 403);
  }

  // Verify admin authorization
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const { role } = await c.req.json() as { role: 'admin' | 'user' };
  if (role !== 'admin' && role !== 'user') {
    return c.json({ error: 'Invalid role' }, 400);
  }

  // Security prevention: Cannot revoke own admin role
  if (targetEmail === loggedInEmail && role !== 'admin') {
    return c.json({ error: 'You cannot revoke your own administrator permissions.' }, 400);
  }

  await db.update(users).set({ role }).where(eq(users.email, targetEmail)).run();
  return c.json({ success: true });
});

app.get('/hostname-associations', async (c) => {
  const db = drizzle(c.env.DB);

  // Verify admin authorization
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;
  const hasCredentials = zoneId && apiToken;

  let associations: { hostname: string; mtls_certificate_id?: string | null; createdAt: string }[] = [];

  if (hasCredentials) {
    try {
      const cfResponse = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/certificate_authorities/hostname_associations`, {
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        }
      });
      if (cfResponse.ok) {
        const data = await cfResponse.json() as any;
        console.log('Hostname associations data from Cloudflare:', JSON.stringify(data));
        const nowStr = new Date().toISOString();

        // Sync to D1
        const hostnames: string[] = (data.result && Array.isArray(data.result.hostnames)) ? data.result.hostnames : [];
        const certId: string | null = (data.result && typeof data.result.mtls_certificate_id === 'string') ? data.result.mtls_certificate_id : null;

        const cfHostnamesSet = new Set(hostnames);

        // Add new associations or update existing ones (keeping original createdAt timestamp)
        for (const hn of hostnames) {
          const existing = await db.select().from(hostnameAssociations).where(eq(hostnameAssociations.hostname, hn)).get();
          if (!existing) {
            await db.insert(hostnameAssociations).values({
              hostname: hn,
              mtlsCertificateId: certId,
              createdAt: nowStr
            }).run();
          } else if (existing.mtlsCertificateId !== certId) {
            await db.update(hostnameAssociations)
              .set({ mtlsCertificateId: certId })
              .where(eq(hostnameAssociations.hostname, hn))
              .run();
          }
        }

        // Delete local associations that no longer exist on Cloudflare
        const localAssocs = await db.select().from(hostnameAssociations).all();
        for (const local of localAssocs) {
          if (!cfHostnamesSet.has(local.hostname)) {
            await db.delete(hostnameAssociations).where(eq(hostnameAssociations.hostname, local.hostname)).run();
          }
        }
      }
    } catch (e) {
      console.error('Failed to fetch hostname associations from Cloudflare:', e);
    }
  }

  // Read from SQLite
  const localAssocs = await db.select().from(hostnameAssociations).all();
  associations = localAssocs.map(a => ({
    hostname: a.hostname,
    mtls_certificate_id: a.mtlsCertificateId,
    createdAt: a.createdAt
  }));

  // If list is empty and we are in mock mode, seed some data
  const isProduction = c.env.ENVIRONMENT === 'production';
  if (associations.length === 0 && !hasCredentials && !isProduction) {
    const defaultAssocs = [
      { hostname: 'vpn.internal.dudka.pro', mtlsCertificateId: 'mock-ca-id-1', createdAt: new Date().toISOString() },
      { hostname: 'api.secure.dudka.pro', mtlsCertificateId: 'mock-ca-id-1', createdAt: new Date().toISOString() }
    ];
    for (const a of defaultAssocs) {
      await db.insert(hostnameAssociations).values({
        hostname: a.hostname,
        mtlsCertificateId: a.mtlsCertificateId,
        createdAt: a.createdAt
      }).onConflictDoNothing().run();
    }
    associations = defaultAssocs.map(a => ({
      hostname: a.hostname,
      mtls_certificate_id: a.mtlsCertificateId,
      createdAt: a.createdAt
    }));
  }

  return c.json({ associations });
});

app.post('/hostname-associations', async (c) => {
  const db = drizzle(c.env.DB);

  // Verify admin authorization
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const body0 = await c.req.json() as { hostname?: unknown; mtls_certificate_id?: string };
  const mtls_certificate_id = body0.mtls_certificate_id;
  if (typeof body0.hostname !== 'string' || !body0.hostname.trim()) {
    return c.json({ error: 'Hostname is required' }, 400);
  }
  const hostname = body0.hostname.trim().toLowerCase();
  if (!isValidHostname(hostname)) {
    return c.json({ error: 'Invalid hostname: use a plain DNS name such as app.example.com (no scheme, path, port or whitespace)' }, 400);
  }

  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;
  const isProduction = c.env.ENVIRONMENT === 'production';
  const hasCredentials = zoneId && apiToken;

  if (isProduction && !hasCredentials) {
    return c.json({ error: 'Cloudflare credentials not configured' }, 500);
  }

  if (hasCredentials) {
    try {
      // 1. Fetch current associations
      const cfGet = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/certificate_authorities/hostname_associations`, {
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        }
      });
      if (!cfGet.ok) {
        console.error('Cloudflare hostname association read failed:', cfGet.status);
        return c.json({ error: `Could not read current hostname associations from Cloudflare (HTTP ${cfGet.status}); no changes were made` }, 502);
      }
      const data = await cfGet.json().catch(() => null) as any;
      if (!data || !data.result || !Array.isArray(data.result.hostnames) || !data.result.hostnames.every((h: unknown) => typeof h === 'string')) {
        console.error('Cloudflare hostname association read returned an unexpected body');
        return c.json({ error: 'Cloudflare returned an unexpected response when reading hostname associations; no changes were made' }, 502);
      }
      const currentHostnames: string[] = [...data.result.hostnames];
      let activeCertId = mtls_certificate_id;

      if (!activeCertId && data.result.mtls_certificate_id) {
        activeCertId = data.result.mtls_certificate_id;
      }

      if (!currentHostnames.includes(hostname)) {
        currentHostnames.push(hostname);
      }

      // 2. Put back to Cloudflare
      const body: any = {
        hostnames: currentHostnames
      };
      if (activeCertId) {
        body.mtls_certificate_id = activeCertId;
      }

      const cfPut = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/certificate_authorities/hostname_associations`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (!cfPut.ok) {
        const errText = await cfPut.text();
        return c.json({ error: `Cloudflare API error: ${errText}` }, 400);
      }
    } catch (e) {
      console.error(e);
      return c.json({ error: 'Failed to communicate with Cloudflare API' }, 500);
    }
  }

  // Save to SQLite
  await db.insert(hostnameAssociations).values({
    hostname: hostname,
    mtlsCertificateId: mtls_certificate_id || null,
    createdAt: new Date().toISOString()
  }).onConflictDoUpdate({
    target: hostnameAssociations.hostname,
    set: { mtlsCertificateId: mtls_certificate_id || null }
  }).run();

  // Sync the mTLS security rule (non-blocking: hostname is saved regardless)
  let ruleSync: { success: boolean; error?: string; created?: boolean } = { success: false, error: 'Skipped' };
  if (hasCredentials) {
    ruleSync = await syncMtlsSecurityRule(db, c.env);
    if (!ruleSync.success) {
      console.warn('SecurityRule: Sync failed after adding hostname:', ruleSync.error);
    }
  }

  return c.json({ success: true, ruleSync });
});

app.delete('/hostname-associations/:hostname', async (c) => {
  const db = drizzle(c.env.DB);

  // Verify admin authorization
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const hostname = decodeURIComponent(c.req.param('hostname'));
  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;
  const isProduction = c.env.ENVIRONMENT === 'production';
  const hasCredentials = zoneId && apiToken;

  if (isProduction && !hasCredentials) {
    return c.json({ error: 'Cloudflare credentials not configured' }, 500);
  }

  if (hasCredentials) {
    try {
      // 1. Fetch current associations
      const cfGet = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/certificate_authorities/hostname_associations`, {
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        }
      });
      if (!cfGet.ok) {
        console.error('Cloudflare hostname association read failed:', cfGet.status);
        return c.json({ error: `Could not read current hostname associations from Cloudflare (HTTP ${cfGet.status}); no changes were made` }, 502);
      }
      const data = await cfGet.json().catch(() => null) as any;
      if (!data || !data.result || !Array.isArray(data.result.hostnames) || !data.result.hostnames.every((h: unknown) => typeof h === 'string')) {
        console.error('Cloudflare hostname association read returned an unexpected body');
        return c.json({ error: 'Cloudflare returned an unexpected response when reading hostname associations; no changes were made' }, 502);
      }
      const currentHostnames: string[] = [...data.result.hostnames];
      let activeCertId: string | undefined;

      if (data.result.mtls_certificate_id) {
        activeCertId = data.result.mtls_certificate_id;
      }

      const updatedHostnames = currentHostnames.filter(h => h !== hostname);

      // 2. Put back to Cloudflare
      const body: any = {
        hostnames: updatedHostnames
      };
      if (activeCertId) {
        body.mtls_certificate_id = activeCertId;
      }

      const cfPut = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/certificate_authorities/hostname_associations`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (!cfPut.ok) {
        const errText = await cfPut.text();
        return c.json({ error: `Cloudflare API error: ${errText}` }, 400);
      }
    } catch (e) {
      console.error(e);
      return c.json({ error: 'Failed to communicate with Cloudflare API' }, 500);
    }
  }

  // Delete from SQLite
  await db.delete(hostnameAssociations).where(eq(hostnameAssociations.hostname, hostname)).run();

  // Sync the mTLS security rule (non-blocking: hostname is deleted regardless)
  let ruleSync: { success: boolean; error?: string; created?: boolean } = { success: false, error: 'Skipped' };
  if (hasCredentials) {
    ruleSync = await syncMtlsSecurityRule(db, c.env);
    if (!ruleSync.success) {
      console.warn('SecurityRule: Sync failed after deleting hostname:', ruleSync.error);
    }
  }

  return c.json({ success: true, ruleSync });
});

app.get('/settings/email', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const metadataList = await db.select().from(appMetadata).all();
  const config: Record<string, string> = {};
  for (const meta of metadataList) {
    config[meta.key] = meta.value || '';
  }

  return c.json({
    email_enabled: config.email_enabled === 'true',
    email_provider: config.email_provider || 'resend',
    email_sender: config.email_sender || 'onboarding@resend.dev',
    email_warning_days: config.email_warning_days || '30,14,7',
    has_api_key: !!config.email_api_key,
  });
});

app.put('/settings/email', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const {
    email_enabled,
    email_provider,
    email_sender,
    email_api_key,
    email_warning_days,
  } = await c.req.json() as {
    email_enabled: boolean;
    email_provider: string;
    email_sender: string;
    email_api_key?: string;
    email_warning_days: string;
  };

  const valuesToSet = [
    { key: 'email_enabled', value: email_enabled ? 'true' : 'false' },
    { key: 'email_provider', value: email_provider || 'resend' },
    { key: 'email_sender', value: email_sender || 'onboarding@resend.dev' },
    { key: 'email_warning_days', value: email_warning_days || '30,14,7' },
  ];

  if (email_api_key) {
    const secret = c.env.ENCRYPTION_SECRET;
    if (!secret) {
      return c.json({ error: 'Internal Configuration Error: Encryption secret is missing' }, 500);
    }
    const encryptedKey = await encryptText(email_api_key, secret);
    valuesToSet.push({ key: 'email_api_key', value: encryptedKey });
  }

  for (const item of valuesToSet) {
    await db.insert(appMetadata).values({
      key: item.key,
      value: item.value
    }).onConflictDoUpdate({
      target: appMetadata.key,
      set: { value: item.value }
    }).run();
  }

  return c.json({ success: true });
});

app.post('/settings/email/test', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const { recipient, email_provider, email_sender, email_api_key } = await c.req.json() as {
    recipient: string;
    email_provider?: string;
    email_sender?: string;
    email_api_key?: string;
  };

  if (!recipient) {
    return c.json({ error: 'Recipient email is required' }, 400);
  }

  const testConfig: any = {};
  if (email_provider) testConfig.provider = email_provider;
  if (email_sender) testConfig.sender = email_sender;
  if (email_api_key) testConfig.apiKey = email_api_key;

  const testRes = await sendTestNotification(db, c.env, recipient, testConfig);
  if (testRes.success) {
    return c.json({ success: true, messageId: testRes.messageId });
  } else {
    return c.json({ error: testRes.error || 'Failed to send test email' }, 500);
  }
});

app.post('/settings/email/trigger', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const res = await checkAndSendExpiryNotifications(db, c.env);
  return c.json(res);
});

app.get('/settings/security-rule', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const rulesetMeta = await db.select().from(appMetadata).where(eq(appMetadata.key, 'mtls_ruleset_id')).get();
  const ruleMeta = await db.select().from(appMetadata).where(eq(appMetadata.key, 'mtls_rule_id')).get();
  const rulesetId = rulesetMeta?.value || c.env.CLOUDFLARE_MTLS_RULESET_ID || '';
  const ruleId = ruleMeta?.value || c.env.CLOUDFLARE_MTLS_RULE_ID || '';

  let ruleDetails: { expression?: string; enabled?: boolean; description?: string } | null = null;

  const zoneId = c.env.CLOUDFLARE_ZONE_ID;
  const apiToken = c.env.CLOUDFLARE_API_TOKEN;

  if (zoneId && apiToken && rulesetId && ruleId) {
    try {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets/${rulesetId}`,
        {
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      if (res.ok) {
        const data = await res.json() as any;
        const rule = (data.result?.rules || []).find((r: any) => r.id === ruleId);
        if (rule) {
          ruleDetails = {
            expression: rule.expression,
            enabled: rule.enabled,
            description: rule.description
          };
        }
      }
    } catch (e) {
      console.error('Failed to fetch security rule details:', e);
    }
  }

  return c.json({
    rulesetId,
    ruleId,
    configured: !!(rulesetId && ruleId),
    ruleDetails
  });
});

app.post('/settings/security-rule/sync', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const result = await syncMtlsSecurityRule(db, c.env);
  return c.json(result);
});

app.get('/settings/service-accounts', async (c) => {
  const db = drizzle(c.env.DB);
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const row = await db.select().from(appMetadata).where(eq(appMetadata.key, SERVICE_FLAG_KEY)).get();
  // Only booleans are returned, never the ACCESS_* values themselves.
  const configured = validateTeamDomain(c.env.ACCESS_TEAM_DOMAIN) !== null
    && typeof c.env.ACCESS_AUD === 'string' && c.env.ACCESS_AUD.trim() !== '';
  return c.json({ enabled: isFlagEnabled(row?.value), configured });
});

app.put('/settings/service-accounts', async (c) => {
  const db = drizzle(c.env.DB);
  if (isServiceIdentity(c)) {
    return c.json({ error: 'Forbidden: service identities cannot change settings' }, 403);
  }
  if (!(await isAdmin(c, db))) {
    return c.json({ error: 'Unauthorized' }, 403);
  }

  const body = await c.req.json() as { enabled?: unknown };
  if (typeof body?.enabled !== 'boolean') {
    return c.json({ error: 'Invalid body: "enabled" must be a boolean' }, 400);
  }

  const value = body.enabled ? 'true' : 'false';
  await db.insert(appMetadata).values({
    key: SERVICE_FLAG_KEY,
    value
  }).onConflictDoUpdate({
    target: appMetadata.key,
    set: { value }
  }).run();

  console.log(`audit: service accounts ${body.enabled ? 'enabled' : 'disabled'} by ${c.get('userEmail')}`);
  return c.json({ success: true, enabled: body.enabled });
});

export const onRequest = handle(app);
