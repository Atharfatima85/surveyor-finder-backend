# Nearest Surveyor API

Base path `/api/v1`. JSON in and out. Local server: http://localhost:3003. The code in `backend/src` is the source of truth.

Errors: `{ "error": { "code", "message", "details"? } }`. `message` can be shown to people. With `VALIDATION_ERROR` (400), `details` is `[{ path, message }]`, where `path` is the field name (`areas.0` for list items). `RATE_LIMITED` is 429.

Signed-in requests send `Authorization: Bearer <accessToken>` (15 minutes). On 401 `UNAUTHENTICATED`, call `/auth/refresh` once and repeat the request.
`client` is `"web"` (default: refresh token in an httpOnly cookie, same origin) or `"mobile"` (refresh token in the body; it changes with every refresh, so store the new one). Run only one refresh at a time. A network failure or 5xx during refresh must not sign the person out; 401 `SESSION_EXPIRED` does.

`user` = `{ id, name, email, role: "user" | "admin" }`

## Accounts

| Request | Body | Answer |
|---|---|---|
| POST `/auth/signup` | name, email, password | 201 `{ verificationToken, email, emailSent }`; 409 `EMAIL_TAKEN` |
| POST `/auth/verify-email` | verificationToken, code, client | session; 400 `INVALID_CODE`, 400 `VERIFICATION_EXPIRED` (sign in again) |
| POST `/auth/verify-email/resend` | verificationToken | `{ ok }`; 429 `CODE_JUST_SENT` (60 s) / `TOO_MANY_CODES`; 502 `MAIL_FAILED`; 409 `ALREADY_VERIFIED` |
| POST `/auth/login` | email, password, client | session; 401 `INVALID_CREDENTIALS`; 403 `ACCOUNT_DISABLED`; 403 `EMAIL_NOT_VERIFIED` with `details: { verificationToken, email }` (go to the code screen; no new code is sent by itself, so offer "Send a new code") |
| POST `/auth/refresh` | client, refreshToken (mobile) | session; 401 `SESSION_EXPIRED` |
| POST `/auth/logout` | refreshToken (mobile) | `{ ok }` |
| POST `/auth/forgot-password` | email | always `{ ok }`; sends a 6-digit code if the account exists |
| POST `/auth/reset-password` | email, code, password | `{ ok }`, then sign in; 400 `INVALID_CODE` |
| GET `/auth/me` | | `{ user }` |
| PATCH `/auth/me` | name | `{ user }` |
| POST `/auth/change-password` | currentPassword, newPassword, client | `{ ok, accessToken, refreshToken? }`: keep the new tokens, all other devices are signed out |
| POST `/auth/delete-account` | password | `{ ok }`; 400 `WRONG_PASSWORD`; 409 `LAST_ADMIN` |

session = `{ user, accessToken, refreshToken? }`. Codes are 6 digits, valid for 15 minutes, 5 tries. Passwords: 8 to 72 characters with a letter and a number.

## Search

GET `/search?q=&day=&slot=` (signed in). `q`: UK postcode, half postcode ("E1") or address. `day`: Monday ... Sunday. `slot`: Morning, Afternoon, Evening. Omit a filter that is not used.

`{ place, distanceType: "road" | "straight", results: [{ id, name, phone, postcodeArea, areas[], availableDays[], timeSlots[], distanceMiles, durationMinutes | null }] }`

At most 25, nearest first. `straight` means the routing service failed: say that distances are in a straight line. 404 `PLACE_NOT_FOUND`, 503 `LOCATION_SERVICE_DOWN`. Phone numbers are stored as `07700900123`.

## My listing

Every person can have one surveyor listing.
Fields sent (all of them): `name, phone, address, postcode, areas[] (max 20), availableDays[] (min 1), timeSlots[] (min 1), isAvailable`.
Fields received: the same plus `id, status: "pending" | "approved" | "rejected", rejectionReason, version, ownerEmail, updatedAt`.

| Request | Answer |
|---|---|
| GET `/listing` | `{ listing }` or `{ listing: null }` |
| PUT `/listing` | creates or replaces, `{ listing }`. New listings, and changes to name, phone, address or postcode, wait for approval and are hidden from search until then |
| PATCH `/listing/availability` `{ isAvailable }` | `{ listing }` |
| DELETE `/listing` | `{ ok }` |

## Administrators

Lists take `q` and `page` and return `{ total, page, pages, ... }` (20 per page).

| Request | Answer |
|---|---|
| GET `/admin/surveyors?status=&q=&page=` | `{ pending, surveyors[] }` (full listings, `pending` = number waiting) |
| POST `/admin/surveyors`, PUT / DELETE `/admin/surveyors/:id` | same fields as "My listing"; `{ surveyor }` / `{ ok }`. Listings added here are approved at once |
| PATCH `/admin/surveyors/:id/availability` `{ isAvailable }` | `{ surveyor }`; changes nothing else |
| POST `/admin/surveyors/:id/decision` | `{ status: "approved", version }` or `{ status: "rejected", version, reason }`; 409 `LISTING_CHANGED`: reload |
| GET `/admin/users` | `{ users: [{ id, name, email, role, status, verified, createdAt }] }` |
| PATCH `/admin/users/:id` | `{ status: "active" | "disabled" }` |

`GET /health` -> `{ status: "ok" }`

## Details worth knowing

- The first PUT `/listing` and POST `/admin/surveyors` answer 201. PATCH `/admin/users/:id` answers `{ ok }`; the decision route answers `{ surveyor }`.
- Further error codes: `FORBIDDEN` (403), `OWN_ACCOUNT` (409, disabling yourself), `NO_LISTING` (404), `LISTING_EXISTS` (409), `INVALID_JSON` (400), `TOO_LARGE` (413). Resending a code can also answer `VERIFICATION_EXPIRED`.
- Leave unused list filters out: an empty `status=` or `page=` is a 400.
- Sign-up and resend wait for the mail server and can take up to about 30 seconds when it does not answer.
