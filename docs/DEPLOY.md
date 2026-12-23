# Deploy on the Hostinger VPS (CloudPanel + PM2)

Not in use yet: the site runs on Vercel for now, see [VERCEL.md](VERCEL.md).

General step-by-step guide: `D:\Aurex\setup-folders\AUREX-VPS-NAYI-SITE-GUIDE`. This file has only what is specific to Nearest Surveyor.

One Node process serves the API and the website. Run exactly one instance: rate limits are kept in memory.

## Before the first deploy

1. The domain is nearestsurveyor.com (`APP_URL=https://nearestsurveyor.com`). Once it is bought, point the A records of the domain and of `www` to the VPS, and let `www` redirect to the domain.
   Use the same address in `APP_URL` and in `frontend/mobile/eas.json`.
2. CloudPanel: new Node.js site (Node 22), own site user, own database and database user, and a free app port. Check the ports of the existing sites first.
3. On the PC: `cd frontend && npm ci && npm run build` (writes to `backend/public`).
4. Zip the contents of `backend/` without `node_modules`, `.env`, `.git` and `tests`. `server.js` and `package.json` must be at the top of the zip, and `public/` must be in it.

## Settings (`.env` next to `server.js`)

Start from `.env.example`. In production the server refuses to start when one of these is missing: `APP_URL` (https), `DB_*`, `JWT_SECRET`, `SMTP_*`, `MAIL_FROM`.

- `NODE_ENV=production`, `PORT` = the app port in CloudPanel.
- `JWT_SECRET`: new for production (`openssl rand -hex 32`), never the local one.
- `chmod 600 .env`

## Start

```
npm ci --omit=dev
npm run migrate
pm2 start server.js --name nearest-surveyor
pm2 save
```

Then install the Let's Encrypt certificate and open `https://<domain>/api/v1/health`: it must answer `{"status":"ok"}`.

First administrator: sign up on the website, confirm the e-mail address, then on the server run `npm run make-admin -- <e-mail>`.

## Bring over the old data

The old version (Vercel + MongoDB) keeps running until the new one is checked. Just before the switch:

1. Export the `surveyors` collection from MongoDB to a JSON file (once the new version runs on Vercel, the old address of the list is gone).
2. On the server: `node scripts/import-legacy.js <file>`. Set LEGACY_ADMIN_EMAIL and LEGACY_ADMIN_PASSWORD for that one command to create the old login as administrator.
3. Compare the number of surveyors, then delete the JSON file from the server. Never commit it: it holds personal data.

The import adds only records it has not seen; changes made in the old version after an earlier import are not copied, so import once, at the switch.

Do not run `seed:demo` on the server (it refuses in production).

## Update

Back up the database, upload the new zip over the old files, then `npm ci --omit=dev && npm run migrate && pm2 restart nearest-surveyor`.

## Outside services

- postcodes.io (postcodes) and OpenStreetMap Nominatim (addresses). Nominatim allows at most one request per second and light use.
- OSRM: the default is the public demo server, which has no guarantee and is not meant for busy apps. If it fails, search shows straight-line distances. Before real traffic, run an own OSRM server or use a paid routing service (`OSRM_URL`).
- Gmail SMTP has a daily sending limit. For many sign-ups, move to a mailbox on the own domain or a mail service.
