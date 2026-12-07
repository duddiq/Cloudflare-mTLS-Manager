# Local development

Everything needed to run, inspect and debug the dashboard on your own machine. No Cloudflare
credentials are required: with `ENVIRONMENT=development` the API generates self-signed mock
certificates, so the whole flow (create → download → revoke) works offline.

Back to the [README](../README.md).

---

## Prerequisites

*   [Node.js](https://nodejs.org/) (v18+; this repo is developed on v22)
*   [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) — installed automatically as a devDependency
*   `openssl` — only needed if you want to inspect generated certificates or build a CSR by hand

## Setup

1.  **Clone the repository**:
    ```bash
    git clone https://github.com/duddiq/cloudflare-mtls-manager.git
    cd cloudflare-mtls-manager
    ```

2.  **Install dependencies**:
    ```bash
    npm install
    ```

3.  **Configure environment variables**:
    ```bash
    cp .env.example .dev.vars
    ```
    Open `.dev.vars` and adjust the values:
    ```ini
    ENVIRONMENT=development
    MOCK_USER_EMAIL=admin@example.com
    ADMIN_USER=admin@example.com

    # Optional — only to exercise the real Cloudflare API locally:
    CLOUDFLARE_API_TOKEN="your_token"
    CLOUDFLARE_ZONE_ID="your_zone_id"
    CLOUDFLARE_ACCOUNT_ID="your_account_id"
    ```

    With `ENVIRONMENT=development`:

    *   requests without an Access header fall back to `MOCK_USER_EMAIL`;
    *   certificate creation returns a **mock** certificate (`isMock: true`, self-signed, `mock-…` id) instead
        of calling Cloudflare;
    *   the certificate sync skips itself when `CLOUDFLARE_ZONE_ID` / `CLOUDFLARE_API_TOKEN` are not set.

    To test against a real zone, add the Cloudflare credentials above — the local app will then create
    certificates in that zone and sync its existing ones into the local database.

4.  **Create the local SQLite (D1) schema**:
    ```bash
    npm run db:setup          # same as db:migrate:local, applies everything under migrations/
    ```

5.  **Start the development server**:
    ```bash
    npm run dev
    ```
    This launches:

    *   Vite for the frontend (hot reload, `http://localhost:5173`),
    *   a Wrangler Pages proxy in front of it (`http://localhost:3000`) that runs the real Functions.

    > Always open **`http://localhost:3000`**. The API only exists behind the Wrangler proxy; on port 5173
    > you get the UI without `/api/*`.

## Useful commands

| Command | What it does |
| :--- | :--- |
| `npm run dev` | Vite + Wrangler proxy on `http://localhost:3000` |
| `npm run dev:vite` | Frontend only (no API) |
| `npm run build` | Production build into `dist/` |
| `npm run lint` | `tsc --noEmit` — the only static check in this repo |
| `npm run test:access` | Unit tests for the service-token verification (Node's built-in test runner) |
| `npm run db:setup` / `db:migrate:local` | Apply migrations to the local D1 database |
| `npm run db:generate` | Generate a new migration from a change in `src/db/schema.ts` |
| `npm run db:migrate:remote` | Apply migrations to the **production** database |
| `npm run db:migrate:preview` | Apply migrations to the **preview** database (`--remote --preview`) |
| `npm run clean` | Remove `dist/` |

`npm run build` also runs `prebuild` → `scripts/migrate.js`. Outside a Pages build (`CF_PAGES` unset) that step
is a **no-op**, so a local build never touches a remote database.

## Working with the local database

```bash
npx wrangler d1 execute mtls-db --local --command "select id, common_name, status from certificates"
npx wrangler d1 execute mtls-db --local --command "select key, value from app_metadata"
npx wrangler d1 execute mtls-db --local --command "update app_metadata set value = '2020-01-01T00:00:00.000Z' where key = 'last_sync'"
```

The last one is the trick to force the next request to run the Cloudflare certificate sync, which is
otherwise throttled to once per 10 minutes.

Local state lives in `.wrangler/state/` and is gitignored. Delete that directory to start from scratch.

## Testing the service-token path locally

The service path needs a real Access-signed JWT, so it cannot be exercised with `curl` locally. What you *can*
test locally is everything around it:

```bash
# 1. the flag endpoint (admin only)
curl -s http://localhost:3000/api/settings/service-accounts

# 2. flip the runtime flag
curl -s -X PUT -H 'Content-Type: application/json' \
     -d '{"enabled":true}' http://localhost:3000/api/settings/service-accounts
```

Inside a Pages build the same code path is exercised by the verification unit tests
(`npm run test:access`, 36 cases covering signature, `aud`, `iss`, `exp`, `nbf`, key rotation and the JWKS
cache).

## Troubleshooting

| Symptom | Cause / fix |
| :--- | :--- |
| `D1_ERROR: no such table: users` | Local schema missing — run `npm run db:setup` |
| `No migrations present at …/migrations` | Wrangler resolves `migrations/` relative to the config file, so run it from the repository root |
| API returns 404 on `/api/*` | You opened port 5173 instead of 3000 |
| Certificate creation returns `isMock: true` | Expected without Cloudflare credentials, or with `ENVIRONMENT` ≠ `production` |
| Sync never runs | It fires on authenticated API requests, at most once per 10 minutes — reset `last_sync` as shown above |
