# Servora test suites

End-to-end tests: each suite starts the real app as a child process and drives
it over HTTP and in headless Chrome. They live in the repo (not a temp folder)
so they can't be lost, and under `backend/`, which the web server never serves.

## Rules

- **Never against production.** Suites that need a database read
  `TEST_DATABASE_URL` from `backend/.env.test` (git-ignored) — the connection
  string of a **Neon test branch**. `lib/testdb.mjs` refuses to run if it is
  missing or points at the production Neon endpoint.
- **No real outside services.** The app under test runs with every real key
  blanked; email (Resend), geocoding (Nominatim) and ID-image storage (R2) go
  to local stand-ins (`lib/stubs.mjs`, `lib/r2stub.mjs`). No real email, SMS,
  payment or ID check can happen.
- **Clean up.** Each database suite refuses to start if test rows from an
  earlier run remain, deletes only the rows it created, and checks the row
  counts are back to exactly where they started. Database calls retry
  network blips so a hiccup can't skip the cleanup.

## Setup

1. Node 18+ and Google Chrome (set `CHROME_PATH` if it isn't at the default
   Windows location).
2. For database suites: create a branch in the Neon console
   (Branches → New branch from `main`) and put its pooled connection string in
   `backend/.env.test`:

   ```
   TEST_DATABASE_URL=postgresql://…
   ```

## Running (from `backend/`)

```
npm test              # everything
npm run test:ui       # only the suites that need no database
node tests/area.test.mjs   # one suite
```

Ports used: app 8330/8333/8340, stand-ins 8331 (email/geocoding) and 8332
(R2), Chrome 9341–9361. A suite refuses to start if its app port is busy.
Screenshots go to `<temp>/servora-tests/<suite>/`.

## Suites

| Suite | Database | Covers |
|---|---|---|
| `ui-dropdowns` | no | Trade + state pickers: open, scroll to the last option by wheel and touch, momentum, every option reachable, page behind never scrolls, not clipped by the hero. 360/1440, light/dark. |
| `pwa` | no | Manifest + icons, iOS tags, Chrome installability, service worker (page from cache, API never served or cached), slow-link speed, offline screens with the server really stopped, install banner rules (Android + iPhone). |
| `sweep` | yes | No "undefined"/"NaN"/"null" anywhere a pro appears; trade-picker keyboard/Esc/Tab/no-match; results, profile, contact form, Book-a-Pro manual + GPS. |
| `signup-gate` | yes | Locations API; registration refuses off-list trade/state/LGA/plan and markup names before storing anything; canonical storage; markup in stored pro data renders as text on every surface; the form's LGA picker. |
| `area` | yes | Neighbourhood → LGA matching (every confirmed placement, unplaced names match nothing), Book-a-Pro headings, cards keep the pro's LGA. |
| `kyc-storage` | yes | ID images in the private R2 bucket: byte-for-byte storage under R2 keys, 60-second signed links only with the admin key, expiry, failures store nothing, refusal without R2, admin page. (~2 min) |
| `retention` | yes | 90-day deletion (approved, declined, undecided), legal hold, failures retried, the server's own schedule; support email once per applicant; decision emails; queue order; admin page. (~2 min) |
| `password-reset` | yes | Same answer and timing for any email, per-account and per-IP limits, hashed single-use 1-hour tokens, sessions revoked, lockout cleared, expiry, superseded links, races, and the full browser flow. |

Read-only check of the live site (loads pages, submits nothing):
`node tests/live-pwa.check.mjs`.
