// Cloudflare Access JWT verification and JWKS cache (design §4.2, §4.3).
// The JWKS URL is built only from the validated team domain, never from token fields.
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import type { JWK } from 'jose';
import { CLIENT_ID_CLAIM, identityFromClaims, validateTeamDomain } from './accessPolicy';

export type JsonWebKeySet = { keys: JWK[] };

export type VerifyResult =
  | { clientId: string; claims: Record<string, unknown> }
  | { clientId: null; claims: Record<string, unknown> }
  | { error: 'invalid' | 'unavailable'; reason: string };

const TTL_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;
const MAX_STALE_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
const MAX_BODY_CHARS = 64 * 1024;
const CLOCK_TOLERANCE_S = 60;

interface CacheState {
  domain: string;
  jwks: JsonWebKeySet | null;
  fetchedAt: number; // last successful fetch
  lastAttempt: number; // last fetch attempt (success or failure)
  inflight: Promise<JsonWebKeySet> | null;
}

let cache: CacheState | null = null;

/** Test helper: drop the module-level cache. */
export function resetJwksCache(): void {
  cache = null;
}

function validateJwks(data: unknown): JsonWebKeySet {
  const keys = (data as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('jwks: keys is not a non-empty array');
  for (const k of keys) {
    if (!k || typeof k !== 'object' || k.kty !== 'RSA' || typeof k.n !== 'string' || typeof k.e !== 'string') {
      throw new Error('jwks: entry is not an RSA JWK');
    }
  }
  return { keys: keys as JWK[] };
}

async function fetchJwks(domain: string): Promise<JsonWebKeySet> {
  const url = 'https://' + domain + '/cdn-cgi/access/certs';
  const res = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error('jwks: HTTP ' + res.status);
  const text = await res.text();
  if (text.length > MAX_BODY_CHARS) throw new Error('jwks: response too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('jwks: invalid JSON');
  }
  return validateJwks(parsed);
}

function refresh(state: CacheState): Promise<JsonWebKeySet> {
  if (state.inflight) return state.inflight;
  state.lastAttempt = Date.now();
  const p = fetchJwks(state.domain)
    .then((jwks) => {
      state.jwks = jwks;
      state.fetchedAt = Date.now();
      return jwks;
    })
    .finally(() => {
      state.inflight = null;
    });
  state.inflight = p;
  return p;
}

function hasKid(jwks: JsonWebKeySet, kid: string | undefined): boolean {
  return kid === undefined || jwks.keys.some((k) => k.kid === kid);
}

/**
 * Returns the cached key set for the team domain, refreshing per the §4.3 policy.
 * `kid` (optional) is the token's key id; an unknown kid triggers at most one refetch per cooldown.
 * Rejects when no usable key set can be obtained.
 */
export async function getJwks(teamDomain: string, kid?: string): Promise<JsonWebKeySet> {
  const domain = validateTeamDomain(teamDomain);
  if (!domain) throw new Error('jwks: invalid team domain');
  if (!cache || cache.domain !== domain) {
    cache = { domain, jwks: null, fetchedAt: 0, lastAttempt: 0, inflight: null };
  }
  const state = cache;
  const now = Date.now();

  if (!state.jwks) return refresh(state);

  const age = now - state.fetchedAt;
  const known = hasKid(state.jwks, kid);

  if (age < TTL_MS) {
    if (known) return state.jwks;
    // Unknown kid: one refetch, rate limited by the cooldown.
    if (now - state.lastAttempt < COOLDOWN_MS && !state.inflight) return state.jwks;
    return refresh(state);
  }

  // Past TTL: refresh; fall back to stale keys for a known kid, up to MAX_STALE_MS.
  const staleOk = age < MAX_STALE_MS && known;
  // A refresh just failed: do not hammer the endpoint (3 s per request) while serving stale keys.
  if (staleOk && now - state.lastAttempt < COOLDOWN_MS && !state.inflight) return state.jwks;
  try {
    return await refresh(state);
  } catch (err) {
    if (staleOk && state.jwks) return state.jwks;
    throw err;
  }
}

function reasonOf(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown };
  return typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'error';
}

export async function verifyAccessJwt(
  token: string,
  opts: { teamDomain: string; audience: string; clientIdClaim?: string | null; allowMissingClientId?: boolean },
): Promise<VerifyResult> {
  const domain = validateTeamDomain(opts.teamDomain);
  if (!domain || !opts.audience) return { error: 'invalid', reason: 'verifier not configured' };

  let kid: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== 'RS256') return { error: 'invalid', reason: 'alg is not RS256' };
    kid = typeof header.kid === 'string' ? header.kid : undefined;
  } catch (err) {
    return { error: 'invalid', reason: 'malformed token: ' + reasonOf(err) };
  }

  let jwks: JsonWebKeySet;
  try {
    jwks = await getJwks(domain, kid);
  } catch (err) {
    return { error: 'unavailable', reason: 'key retrieval failed: ' + (err instanceof Error ? err.message : 'error') };
  }

  let claims: Record<string, unknown>;
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      algorithms: ['RS256'],
      audience: opts.audience,
      issuer: 'https://' + domain,
      clockTolerance: CLOCK_TOLERANCE_S,
    });
    claims = payload as Record<string, unknown>;
  } catch (err) {
    return { error: 'invalid', reason: reasonOf(err) };
  }

  const claimName = opts.clientIdClaim === undefined ? CLIENT_ID_CLAIM : opts.clientIdClaim;
  const clientId = claimName ? identityFromClaims(claims, claimName) : null;
  if (!clientId) {
    // Used by the one-off claim-name observation step: verification succeeded, only the
    // claim name is still unknown, so hand the claims back instead of discarding them.
    if (opts.allowMissingClientId) return { clientId: null, claims };
    return { error: 'invalid', reason: 'client id claim missing or not configured' };
  }
  return { clientId, claims };
}
