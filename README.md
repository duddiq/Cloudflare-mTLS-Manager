# Cloudflare mTLS Manager

A sleek, self-hosted web dashboard to manage Cloudflare mTLS (mutual TLS) Client Certificates, hostname associations, and administrator controls. It is built to run entirely on Cloudflare's serverless infrastructure (Pages, Functions, and D1 Database).

<div align="center">
  <img src="assets/banner.png" alt="Cloudflare mTLS Manager Dashboard" width="100%" style="border-radius: 8px; margin: 20px 0;" onerror="this.style.display='none'" />
</div>

---

## 🌟 Key Features

*   **Client Certificate Management**:
    *   Generate secure mTLS client certificates by submitting a Certificate Signing Request (CSR) directly from the UI.
    *   View a complete list of certificates with search, validity filters, and status markers (*Active*, *Revoked*, *Expired*).
    *   Download generated certificates in PEM format.
    *   Revoke and restore certificates dynamically with real-time sync to the Cloudflare API.
*   **Hostname Associations**:
    *   Easily bind mTLS client certificates to specific hostnames (subdomains) within your Cloudflare Zone to enforce mutual TLS access.
    *   Add and remove domain associations directly from the dashboard.
*   **Automatic WAF Security Rule Management**:
    *   Automatically creates and updates a Cloudflare WAF Custom Rule that blocks requests without a valid mTLS client certificate.
    *   Rule expression is synced whenever hostnames are added or removed — no manual curl/API calls needed.
    *   Auto-discovers the Custom Rules ruleset via the Cloudflare phase entrypoint API; creates a new rule if none exists.
    *   Managed rule is identified by the `[mTLS Manager]` description marker.
    *   Security Rule Status Card on the Hostnames page shows rule state, expression, and provides a manual "Sync Rule" button.
*   **Access & Role-Based Permissions**:
    *   Seamless integration with **Cloudflare Access** (authenticates requests via the JWT `cf-access-authenticated-user-email` header).
    *   **Administrator Role**: Manage all certificates, change user roles, and update hostname associations.
    *   **User Role**: Create and manage only their own certificates.
    *   Dedicated Admin Control Panel for user role assignment.
*   **Automated Cloudflare API Sync**:
    *   Periodically queries Cloudflare API client certificate lists to automatically sync and reconcile local D1 Database records with the cloud state.
*   **Automated Expiration & Email Notifications**:
    *   Integrated with **Resend** to send email alerts before client certificates expire.
    *   Configurable warning thresholds (e.g., 30, 14, and 7 days prior to expiration).
    *   Admin controls to test email delivery, manually trigger expiration checks, and toggle notifications.
    *   Secure storage of provider API keys encrypted at rest using AES via `ENCRYPTION_SECRET`.
    *   Includes a dedicated **Cloudflare Workers Cron Trigger** for automated background database scans.
*   **Fail-Safe Development Mode**:
    *   Built-in simulation/mock environment allows fully offline development and testing of frontend and API handlers without requiring active Cloudflare API credentials.

---

## 🛠️ Tech Stack

| Component | Technology | Description |
| :--- | :--- | :--- |
| **Frontend** | [React 19](https://react.dev/), [Vite](https://vite.dev/) | Modern, reactive UI built for speed. |
| **Styling** | [Tailwind CSS v4](https://tailwindcss.com/) | Curated dark mode aesthetics and responsive layout. |
| **Backend API** | [Hono](https://hono.dev/) | Light, fast web framework running on [Cloudflare Pages Functions](https://pages.cloudflare.com/). |
| **Database** | [Cloudflare D1](https://developers.cloudflare.com/d1/) | Serverless SQL database (SQLite-based) with [Drizzle ORM](https://orm.drizzle.team/). |
| **Email Service** | [Resend](https://resend.com/) & Cloudflare Cron Worker | Transactional email notification service paired with scheduled background workers. |
| **Cryptography** | [node-forge](https://github.com/digitalbazaar/forge) & Web Crypto API | Client-side CSR parsing and server-side AES key encryption. |

---

## 🚀 Local Development

### Prerequisites

*   [Node.js](https://nodejs.org/) (v18+)
*   [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (installed automatically as a devDependency)

### Setup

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
    Copy the example configuration file:
    ```bash
    cp .env.example .dev.vars
    ```
    Open `.dev.vars` and adjust your variables:
    ```ini
    ENVIRONMENT=development
    MOCK_USER_EMAIL=admin@example.com
    ADMIN_USER=admin@example.com
    
    # Optional Cloudflare credentials to test real API connection locally:
    CLOUDFLARE_API_TOKEN="your_token"
    CLOUDFLARE_ZONE_ID="your_zone_id"
    CLOUDFLARE_ACCOUNT_ID="your_account_id"
    ```

4.  **Initialize local SQLite Database (D1)**:
    Create local D1 schema:
    ```bash
    npm run db:setup
    ```

5.  **Start development server**:
    ```bash
    npm run dev
    ```
    This launches:
    *   Vite dev server for the frontend (hot-reloads at `http://localhost:5173`).
    *   Wrangler Pages local proxy server (running at `http://localhost:3000`).
    
    *Always access the application via `http://localhost:3000` to allow the Hono API proxying to work correctly.*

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
3.  Redeploy the application.

### Step 2b: Apply D1 migrations (required, not automatic)
**Cloudflare Pages does not run D1 migrations on deploy.** A fresh or upgraded database has no schema until you apply the migrations yourself, and the API will fail with `no such table` errors until you do:
```bash
npm run db:migrate:remote
```
Re-run this after every deploy that adds a file under `migrations/`. (`db:migrate:local` / `db:setup` only affect the local development database.)

### Step 3: Configure Environment Variables
In your Pages project settings, go to **Settings** -> **Variables and secrets**. Define the following variables under **Production**:
*   `ENVIRONMENT`: `production` (strictly enforces headers authentication and disables mock fallback).
*   `CLOUDFLARE_ZONE_ID`: The Zone ID for your target domain.
*   `CLOUDFLARE_API_TOKEN`: Cloudflare API token with `Zone.SSL and Certificates` and `Zone.Zone WAF` (write) permissions.
*   `ADMIN_USER`: The email address of the main administrator.
*   `ENCRYPTION_SECRET`: Secret key used to encrypt third-party provider API keys (e.g. Resend API key) stored in D1 database.

---

## 🔒 Security & Authentication

In production, the application **must** be protected by **Cloudflare Access** (part of Cloudflare Zero Trust):
*   Add a Self-Hosted Application in Zero Trust pointing to your Pages domain.
*   Set up an Access Policy to restrict entry to authorized users/emails.
*   The backend API automatically parses the cryptographic security header `cf-access-authenticated-user-email` passed by Cloudflare Access. If this header is missing or empty, the API immediately throws a `401 Unauthorized` error in production mode.

---

## 🤖 Service Accounts (Access service tokens)

Non-browser clients can call the API with a Cloudflare Access **service token**. The feature is off until configured and enabled.

### Configuration
*   `ACCESS_TEAM_DOMAIN`: your Zero Trust team domain, `<team>.cloudflareaccess.com` (no scheme, no path).
*   `ACCESS_AUD`: the Application Audience (AUD) tag of the Access application.

Neither is a secret. Set them per environment (Production and Preview) under **Settings** -> **Variables and secrets**; changes need a redeploy. If either is missing, service requests get the usual `401`.

Runtime switch: the `app_metadata` key `service_accounts_enabled`. Absent or anything other than `true` means disabled (`403` for verified service tokens). An admin toggles it in the **Users** tab; no redeploy needed.

### Access policy
The Access application needs a **Service Auth** (`non_identity`) policy naming the service tokens allowed to connect. An Allow policy does not admit service tokens.

### Deploy runbook
D1 migrations are **not** applied by a Pages deploy. Run them manually, **before** deploying code that depends on them:
1.  `npm run db:migrate:remote` (production), and the same `wrangler d1 migrations apply` against the preview database (`--remote`, preview `database_name`/binding).
2.  Then deploy.

Why the order matters, e.g. for the additive `certificates.created_by` column: old code keeps working after the migration, but new code writing to a missing column fails on every certificate creation.

### Provisioning and deprovisioning
The first authenticated request from an allow-listed service token creates a `service:<clientId>` row in `users` with role `user`. Demote the row to `user` **before** deprovisioning: removing the token leaves the row and its role behind.

### Rollback (fastest first)
1.  Remove the Access policy entry / revoke the token (enforced at the edge, no deploy).
2.  Turn the flag off in the Users tab.
3.  Revert the deployment.

---

## 📝 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
