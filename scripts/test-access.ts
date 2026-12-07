// Tests for functions/api/utils/access*.ts. Run with `npm run test:access` (node:test, no extra deps).
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  SERVICE_FLAG_KEY,
  SERVICE_KEY_PREFIX,
  CLIENT_ID_CLAIM,
  serviceUserKey,
  isServiceKey,
  validateTeamDomain,
  identityFromClaims,
  isFlagEnabled,
} from '../functions/api/utils/accessPolicy';
import { verifyAccessJwt, getJwks, resetJwksCache } from '../functions/api/utils/access';

const TEAM = 'myteam.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const CLAIM = 'common_name';
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

type Pair = { kid: string; publicJwk: JsonWebKey & Record<string, unknown>; privateKey: CryptoKey };

async function makeKey(kid: string): Promise<Pair> {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey & Record<string, unknown>;
  return { kid, publicJwk: { ...jwk, kid, alg: 'RS256', use: 'sig' }, privateKey: kp.privateKey };
}

const now = () => Math.floor(Date.now() / 1000);

function basePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { aud: [AUD], iss: 'https://' + TEAM, iat: now(), exp: now() + 300, [CLAIM]: 'client-abc.access', ...over };
}

async function sign(pair: Pair, payload: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const h = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: pair.kid, ...header }));
  const p = b64u(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, Buffer.from(h + '.' + p));
  return h + '.' + p + '.' + b64u(Buffer.from(sig));
}

const realFetch = globalThis.fetch;
const realNow = Date.now;
let fetchCalls: string[] = [];

function stubFetch(handler: (n: number) => Response | Promise<Response>) {
  fetchCalls = [];
  globalThis.fetch = (async (input: unknown) => {
    fetchCalls.push(String(input));
    return handler(fetchCalls.length);
  }) as typeof fetch;
}
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let clock = 0; // ms offset added to the real time
function useClock() {
  const base = realNow();
  clock = 0;
  Date.now = () => base + clock;
}

beforeEach(() => resetJwksCache());
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

describe('accessPolicy', () => {
  test('constants', () => {
    assert.equal(SERVICE_FLAG_KEY, 'service_accounts_enabled');
    assert.equal(SERVICE_KEY_PREFIX, 'service:');
    assert.equal(CLIENT_ID_CLAIM, 'common_name');
  });

  test('serviceUserKey / isServiceKey', () => {
    assert.equal(serviceUserKey('abc'), 'service:abc');
    assert.ok(!serviceUserKey('abc').includes('@'));
    assert.equal(isServiceKey('service:x'), true);
    assert.equal(isServiceKey(serviceUserKey('abc')), true);
    assert.equal(isServiceKey('a@b'), false);
    assert.equal(isServiceKey('Service:x'), false);
    assert.equal(isServiceKey(' service:x'), false);
    assert.equal(isServiceKey(''), false);
  });

  test('validateTeamDomain accepts', () => {
    assert.equal(validateTeamDomain('x.cloudflareaccess.com'), 'x.cloudflareaccess.com');
    assert.equal(validateTeamDomain('my-team1.cloudflareaccess.com'), 'my-team1.cloudflareaccess.com');
  });

  test('validateTeamDomain rejects', () => {
    const bad = [
      undefined,
      '',
      'evil.com',
      'x.cloudflareaccess.com.evil.com',
      'https://x.cloudflareaccess.com',
      'x.cloudflareaccess.com/path',
      'x.cloudflareaccess.com:443',
      'user@x.cloudflareaccess.com',
      'user:pw@x.cloudflareaccess.com',
      'x.cloudflareaccess.com.',
      '.cloudflareaccess.com',
      'cloudflareaccess.com',
      'X.cloudflareaccess.com',
      'a.b.cloudflareaccess.com',
      'x.cloudflareaccess.com\n',
      ' x.cloudflareaccess.com',
    ];
    for (const b of bad) assert.equal(validateTeamDomain(b), null, JSON.stringify(b));
  });

  test('identityFromClaims', () => {
    assert.equal(identityFromClaims({ cid: 'abc' }, 'cid'), 'abc');
    assert.equal(identityFromClaims({}, 'cid'), null);
    assert.equal(identityFromClaims({ cid: '' }, 'cid'), null);
    assert.equal(identityFromClaims({ cid: 5 }, 'cid'), null);
    assert.equal(identityFromClaims({ cid: ['a'] }, 'cid'), null);
    assert.equal(identityFromClaims({ cid: null }, 'cid'), null);
    assert.equal(identityFromClaims({ other: 'abc' }, 'cid'), null);
    assert.equal(identityFromClaims({ cid: 'abc' }, ''), null);
    assert.equal(identityFromClaims({}, 'toString'), null); // no prototype lookups
    assert.equal(identityFromClaims({}, '__proto__'), null);
  });

  test('isFlagEnabled: only the exact string true', () => {
    assert.equal(isFlagEnabled('true'), true);
    for (const v of [undefined, null, '', 'false', 'TRUE', 'True', '1', ' true', 'true ', 'yes']) {
      assert.equal(isFlagEnabled(v), false, JSON.stringify(v));
    }
  });
});

describe('verifyAccessJwt', () => {
  let key: Pair;
  let other: Pair;
  const opts = { teamDomain: TEAM, audience: AUD, clientIdClaim: CLAIM };

  beforeEach(async () => {
    key ??= await makeKey('kid-1');
    other ??= await makeKey('kid-2');
    stubFetch(() => jsonRes({ keys: [key.publicJwk] }));
  });

  const expectInvalid = (r: Awaited<ReturnType<typeof verifyAccessJwt>>) => {
    assert.ok('error' in r, 'expected an error, got ' + JSON.stringify(r));
    assert.equal(r.error, 'invalid');
  };

  test('valid token (aud array)', async () => {
    const r = await verifyAccessJwt(await sign(key, basePayload()), opts);
    assert.ok(!('error' in r));
    assert.equal(r.clientId, 'client-abc.access');
    assert.equal(r.claims.iss, 'https://' + TEAM);
    assert.equal(fetchCalls[0], 'https://' + TEAM + '/cdn-cgi/access/certs');
  });

  test('valid token (aud string)', async () => {
    const r = await verifyAccessJwt(await sign(key, basePayload({ aud: AUD })), opts);
    assert.ok(!('error' in r));
  });

  test('aud array containing the audience among others', async () => {
    const r = await verifyAccessJwt(await sign(key, basePayload({ aud: ['other', AUD] })), opts);
    assert.ok(!('error' in r));
  });

  test('allowMissingClientId returns the claims instead of failing', async () => {
    // Used by the one-off claim-name observation step (S0) while CLIENT_ID_CLAIM is unset.
    const token = await sign(key, basePayload());
    const strict = await verifyAccessJwt(token, { teamDomain: TEAM, audience: AUD, clientIdClaim: null });
    expectInvalid(strict);

    const probe = await verifyAccessJwt(token, {
      teamDomain: TEAM,
      audience: AUD,
      clientIdClaim: null,
      allowMissingClientId: true,
    });
    assert.ok(!('error' in probe));
    assert.equal(probe.clientId, null);
    assert.ok('claims' in probe);
    assert.equal(probe.claims[CLAIM], 'client-abc.access');
  });

  test('wrong aud (string and array)', async () => {
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ aud: 'nope' })), opts));
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ aud: ['nope', 'nope2'] })), opts));
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ aud: [] })), opts));
    const noAud = basePayload();
    delete noAud.aud;
    expectInvalid(await verifyAccessJwt(await sign(key, noAud), opts));
  });

  test('wrong or missing iss', async () => {
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ iss: 'https://evil.cloudflareaccess.com' })), opts));
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ iss: TEAM })), opts));
    const noIss = basePayload();
    delete noIss.iss;
    expectInvalid(await verifyAccessJwt(await sign(key, noIss), opts));
  });

  test('expired beyond skew is invalid, within skew is accepted', async () => {
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ exp: now() - 120 })), opts));
    const r = await verifyAccessJwt(await sign(key, basePayload({ exp: now() - 30 })), opts);
    assert.ok(!('error' in r));
  });

  test('nbf in the future beyond skew is invalid, within skew is accepted', async () => {
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ nbf: now() + 120 })), opts));
    const r = await verifyAccessJwt(await sign(key, basePayload({ nbf: now() + 30 })), opts);
    assert.ok(!('error' in r));
  });

  test('alg none', async () => {
    const h = b64u(JSON.stringify({ alg: 'none', typ: 'JWT', kid: key.kid }));
    const p = b64u(JSON.stringify(basePayload()));
    expectInvalid(await verifyAccessJwt(h + '.' + p + '.', opts));
    expectInvalid(await verifyAccessJwt(h + '.' + p + '.' + b64u('x'), opts));
  });

  test('HS256 signed with the public key material', async () => {
    const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: key.kid }));
    const p = b64u(JSON.stringify(basePayload()));
    for (const secret of [JSON.stringify(key.publicJwk), String(key.publicJwk.n)]) {
      const sig = createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
      expectInvalid(await verifyAccessJwt(h + '.' + p + '.' + sig, opts));
    }
  });

  test('tampered payload', async () => {
    const [h, , s] = (await sign(key, basePayload())).split('.');
    const p = b64u(JSON.stringify(basePayload({ [CLAIM]: 'someone-else' })));
    expectInvalid(await verifyAccessJwt([h, p, s].join('.'), opts));
  });

  test('signed by a different key but claiming a known kid', async () => {
    expectInvalid(await verifyAccessJwt(await sign({ ...other, kid: key.kid }, basePayload()), opts));
  });

  test('unknown kid is invalid; refetched once only after the cooldown', async () => {
    const t = await sign({ ...other, kid: 'ghost' }, basePayload());
    expectInvalid(await verifyAccessJwt(t, opts));
    assert.equal(fetchCalls.length, 1); // keys were just fetched: no pointless refetch
    useClock();
    clock += 61 * 1000;
    expectInvalid(await verifyAccessJwt(t, opts));
    assert.equal(fetchCalls.length, 2); // one refetch for the unknown kid
    expectInvalid(await verifyAccessJwt(t, opts));
    assert.equal(fetchCalls.length, 2); // cooldown
  });

  test('rotated key: both current and previous key are accepted', async () => {
    stubFetch(() => jsonRes({ keys: [key.publicJwk, other.publicJwk] }));
    assert.ok(!('error' in (await verifyAccessJwt(await sign(key, basePayload()), opts))));
    assert.ok(!('error' in (await verifyAccessJwt(await sign(other, basePayload()), opts))));
  });

  test('malformed tokens', async () => {
    for (const t of ['', 'abc', 'a.b', 'a.b.c', '...', 'not.a.jwt.at.all', b64u('{}') + '.' + b64u('{}') + '.sig']) {
      expectInvalid(await verifyAccessJwt(t, opts));
    }
  });

  test('missing client id claim, or no claim configured', async () => {
    const p = basePayload();
    delete p[CLAIM];
    expectInvalid(await verifyAccessJwt(await sign(key, p), opts));
    expectInvalid(await verifyAccessJwt(await sign(key, basePayload({ [CLAIM]: '' })), opts));
    // the module default (CLIENT_ID_CLAIM = 'common_name') resolves it without an explicit override
    const viaDefault = await verifyAccessJwt(await sign(key, basePayload()), { teamDomain: TEAM, audience: AUD });
    assert.ok(!('error' in viaDefault));
    assert.equal(viaDefault.clientId, 'client-abc.access');
  });

  test('invalid configuration is rejected without a fetch', async () => {
    const t = await sign(key, basePayload());
    expectInvalid(await verifyAccessJwt(t, { teamDomain: 'evil.com', audience: AUD, clientIdClaim: CLAIM }));
    expectInvalid(await verifyAccessJwt(t, { teamDomain: TEAM, audience: '', clientIdClaim: CLAIM }));
    assert.equal(fetchCalls.length, 0);
  });

  test('JWKS URL ignores token fields (iss, jku, x5u)', async () => {
    const t = await sign(key, basePayload({ iss: 'https://evil.example' }), { jku: 'https://evil.example/k', x5u: 'https://evil.example/c' });
    expectInvalid(await verifyAccessJwt(t, opts));
    for (const u of fetchCalls) assert.equal(u, 'https://' + TEAM + '/cdn-cgi/access/certs');
  });

  test('key retrieval failure is unavailable, not invalid', async () => {
    stubFetch(() => new Response('nope', { status: 500 }));
    const r = await verifyAccessJwt(await sign(key, basePayload()), opts);
    assert.ok('error' in r);
    assert.equal(r.error, 'unavailable');
  });

  test('error reasons do not leak token content', async () => {
    const r = await verifyAccessJwt(await sign(key, basePayload({ aud: 'nope' })), opts);
    assert.ok('error' in r);
    assert.ok(!r.reason.includes('client-abc'));
    assert.ok(!r.reason.includes('nope'));
  });
});

describe('getJwks cache', () => {
  let key: Pair;
  const MIN = 60 * 1000;

  beforeEach(async () => {
    key ??= await makeKey('kid-1');
    useClock();
  });

  const set = () => ({ keys: [key.publicJwk] });

  test('serves from cache within TTL, refetches after 10 min', async () => {
    stubFetch(() => jsonRes(set()));
    await getJwks(TEAM, 'kid-1');
    await getJwks(TEAM, 'kid-1');
    assert.equal(fetchCalls.length, 1);
    clock += 9 * MIN;
    await getJwks(TEAM, 'kid-1');
    assert.equal(fetchCalls.length, 1);
    clock += 2 * MIN;
    await getJwks(TEAM, 'kid-1');
    assert.equal(fetchCalls.length, 2);
  });

  test('unknown kid: one refetch, then cooldown of 60 s', async () => {
    stubFetch(() => jsonRes(set()));
    await getJwks(TEAM, 'kid-1');
    await getJwks(TEAM, 'ghost');
    assert.equal(fetchCalls.length, 1); // just fetched: within cooldown, no refetch
    clock += 61 * 1000;
    await getJwks(TEAM, 'ghost');
    assert.equal(fetchCalls.length, 2); // one refetch after the cooldown
    for (let i = 0; i < 5; i++) await getJwks(TEAM, 'ghost-' + i);
    assert.equal(fetchCalls.length, 2); // cooldown holds
    clock += 61 * 1000;
    await getJwks(TEAM, 'ghost');
    assert.equal(fetchCalls.length, 3);
  });

  test('concurrent calls share one in-flight fetch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stubFetch(async () => {
      await gate;
      return jsonRes(set());
    });
    const calls = Array.from({ length: 10 }, (_, i) => getJwks(TEAM, i % 2 ? 'kid-1' : undefined));
    release();
    const results = await Promise.all(calls);
    assert.equal(fetchCalls.length, 1);
    for (const r of results) assert.equal(r, results[0]);
  });

  test('stale-if-error: known kid served up to 1 h, then rejects', async () => {
    let fail = false;
    stubFetch(() => (fail ? new Response('x', { status: 503 }) : jsonRes(set())));
    await getJwks(TEAM, 'kid-1');
    fail = true;
    clock += 11 * MIN;
    const stale = await getJwks(TEAM, 'kid-1');
    assert.equal(stale.keys[0].kid, 'kid-1');
    assert.equal(fetchCalls.length, 2);
    // within cooldown after the failed attempt: no hammering
    await getJwks(TEAM, 'kid-1');
    assert.equal(fetchCalls.length, 2);
    clock += 30 * MIN; // 41 min since last success
    assert.ok(await getJwks(TEAM, 'kid-1'));
    clock += 20 * MIN; // 61 min
    await assert.rejects(getJwks(TEAM, 'kid-1'));
  });

  test('stale-if-error does not cover an unknown kid', async () => {
    let fail = false;
    stubFetch(() => (fail ? new Response('x', { status: 503 }) : jsonRes(set())));
    await getJwks(TEAM, 'kid-1');
    fail = true;
    clock += 11 * MIN;
    await assert.rejects(getJwks(TEAM, 'ghost'));
  });

  test('no cache and fetch fails: rejects; recovers on the next success', async () => {
    let fail = true;
    stubFetch(() => (fail ? new Response('x', { status: 500 }) : jsonRes(set())));
    await assert.rejects(getJwks(TEAM));
    fail = false;
    assert.ok(await getJwks(TEAM));
  });

  test('fetch timeout / network error rejects', async () => {
    stubFetch(() => {
      throw new TypeError('network');
    });
    await assert.rejects(getJwks(TEAM));
  });

  test('response shape validation', async () => {
    const bad: unknown[] = [
      { keys: 'nope' },
      { keys: {} },
      { keys: [] },
      {},
      [],
      null,
      { keys: [{ kty: 'EC', crv: 'P-256', x: 'a', y: 'b' }] },
      { keys: [{ kty: 'RSA', n: 5, e: 'AQAB' }] },
      { keys: [{ kty: 'RSA', e: 'AQAB' }] },
      { keys: [null] },
    ];
    for (const b of bad) {
      resetJwksCache();
      stubFetch(() => jsonRes(b));
      await assert.rejects(getJwks(TEAM), JSON.stringify(b));
    }
    resetJwksCache();
    stubFetch(() => new Response('<html>', { status: 200 }));
    await assert.rejects(getJwks(TEAM));
  });

  test('oversized response rejected', async () => {
    stubFetch(() => new Response(JSON.stringify({ keys: [key.publicJwk], pad: 'x'.repeat(70 * 1024) })));
    await assert.rejects(getJwks(TEAM));
  });

  test('invalid team domain never reaches fetch', async () => {
    stubFetch(() => jsonRes(set()));
    await assert.rejects(getJwks('evil.com'));
    await assert.rejects(getJwks('https://' + TEAM));
    assert.equal(fetchCalls.length, 0);
  });
});
