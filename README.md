# SR Test Hub

A team dashboard for the service rewrite. It runs web and app (iOS/Android) test cases against the rewrite
(newqa / newstg), checks each case's own assertions, compares every call with legacy (staging), and keeps every
run so a fix can be compared before and after. CI can run the same cases from the command line, with JUnit output.

Owner: service-rewrite team · Status: v0.1 · Jira: _add the tracking ticket (SR-…)_

## What it runs

| Lane | What it is | Speed |
|---|---|---|
| **API / App calls** (`"type": "api"`) | The backend calls a screen makes, sent with the Web, iOS or Android client headers (`config/clients.json`). Single calls or multi-step journeys (`{{vars}}` carry ids from one step to the next). Optional **legacy parity**: the same call goes to legacy and the two responses are compared. | ~0.3–3 s per case, 8 at a time |
| **Browser cases** (`"type": "web"`) | Real Google Chrome on the web apps: desktop for `web`, iPhone 15 / Pixel 7 emulation for `ios` / `android`. Each step fails on failed own-host API calls and console errors. | a few seconds per case |

### Live view

While a run is going, the run page shows the screens live:
- **Browser cases:** the real Chrome page (CDP screencast, ~4 frames a second), in a desktop browser window for
  `web` and in iPhone / Pixel frames for `ios` / `android`, with the current step and URL.
- **API / App calls (iOS, Android):** an app-style phone screen that adds a card per call as it happens: method, path,
  status, time, and whether it matched the comparison environment.

Frames are only streamed to open dashboards and are not stored (the per-step screenshots are). Click a screen to open
that test's details.

### Watch page (desktop browser and Android side by side)

**Watch** shows the desktop Chrome window and the Android phone next to each other, plus a feed of every step, and
follows whichever run starts next. "Run browser + app cases" starts both.

- **Browser cases** (`"type": "web"`) run in desktop Chrome only.
- **App cases** (`"type": "app"`, suite `android-app`) drive the real Way app on the phone: `launch`, `tap` (by text,
  `desc` or `id`), `type`, `back`, `enter`, `swipe`, `wait`, `expectScreen`, `expectCall`. The calls are read from
  the app's own OkHttp log, so they are exactly what the app sent and got (`expectCall` looks at the calls since the
  last action). Any 5xx or failed call to Way fails the step. The app is opened once and reused: each case's
  `launch` goes back to Home (Home tab, or back presses) instead of restarting it, and restarts only if Home can't be
  reached. `"fresh": true` on a `launch` step, or `APP_RELAUNCH=1` in `.env`, restarts it every case. Environment →
  app build is `androidApp` in `config/environments.json` (newdev → `dev.way.com`). Only debug builds log calls.
  Privacy: only method, path (user ids masked), query keys, status and time are kept; never headers or bodies.
  Cases are browse-only; don't add taps that book, pay or edit the profile.
- The phone frame shows the real screen (`/api/android/screen`, ~3 frames a second). Click it to tap; ◀ ● ■ are
  Back / Home / Recents.
- **Emulator:** AVD `srhub_pixel7` (Android 15, Pixel 7) is created; "Start emulator" boots it headless. It needs about
  8 GB free disk and is refused below that.
- **Phone:** used only when `ANDROID_SERIAL=<serial>` is set in `.env` (`adb devices` lists serials). A phone plugged in
  for something else is never touched without it.

| Variable | Default | Purpose |
|---|---|---|
| `ANDROID_SERIAL` | none | Use this adb device (a phone or a specific emulator) |
| `ANDROID_AVD` | `srhub_pixel7` | AVD the "Start emulator" button boots |
| `ANDROID_HOME` | `%LOCALAPPDATA%\Android\Sdk` | Android SDK (adb, emulator) |

### Environments and comparisons

`newdev`, `newqa`, `qa2`, `newstg` (rewrite) and `staging`, `prod` (legacy) are listed in `config/environments.json`.
qa2 (https://qa2.way.com) has no nginx Basic auth in front of it, so it needs no `SR_HTTP_USER_QA2` / `SR_HTTP_PASSWORD_QA2`. Any of
them can be compared with any other: against legacy, the case's `legacy` request is used; between two rewrite
environments (e.g. newdev vs newqa), the same call goes to both. A field that is `null` on one side and left out of the
response on the other is shown as "null left out", not as missing.

### Outcomes

| Outcome | Meaning |
|---|---|
| **Passed** | Every assertion held (and the response matches legacy, when parity is on) |
| **Failed** | An assertion failed |
| **Parity diff** | Assertions held, but the rewrite differs from legacy: a field legacy returns is missing or null, or its type changed |
| **Error** | No answer (network, timeout) or the script crashed |
| **Skipped** | Can't run here: missing token or Basic-auth credentials, write on a read-only environment, app not served |

### How parity is judged (accuracy)

- **shape** (default): every field legacy returns must exist in the rewrite with a compatible type. Values are *not*
  compared, because newqa (prod snapshot) and staging (older data) hold different data.
- The rewrite's `{data, metadata}` envelope is unwrapped and legacy's `apiStatus` / `message` are ignored (expected change).
- Renames go in `compare.map` (`{"parkedHere": "orderedHere"}`); noise goes in `compare.ignore`.
- A list that is empty in the rewrite response makes its element fields **unverified**, not missing.
- If legacy answers 5xx it can't be the reference: parity is **unverified**, and the rewrite is not blamed.
- **values** mode compares only the `fields` you list (use for deterministic data such as ids).

## Run it

Needs Node 22+ and Google Chrome (for browser cases).

```powershell
cd C:\service\sr-test-hub
npm ci
copy .env.example .env     # then fill in tokens locally. Never commit .env
npm start                  # http://127.0.0.1:4700
npm test                   # engine unit tests
```

CI / terminal (exit code 1 on failures or errors; add `--strict-parity` to fail on parity diffs too):

```powershell
npm run run-suite -- --env newqa --parity --tag smoke --platform web,ios,android --junit results.xml
```

## Writing a case

Cases live in `cases/<suite>.json`, so they are reviewed in PRs like code. Add or edit them from the **Test cases**
page or in the file. The editor has a cheat-sheet of every field. Minimal API case:

```json
{
  "id": "parking-details-parity",
  "name": "Parking lot details match legacy",
  "jira": "SR-1234",
  "tags": ["smoke"],
  "platforms": ["web", "ios", "android"],
  "auth": "none",
  "request": { "method": "GET", "path": "/ms-listings/api/v1/listings/VendorLocation/6438925/details", "query": { "serviceType": "Parking" } },
  "expect": { "status": 200, "maxMs": 4000, "assert": [{ "path": "data.listingId", "op": "equals", "value": 6438925 }] },
  "legacy": { "request": { "path": "/way-parking-consumer/v1/public/parking/6438925/details", "query": {} }, "compare": { "mode": "shape" } }
}
```

Assertion ops: `exists notExists equals notEquals type contains matches minLength maxLength length gt gte lt lte oneOf notNull notEmpty every`.

**Passwords in steps.** A `fill` (web) or `type` (app) step can take `"secret": "SR_TEST_PASSWORD"` instead of
`"value"`. The hub reads the value from `.env` at run time. It never appears in the case file, the step name or the
results. Only `SR_TEST_*` names are allowed, so a case can't type the Basic-auth password or a token into a page.

**Database checks (Way Test Station).** A case can end with a `dbCheck`: one read-only `SELECT` and checks on its
first row. The hub has no database access of its own. After the case passes, it stores the query as **pending**,
with `{{since}}` / `{{until}}` filled in as the case's start and end time in UTC (the dev DB stores UTC). Claude
runs the query through the Way Test Station connector (read-only, customer columns masked) and posts the rows back.
The hub then checks them and shows the verdict under **Database check** in the result.

```json
"dbCheck": {
  "sql": "SELECT o.ORD_OrderStatus, o.ORD_Status FROM WAY_PLATFORM.tbl_order o WHERE o.ORD_VLO_VendorLocationID = {{lotId}} AND o.ORD_CreatedDateTime BETWEEN '{{since}}' AND '{{until}}' ORDER BY o.ORD_OrderID DESC LIMIT 1",
  "expect": [{ "path": "ORD_OrderStatus", "op": "equals", "value": "Confirmed" }]
}
```

- `GET /api/db-checks` lists the pending checks: run, item, DB env (`dbEnv` in `config/environments.json`: newdev → `dev`) and SQL.
- `POST /api/runs/<run>/items/<key>/db` with `{ "rows": [...] }` records the result.

To have them checked, ask Claude: "run the pending DB checks".

## Suggested fixes and Open PR

When Claude diagnoses a failed case and is sure of the fix, it saves it in `fixes/<id>.json` (shared, commit it): what
failed, why, how it was checked, and the change as a diff. Open the failed case in a run: a **Suggested fix** box shows the
change with:

- **Open PR**: creates a new branch from `origin/<base>` in a throwaway git worktree (your checkout is not touched),
  applies the diff, commits, pushes and opens a **draft** PR with your own `gh` login. Product fixes need a Jira key;
  the PR title and body carry it with the risk and rollback note. It never pushes to main/dev/qa/release branches.
- **Apply here**: for fixes to this hub (cases, runner) only: applies the diff to this folder, then re-run the test.

Product fixes go to the Way repo folders next to this hub (`SR_REPOS_DIR`, default the parent folder, e.g.
`C:\service\ms-orders`). Hub fixes need `SR_HUB_REPO_DIR` (a git clone of the hub's GitHub repo) for Open PR.
The buttons work only when the hub listens on localhost. A diff holding a value from `.env`, a key or a token, or touching
`.env` or `.git/`, is refused.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `4700` | Listen address. Keep it on localhost unless it sits behind SSO |
| `API_CONCURRENCY` | `8` | API/App executions at once |
| `WEB_CONCURRENCY` | `1` | browser cases run 3× this at once |
| `SR_TOKEN_<ENV>_<ROLE>` | none | **Secret.** QA bearer token per environment and role (`consumer`, `admin`). Cases needing one are skipped without it |
| `SR_HTTP_USER_<ENV>` / `SR_HTTP_PASSWORD_<ENV>` | none | **Secret.** nginx Basic auth in front of the newdev/newqa/newstg web sites, for browser cases |
| `SR_TEST_PASSWORD` (any `SR_TEST_*`) | none | **Secret.** Test-account password that `"secret"` steps type on newdev |
| `REQUEST_TIMEOUT_MS` | 30 s | Per call |

`config/environments.json` holds the environment hosts;
`config/clients.json` holds the headers each platform sends. **Before trusting iOS/Android-specific results, check
the `ios` / `android` headers against a real request from the app.** They are placeholders today.

## Security (SOC2)

- No secrets in code or case files. Tokens and Basic-auth credentials come only from the process environment
  (`.env` locally; Vault / the CI secret store on a shared host). The case validator refuses `Authorization`
  headers and anything that looks like a JWT.
- Stored results are redacted: auth headers, password/token/card fields, and customer fields (email, phone, names).
  Child-script logs have token values removed.
- `prod` is read-only and anonymous only: only GET/HEAD, or POSTs marked `"safe": true`, and no token is ever sent.
- The server binds to 127.0.0.1, sends CSP / nosniff / frame-deny headers, and refuses cross-origin writes. It has
  **no login of its own**: to share it with the team, host it behind SSO (oauth2-proxy or Cloudflare Access).
  It reads the user from `X-Forwarded-User` for "run by".

## Adding cases from Excel

Test cases → **＋ New case** → **Upload test cases from Excel**. Download the template there: it has the columns, a working
web, app and API example, and a "How to fill" sheet. One row per step; rows with the same `case_id` are one case.
The hub shows each case with its errors before anything is saved; an existing `case_id` is replaced. `.xlsx` and `.csv`
up to 5 MB, first sheet only. Passwords, tokens and card numbers are refused in the sheet: put an `SR_TEST_*` name from
`.env` in the `secret` column instead. Code: `src/xlsx.js` (reader/writer, no dependencies), `src/import-cases.js`.

A **manual test-case sheet** (for example a TestRail export with Case ID, Sub-folder, Title, Preconditions, Steps and
Expected result) can be uploaded the same way. Its cases are saved as `"type": "manual"` in one suite per sub-folder and
listed under **Not automated yet**. They are never run. Each one is replaced by an automated case with the same id once it
is built; uploading the sheet again updates manual cases but never overwrites an automated one.

## Results in Google Sheets

After every run the hub writes each case's outcome into the team's test-case sheet, on the row whose **Case ID**
matches the case's `testCaseId` (e.g. `C37280`). Columns it fills, added at the end of the header row if missing:

| Column | Value |
|---|---|
| Result | Pass / Fail / Error / Blocked (skipped), per platform when they differ |
| Trace ID | Trace / request id of the failed API call(s), to look up in the logs (empty on Pass) |
| Root cause | The failing step and its message (empty on Pass) |
| Last run | When, which environment and which run |

Only automated cases that carry a `testCaseId` are written; manual ones are never run. **⇪ Sheet** on a run's page
writes it again (e.g. after fixing the setup). A sheet problem never fails the run; the run page says what went wrong.

One-time setup (needs a Google Cloud admin; track it on a Jira ticket):

1. Create a service account in the team's Google Cloud project, enable the **Google Sheets API**, and create a JSON key.
2. Share the sheet with the service account's email (`…@….iam.gserviceaccount.com`) as **Editor**. Nothing else.
3. Store the key in the team password manager. Each person saves it **outside this folder** and sets
   `GOOGLE_SA_KEY_FILE` to its path, plus `SR_RESULTS_SHEET_ID` and `SR_RESULTS_SHEET_GID` in `.env`.
4. Restart the hub. Rollback: empty `SR_RESULTS_SHEET_ID`, or remove the service account's access to the sheet.

Findings from automating the manual cases (results of trial runs, app gaps, bugs with trace ids) live in
`findings/findings.json`. `npm.cmd run findings` builds `findings/findings.xlsx` from it (Case ID, Section, Case,
Automation, Result, Findings, Trace ID, Last run); `npm.cmd run findings -- --sheet` also writes Result, Trace ID,
Root cause (the finding), Last run and Automation into the sheet rows with those Case IDs.

The key can edit only sheets shared with it; rotate it if it leaks. Trace ids are captured from API cases, browser
cases (response headers) and app cases when the app logs OkHttp headers.

## Team results page (claude.ai)

Results are shared on a private claude.ai page, "SR Test Hub — Team Results"
(https://claude.ai/artifact/NspPW5rB7xPaZEsc7xG6qS). Tests still run from this hub. The page shows the pass rate,
the latest result of each case, how long runs take, the run history and each step of the 25 newest runs.

To refresh it after a run:

1. `npm run export-dashboard` writes `data/dashboard/results.json` and `data/dashboard/steps.json`.
   It leaves out SQL, request URLs and screenshots, and it scrubs messages of known secrets.
2. Ask Claude: "update the team results page". Claude uploads both files and points the page at them.

Anyone who can open the page can read both files in full, so share the page only inside Way.

## Hosting the hub for the team (production-impacting: needs a Jira ticket)

Scope: deploy as one container (Node 22 + Chrome) on an internal host behind SSO, with `data/` on a persistent
volume, tokens from Vault. Risk: low (reads newqa/staging).
Rollback: stop the container; nothing else depends on it. Validation: run the `smoke` tag and compare with a local run.
Monitoring: container health check on `/api/meta`, alert on restarts, keep `data/` backed up daily.
Docs: add a Confluence page (how to add cases, what each outcome means) and link it from the SR runbook.
