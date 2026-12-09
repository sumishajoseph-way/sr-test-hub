# SR Test Hub — notes for Claude

Local test hub for the Way service rewrite: runs web (desktop Chrome), Android app (real phone over adb) and API test
cases against newdev / newqa and shows the results at http://localhost:4700. Node 22+, one dependency (playwright-core),
no build step. See README.md for how cases work.

## "Set this up for me"

1. Run `node setup.mjs` from this folder. It checks Node and Chrome, runs `npm install`, creates `.env` from
   `.env.example`, finds adb and the phone (sets `ANDROID_SERIAL`), and lists what is left. Rerunning is safe.
2. If it says logins are empty, ask the user to paste them into `.env` themselves from the team password manager:
   `SR_HTTP_USER_NEWDEV`, `SR_HTTP_PASSWORD_NEWDEV`, `SR_TEST_PASSWORD` (and the `_NEWQA` pair for newqa).
   Never ask for the values in chat, never type them yourself, never print `.env`.
3. Start the hub in a terminal tab the user can see: `node --env-file-if-exists=.env src/server.js`
   (on Windows use `npm.cmd`, not `npm`: plain `npm` fails under the default PowerShell script policy).
4. Open http://localhost:4700, pick **newdev** and run the `parking-checkout` suite to confirm it works.

Optional: results to the team Google Sheet need `SR_RESULTS_SHEET_ID`, `SR_RESULTS_SHEET_GID` and `GOOGLE_SA_KEY_FILE`
(a key file path outside this folder, from the password manager). See README "Results in Google Sheets".
Automated cases written from the manual sheet keep its `testCaseId` so their row in the sheet is updated.

## Rules

- Secrets live only in `.env` (git-ignored). Cases reference them with `"secret": "SR_TEST_*"`; never write values into
  case files, results or messages.
- Cases with `"pays": true` pay with the sandbox test card. Start paying runs only when the user asks; they never run on prod.
- The database checks are read-only SELECTs.
- Suggested fixes: when you diagnose a failed case and are sure of the fix (reproduced, and checked on a copy where you
  can), write `fixes/<id>.json` (see README "Suggested fixes and Open PR") so the hub shows it with Open PR. Never
  open the PR or apply the fix yourself: the user clicks. Not sure? Record it in `findings/findings.json` instead.
- `data/` (run history, screenshots) is per person and git-ignored. `cases/` is shared: commit case changes.
