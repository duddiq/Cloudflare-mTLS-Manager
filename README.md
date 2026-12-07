# Cloudflare mTLS Manager

A sleek, self-hosted web dashboard to manage Cloudflare mTLS (mutual TLS) Client Certificates, hostname associations, and administrator controls. It is built to run entirely on Cloudflare's serverless infrastructure (Pages, Functions, and D1 Database).

<div align="center">
  <img src="assets/banner.png" alt="Cloudflare mTLS Manager Dashboard" width="100%" style="border-radius: 8px; margin: 20px 0;" onerror="this.style.display='none'" />
</div>

---

## 🌟 Key Features

*   **Client Certificate Management**:
    *   Generate mTLS client certificates from the UI: the RSA key pair and the CSR are created **in the
        browser**, so the private key never reaches the server.
    *   Download the result as a `.p12` bundle (built locally, password protected) or as a PEM certificate, and
        hand it straight to another app through the share sheet on mobile.
    *   View a complete list of certificates with search, validity filters, and status markers (*Active*,
        *Revoked*, *Expired*, *Pending*).
    *   Revoke and restore certificates with real-time sync to the Cloudflare API.
*   **Hostname Associations**:
    *   Bind mTLS client certificates to specific hostnames (subdomains) within your Cloudflare Zone to
        enforce mutual TLS access.
    *   Add and remove domain associations directly from the dashboard.
*   **Automatic WAF Security Rule Management**:
    *   Creates and updates a Cloudflare WAF Custom Rule that blocks requests without a valid mTLS client
        certificate.
    *   The rule expression is synced whenever hostnames are added or removed — no manual API calls needed.
    *   If the zone has never had a custom rule, the ruleset is **created automatically** (phase entrypoint),
        instead of asking you to add a dummy rule in the dashboard first.
    *   The managed rule is identified by the `[mTLS Manager]` description marker; existing custom rules in the
        same ruleset are never touched.
*   **Access, Roles and Machine Identities**:
    *   Seamless integration with **Cloudflare Access** (human requests are identified by the
        `cf-access-authenticated-user-email` header).
    *   **Administrator**: manage all certificates, change user roles, edit hostname associations and settings.
    *   **User**: create certificates for themselves, and revoke or restore **their own** certificates.
    *   **Service identities**: non-browser clients can authenticate with an Access **service token**, verified
        in the app against the team JWKS. See [Service Accounts](#-service-accounts-access-service-tokens).
    *   The whole feature is gated by a runtime switch stored in the database, so it can be turned off without a
        deployment.
*   **Automated Cloudflare API Sync**:
    *   Reconciles the local D1 records with the Cloudflare certificate list on authenticated API requests (at
        most once per 10 minutes), including pagination.
    *   Keeps operator visibility: certificates created outside the app are imported, abandoned in-flight
        reservations are cleaned up after 15 minutes.
*   **Automated Expiration & Email Notifications**:
    *   Integrated with **Resend** to send email alerts before client certificates expire.
    *   Configurable warning thresholds (e.g. 30, 14 and 7 days prior to expiration).
    *   Admin controls to test email delivery, manually trigger expiration checks, and toggle notifications.
    *   Provider API keys are encrypted at rest with AES using `ENCRYPTION_SECRET`.
    *   A dedicated **Cloudflare Workers Cron Trigger** runs the background scans.
*   **Fail-Safe Development Mode**:
    *   A built-in mock environment allows fully offline development and testing of the frontend and the API
        handlers, without any Cloudflare credentials. See [docs/local-development.md](docs/local-development.md).

---

## 🛠️ Tech Stack

| Component | Technology | Description |
| :--- | :--- | :--- |
| **Frontend** | [React 19](https://react.dev/), [Vite](https://vite.dev/) | Modern, reactive UI built for speed. |
| **Styling** | [Tailwind CSS v4](https://tailwindcss.com/) | Curated dark mode aesthetics and responsive layout. |
| **Backend API** | [Hono](https://hono.dev/) | Light, fast web framework running on [Cloudflare Pages Functions](https://pages.cloudflare.com/). |
| **Database** | [Cloudflare D1](https://developers.cloudflare.com/d1/) | Serverless SQL database (SQLite-based) with [Drizzle ORM](https://orm.drizzle.team/). |
| **Email Service** | [Resend](https://resend.com/) & Cloudflare Cron Worker | Transactional email notification service paired with scheduled background workers. |
| **Cryptography** | [node-forge](https://github.com/digitalbazaar/forge), [jose](https://github.com/panva/jose) & Web Crypto API | Client-side key/CSR/PKCS#12 generation, server-side JWT verification and AES key encryption. |

---

## 🚀 Local Development

Setup, commands, database poking and local troubleshooting live in a dedicated document:
**[docs/local-development.md](docs/local-development.md)**.

---

## 🌐 Production Deployment

This project is optimized for native deployment via **Cloudflare Pages**.

### Step 1: Connect GitHub Repo to Cloudflare
1.  Go to your **Cloudflare Dashboard** -> **Workers & Pages** -> **Create** -> **Pages** -> **Connect to Git**.
2.  Select this repository.
3.  Set the **Build settings**:
    *   **Build command**: `npm run build`
    *   **Build output directory**: `dist`
4.  Click **Save and Deploy**.

### Step 2: Configure D1 Database Binding
1.  In your Cloudflare Pages project, go to **Settings** -> **Functions** -> **D1 database bindings**.
2.  Click **Add binding** under the **Production** environment:
    *   **Variable name**: `DB`
    *   **D1 database**: Select your production D1 database.
3.  Do the same under **Preview** if you want preview deployments to use a separate database.
4.  Redeploy the application.

### Step 3: Apply D1 migrations

**Cloudflare Pages does not run D1 migrations on deploy.** A fresh or upgraded database has no schema until
you apply the migrations, and the API answers `no such table` errors until you do. Either do it manually:

```bash
npm run db:migrate:remote    # production database
npm run db:migrate:preview   # preview database (resolves preview_database_id)
```

…or let the build do it (recommended, see below). Apply migrations **before** deploying code that depends on
them: old code keeps working after an additive migration, but new code writing a column that does not exist yet
fails on every write.

#### Automatic migrations during the build

`npm run build` has a `prebuild` step (`scripts/migrate.js`) that applies pending migrations for you. Because
Pages runs the build command **before** it publishes the deployment, the schema is never behind the code that
depends on it.

It selects the target from the variables Pages injects into the build (`CF_PAGES`, `CF_PAGES_BRANCH`):

| Build | Target |
| --- | --- |
| `CF_PAGES_BRANCH` = `main` (production branch) | production database (`--remote`) |
| any other branch (preview deployments) | preview database (`--remote --preview`) |
| no `CF_PAGES` (local `npm run build`) | **skipped** — a local build never touches a remote database |

##### Credentials for the build step

The account that **owns the D1 database** is not necessarily the account the application uses at runtime: a
Pages project binds a database from its own account, while the app's `CLOUDFLARE_API_TOKEN` may point at a
different (for example test) account. Use a dedicated pair for migrations:

*   `D1_MIGRATE_API_TOKEN` — token with **D1 write** in the account that owns the database.
*   `D1_MIGRATE_ACCOUNT_ID` — that account's ID.

If they are absent the step falls back to `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`, which is correct
only when those belong to the database's account. The build log prints which pair it used and which account it
targeted; when the credentials cannot reach the database (Cloudflare error `7403`, "not authorized to access
this service") the step prints an explicit hint instead of a bare wrangler stack trace.

A failing migration fails the build, so a deployment cannot ship ahead of a schema it needs. Missing
credentials, by contrast, only skip the step with a warning.

Escape hatches:

*   `MIGRATE_ON_BUILD=off` — skip the step entirely (e.g. while debugging a deploy).
*   `MIGRATE_DRY_RUN=1` — print the command that would run without executing it.
*   `PRODUCTION_BRANCH=release` — treat a branch other than `main` as production.
*   `D1_DATABASE_NAME=other-db` — target a different database name/binding.

Keep migrations additive and nullable (like `0002` and `0003` in this repo): they run against the database
**before** the new code is live, so a destructive change would break the currently deployed version for the
duration of the build.

### Step 4: Configure Environment Variables
In your Pages project, go to **Settings** -> **Variables and secrets**, and define the following under
**Production** (and under **Preview** for a test environment):

*   `ENVIRONMENT`: `production` (enforces header authentication and disables the mock fallback).
*   `CLOUDFLARE_ZONE_ID`: the Zone ID for your target domain.
*   `CLOUDFLARE_API_TOKEN`: API token with `Zone → SSL and Certificates` and `Zone → Zone WAF` (write)
    permissions. `Zone → Zone WAF → Edit` (or `Zone → Rulesets → Edit`) is required for the automatic creation
    of the custom-rules ruleset.
*   `ADMIN_USER`: the email address of the main administrator.
*   `ENCRYPTION_SECRET`: secret used to encrypt third-party provider API keys (e.g. the Resend key) at rest in
    D1.
*   `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` — only for [service accounts](#-service-accounts-access-service-tokens).
*   `D1_MIGRATE_API_TOKEN`, `D1_MIGRATE_ACCOUNT_ID` — only for the migration step described above.

Changes to variables and secrets take effect on the next deployment.

---

## 🔒 Security & Authentication

In production the application **must** be protected by **Cloudflare Access** (Cloudflare Zero Trust):

*   Add a Self-Hosted Application in Zero Trust pointing at your Pages domain, and a policy that admits the
    people who should manage certificates.
*   The API reads the `cf-access-authenticated-user-email` header that Access attaches. If it is missing in
    production, the API answers `401 Unauthorized: Missing Cloudflare Access headers`.
*   Access strips inbound `cf-access-*` headers, so the header cannot be forged from the outside. Anything that
    reaches the app without passing Access (an alias not covered by the application, for instance) should be
    treated as a misconfiguration.

### Who may do what

| Action | Admin | User | Service identity |
| :--- | :--- | :--- | :--- |
| List certificates | ✓ (all) | ✓ (all) | ✓ (all) |
| Create a certificate | ✓ (for anyone) | ✓ (for themselves) | ✓ (for itself) |
| Revoke / restore a certificate | ✓ (any) | ✓ (own only) | ✓ (own only) |
| Edit a certificate, manage users, roles, hostnames, settings | ✓ | ✗ | ✗ (role-dependent, see below) |
| Toggle the service-account switch | ✓ | ✗ | ✗ always |

Notes:

*   Certificates imported from Cloudflare carry `issued_to = imported-cloudflare-cert`, so **only an admin** can
    revoke them.
*   A non-admin acting on a certificate that is not theirs gets `403` and the attempt is logged
    (`audit: denied revoke … by <identity>`).
*   Service identities are ordinary `users` rows (role `user` or `admin`), authorized by the same rules as a
    human with that role — with two deliberate exceptions: they can never change someone's role and never flip
    the service-account switch, so automation cannot escalate itself or switch off the mechanism that governs
    it.

---

## 🤖 Service Accounts (Access service tokens)

Non-browser clients (CI, monitoring, scripts) can call the API with a Cloudflare Access **service token**. The
feature is off until it is both configured and enabled.

### Configuration

*   `ACCESS_TEAM_DOMAIN`: your Zero Trust team domain, `<team>.cloudflareaccess.com` (no scheme, no path).
*   `ACCESS_AUD`: the Application Audience (AUD) tag of the Access application.

Neither value is a secret. Set them per environment (Production and Preview) under **Settings** -> **Variables
and secrets**; changes need a redeploy. If either is missing, a service request gets the usual `401` and
nothing changes for humans.

Runtime switch: the `app_metadata` key `service_accounts_enabled`. Absent, or anything other than the exact
string `true`, means disabled — a verified service token then gets
`403 {"error":"Forbidden: service accounts are disabled"}`. An admin toggles it in the **Users** tab; no
redeploy needed. That response is also a useful smoke test: it proves the token cleared Access, verified against
the team JWKS and carried a Client ID, without granting anything.

### Access policy

The Access application needs a **Service Auth** (`non_identity`) policy naming the service tokens that may
connect. An `Allow` policy does not admit service tokens.

### How a request is authenticated

1. No human identity header but a `Cf-Access-Jwt-Assertion` is present → the assertion is verified: RS256
   signature against the team JWKS (`https://<team-domain>/cdn-cgi/access/certs`), `aud` equal to `ACCESS_AUD`,
   `iss` equal to `https://<team-domain>`, `exp`/`nbf` with 60 s of clock tolerance.
2. The Client ID is read from the **`common_name`** claim and mapped to a `users` row keyed
   `service:<clientId>`.
3. Only then is the runtime switch consulted. Verification happens first on purpose: a forged token learns
   nothing, and a valid token against a disabled feature gets a distinct `403`.
4. If the signing keys cannot be fetched, the request fails with `503` and `Retry-After` — the app fails closed
   rather than accepting an unverified token.

The service path is disabled by design while `CLIENT_ID_CLAIM` in `functions/api/utils/accessPolicy.ts` is
`null`; it is currently set to `common_name`, observed on a live deployment.

### Provisioning and deprovisioning

The first authenticated request from a service token creates a `users` row `service:<clientId>` with role
`user`. An admin can promote it, exactly like a human account. **Demote the row before deprovisioning**: revoking
the token leaves the row and its role behind, and re-adding the same Client ID later would silently restore that
role.

### Rollback (fastest first)

1.  Remove the Access policy entry or revoke the token — enforced at the edge, no deploy needed.
2.  Turn the runtime switch off in the Users tab (next request is refused).
3.  Revert the deployment.

---

## 📱 Client Devices

The dashboard hands out client certificates; how well they install depends on the platform.

### iOS / iPadOS

*   Downloading the `.p12` offers two actions: **Save the .p12 file** (share sheet → *Save to Files*) and
    **Install on this device** (goes to *Settings → Profile Downloaded → Install*).
    Use *Save to Files* when another app needs the file — for example the Home Assistant Companion app, which
    imports a client certificate under *Settings → Companion App → Servers → your server → Connection → Client
    Certificate → Import*.
*   The `.p12` is deliberately packaged with **3DES** (`pbeWithSHA1And3-KeyTripleDES-CBC`). Apple's PKCS#12
    importer rejects newer PBES2/AES-encrypted containers with a misleading "incorrect password" error, so do not
    "modernise" this cipher.
*   iPads are detected as iOS even though iPadOS reports itself as macOS, so the same two actions appear.

### Android

*   Install the `.p12` as a **VPN and app user certificate** (Samsung: *Settings → Biometrics and security →
    Other security settings → Install from phone storage*). A certificate installed as a *Wi-Fi* certificate is
    invisible to browsers, and Android requires a screen lock to be set.
*   Android only offers a client certificate when it can chain it to one of the CAs the server advertises in the
    TLS `CertificateRequest`. Cloudflare-managed certificates are signed by Cloudflare's managed CA; the file
    produced by this app contains only the leaf, so **browsers on Android may not offer it at all**. iOS ignores
    that filter, which is why the same file works there.
*   If a browser on Android shows no certificate prompt while iOS does, test with a reference endpoint
    (`https://certauth.idrix.fr` or `https://client.badssl.com`) to tell a device problem from a chain problem.

### mTLS and HTTP/3

Chromium-based browsers do not support client certificates over QUIC/HTTP3 and only sometimes fall back to TCP.
The result is an intermittent prompt (works for a while, then silently stops). For hostnames protected by mTLS,
turning **HTTP/3 off** in the zone (Network → HTTP/3) makes the behaviour deterministic. You can check what a
host advertises with:

```bash
dig +short HTTPS test.example.com      # alpn="h3,h2" means HTTP/3 is offered
```

---

## 🔁 Certificate Sync

*   Triggered by authenticated API requests, at most once per **10 minutes** (`app_metadata.last_sync`). No
    traffic means no sync — there is no timer.
*   Reads the Cloudflare certificate list **page by page** (50 per page, bounded at 1000 certificates). Any
    failure aborts the whole run before the database is touched: a partial list must never drive a revocation.
*   Certificates that exist in Cloudflare but not locally are imported with `issued_to =
    imported-cloudflare-cert`; existing rows only get their status and fingerprint refreshed.
*   Local rows whose certificate is gone from Cloudflare are marked `revoked` (`mock-…` and `pending` rows are
    skipped).
*   Certificates created outside the app therefore appear in the list but belong to a generic owner — an admin
    has to edit them if they need a real owner.

---

## 🧰 Troubleshooting

| Symptom | Meaning / fix |
| :--- | :--- |
| `401 Missing Cloudflare Access headers` | The request did not come through Access (or the Access application does not cover this hostname). For machine clients see [Service Accounts](#-service-accounts-access-service-tokens). |
| `403 Forbidden: service accounts are disabled` | The service token verified; enable the switch in the Users tab. |
| `403 Forbidden: you can only revoke your own certificates` | Expected for a non-admin acting on someone else's certificate. |
| `500 … "Database schema looks missing"` | Migrations were not applied — see [Step 3](#step-3-apply-d1-migrations). |
| `7403` in a build log | The build's credentials belong to a different account than the one owning the D1 database — set `D1_MIGRATE_API_TOKEN` / `D1_MIGRATE_ACCOUNT_ID`. |
| iOS reports "incorrect password" for a `.p12` | Historically produced by an AES-encrypted bundle; current builds use 3DES (see [Client Devices](#-client-devices)). |
| Android browser never offers the certificate | Certificate installed as *Wi-Fi* instead of *VPN and app*, no screen lock, missing CA chain, or HTTP/3 (see [Client Devices](#-client-devices)). |

---

## 📝 License

Released under the MIT License. The repository does not carry a `LICENSE` file yet — add one with your
preferred copyright line before distributing it.
