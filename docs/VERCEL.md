# Deploy on Vercel

The site runs on Vercel for now. The setup for a server of our own (Hostinger VPS) is in [DEPLOY.md](DEPLOY.md) and keeps working with the same code: `server.js` starts it there, `api/index.js` starts it on Vercel.

| Vercel project | Repository | Address |
|---|---|---|
| Backend | surveyor-finder-backend | https://surveyor-finder-frontend.vercel.app (the name is misleading, this is the API) |
| Website | surveyor-finder-frontend | https://surveyor-finder-frontend-pn1r.vercel.app |

Visitors and the mobile app only use the website's address. `api/proxy.js` in the website project passes `/api` on to the backend, because the browser sends the sign-in cookie only to its own site. It also sends the visitor's network address, which the rate limits need.

What is different from the server, all switched on by the `VERCEL` variable that Vercel sets itself: rate limits are kept in the database (table `rate_limits`), mail sent after the answer keeps the function alive, the clean-up runs once a day as a cron job, and the database connection must be encrypted.

## 1. Database

Vercel has no MySQL. The database is a free TiDB Cloud Starter instance (MySQL compatible, AWS us-west-2, Oregon), so the functions run in the matching region `pdx1` (`regions` in both `vercel.json` files; change both if the database moves). It was created without an account and is deleted on 22 January 2027 unless somebody claims it with the claim link before then.

Free quota per month: 5 GiB of rows and 50 million request units. When it is used up, TiDB refuses new connections until the next month or until a spending limit is set.

Another MySQL 8 provider works too. If it has its own CA certificate, put that into `DB_SSL_CA`. It must accept connections from any address, since Vercel has no fixed one.

TiDB cannot index a column in the statement that adds it: use two statements in a migration.

## 2. Environment variables

Backend project (Production):

| Name | Value |
|---|---|
| `APP_URL` | Address of the website, https |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | From the database provider |
| `DB_SSL` | `true` |
| `DB_SSL_CA` | CA certificate of the provider. Leave out if it uses a public one |
| `JWT_SECRET` | New: `openssl rand -hex 32` |
| `PROXY_SECRET` | New: `openssl rand -hex 32` |
| `CRON_SECRET` | New: `openssl rand -hex 32` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | As in the local `.env` |

Website project (Production):

| Name | Value |
|---|---|
| `BACKEND_URL` | Address of the backend project, https |
| `PROXY_SECRET` | The same value as in the backend project |
| `VITE_SUPPORT_EMAIL` | Contact address on the privacy page |

The old variables (`MONGODB_URI`, `FRONTEND_URL`, `VITE_API_URL`) are no longer used. Remove them once the new version is checked. A changed variable counts only after a new deployment.

Do not give the preview environment the production database.

## 3. Tables and old data, from the PC

Put the database settings in a file outside the repository, for example `D:\surveyor-finder\vercel.env`, and run in `backend`:

```
node --env-file=../vercel.env src/db/migrate.js
node --env-file=../vercel.env scripts/import-legacy.js <surveyors.json>
```

The first command creates the tables, the second brings over the surveyors. With `LEGACY_ADMIN_EMAIL` and `LEGACY_ADMIN_PASSWORD` in the file it also creates the old login as administrator. Save a fresh list just before (see "Bring over the old data" in DEPLOY.md): once the new version is live, the old address of that list is gone.

## 4. Go live

Vercel publishes the `main` branch by itself, so merge only when steps 1 to 3 are done. Backend first, then the website.

Check `https://<website>/api/v1/health` (must answer `{"status":"ok"}`), then sign in, search, and ask for a new password.

To go back: in the Vercel dashboard, open the previous deployment of each project and choose "Instant Rollback". The old version still uses its own MongoDB.

## Later updates

Run the migration command first, then push to `main`.

## Moving to the Hostinger server later

Copy the database, follow DEPLOY.md, set `APP_URL` to the new address, and leave out `PROXY_SECRET` and `CRON_SECRET`. A published app keeps using the address it was built with (`mobile/eas.json`), so publish it with the final domain, or keep the Vercel site up for old versions of the app.
