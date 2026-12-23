# Deploy on Vercel

The site runs on Vercel for now. The setup for a server of our own (Hostinger VPS) is in [DEPLOY.md](DEPLOY.md) and keeps working with the same code: `server.js` starts it there, `api/index.js` starts it on Vercel.

| Vercel project | Repository | Address |
|---|---|---|
| Backend | surveyor-finder-backend | https://surveyor-finder-frontend.vercel.app (the name is misleading, this is the API) |
| Website | surveyor-finder-frontend | https://surveyor-finder-frontend-pn1r.vercel.app |

Visitors and the mobile app only use the website's address. `api/proxy.js` in the website project passes `/api` on to the backend, because the browser sends the sign-in cookie only to its own site. It also sends the visitor's network address, which the rate limits need.

The database is the MongoDB of the first version (Atlas, `MONGODB_URI`). When that variable is set the backend uses MongoDB, otherwise MySQL. Both have the same functions, in `src/store/mongo.js` and `src/store/mysql.js`: a change in one belongs in the other too.

The functions run in `iad1` (`regions` in both `vercel.json` files), like the first version.

What else is different from the server, all switched on by the `VERCEL` variable that Vercel sets itself: rate limits are kept in the database, mail sent after the answer keeps the function alive, and the clean-up runs once a day as a cron job.

## 1. Environment variables

Backend project (Production):

| Name | Value |
|---|---|
| `MONGODB_URI` | Address of the MongoDB, with the database name. There since the first version |
| `APP_URL` | Address of the website, https |
| `JWT_SECRET`, `PROXY_SECRET`, `CRON_SECRET` | Random, each `openssl rand -hex 32` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | As in the local `.env` |

Website project (Production):

| Name | Value |
|---|---|
| `BACKEND_URL` | Address of the backend project, https |
| `PROXY_SECRET` | The same value as in the backend project |
| `VITE_SUPPORT_EMAIL` | Contact address on the privacy page |

A changed variable counts only after a new deployment. Do not give the preview environment the live database.

## 2. Prepare the database, from the PC

With `MONGODB_URI` and `JWT_SECRET` set for that one command, run `npm run migrate:status` and then `npm run migrate` in `backend`. It creates the indexes and adds what the new version needs to the old surveyor records (status, version, today's spelling of phone and postcode). It deletes nothing and can run again. The old version keeps working with these records.

First administrator: sign up on the website, confirm the address, then `npm run make-admin -- <e-mail>` with the same variables.

## 3. Tests

`npm test` uses MySQL. With `TEST_MONGODB_URI` (a local replica set, database name with `_test` in it) the same tests run on MongoDB.

## 4. Go live

Vercel publishes the `main` branch by itself, so merge only when steps 1 and 2 are done. Backend first, then the website.

Check `https://<website>/api/v1/health` (must answer `{"status":"ok"}`), then sign in, search, and ask for a new password.

To go back: in the Vercel dashboard, open the previous deployment of each project and choose "Instant Rollback". The old version works with the same MongoDB.

## Later updates

Run the migration command first, then push to `main`.

## Moving to the Hostinger server later

Follow DEPLOY.md and leave out `MONGODB_URI`, `PROXY_SECRET` and `CRON_SECRET`: the backend then uses MySQL. `scripts/import-legacy.js` brings over surveyors of the first version only. Accounts and listings made on Vercel need an export from MongoDB, which does not exist yet.

A published app keeps using the address it was built with (`mobile/eas.json`), so publish it with the final domain, or keep the Vercel site up for old versions of the app.
