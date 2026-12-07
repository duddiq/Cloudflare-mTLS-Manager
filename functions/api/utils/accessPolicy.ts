// Pure policy helpers for Cloudflare Access service identities.
// No imports and no I/O on purpose: runs in plain Node without node_modules.

/** `app_metadata` key holding the runtime kill switch. Only the exact string 'true' enables. */
export const SERVICE_FLAG_KEY = 'service_accounts_enabled';

/** Prefix of `users.email` keys that belong to service identities. No '@', so it cannot equal a human email. */
export const SERVICE_KEY_PREFIX = 'service:';

/**
 * Name of the JWT claim that carries the service token's Client ID.
 *
 * Observed on a live preview deployment (ACCESS_DEBUG_CLAIMS=1): the Access service-token
 * assertion carries aud, common_name, exp, h_INTERNAL_DO_NOT_USE, iat, iss, policy_id, sub,
 * type, and `common_name` holds the `<32 hex>.access` Client ID. Token lifetime was 86400 s.
 * `null` keeps the service path disabled (fails closed); it is non-null from that observation on.
 */
export const CLIENT_ID_CLAIM: string | null = 'common_name';

export function serviceUserKey(clientId: string): string {
  return SERVICE_KEY_PREFIX + clientId;
}

export function isServiceKey(key: string): boolean {
  return key.startsWith(SERVICE_KEY_PREFIX);
}

const TEAM_DOMAIN_RE = /^[a-z0-9-]+\.cloudflareaccess\.com$/;

/** Returns the domain unchanged if it is a bare `<team>.cloudflareaccess.com`, otherwise null. */
export function validateTeamDomain(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  return TEAM_DOMAIN_RE.test(raw) ? raw : null;
}

/** Client ID from the named claim, or null if missing, not a string, or empty. */
export function identityFromClaims(claims: Record<string, unknown>, claimName: string): string | null {
  if (!claims || typeof claimName !== 'string' || claimName === '') return null;
  if (!Object.prototype.hasOwnProperty.call(claims, claimName)) return null;
  const v = claims[claimName];
  return typeof v === 'string' && v !== '' ? v : null;
}

export function isFlagEnabled(value: string | null | undefined): boolean {
  return value === 'true';
}
