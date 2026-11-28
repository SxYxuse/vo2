VO2 is a personal training companion: it copies an athlete's Strava activities, scores fitness and form, and plans each training week day by day toward the athlete's goals.

Keep it simple. Solve the real constraint with the smallest change that makes the behavior obvious, and fight scope creep. These are good defaults, not hard rules: the developer's instructions override anything here.

## Product constraints

VO2 is a PWA first, installed to the athlete's home screen and used on a phone far more than a desktop. Design and build for that:

- **PWA first:** every change should work as an installed standalone app (`public/manifest.webmanifest`, touch icons, offline-tolerant behavior). Don't add anything that assumes a browser tab, a URL bar, or a desktop-only window.
- **Mobile first:** lay out for a narrow viewport first and scale up. Touch targets, safe-area insets, and thumb reach matter more than hover states or dense tables. A touch target is at least 44px: `size-[2.75rem]` or `min-h-[2.75rem]`. `size-11` is only 42px here, because `--spacing` is 0.24rem.
- Prefer solutions that keep working when the app is backgrounded, resumed, or briefly offline.

## Hit every surface

The most common defect is a change that works on the path you tested and is missing everywhere else. Before calling work done, walk this list and say which entries applied:

- **Viewports.** Phone and desktop lay out differently (the calendar shows one training week on phones, four on desktop).
- **Installed PWA.** Standalone mode, safe areas, pull-to-refresh, and resuming after the app was backgrounded.
- **Athlete states.** Signed out, mid-onboarding, never synced, sync paused on rate limits, and fully synced.
- **Sport groups.** Rides, runs, and other sports each get a decision, even if it is "not shown here" (ADR 0007). When adding a sport, grep for `PLAN_SPORTS`, `"ride"`, and "rides and runs" to find code and text that assume only rides and runs.
- **Existing data.** Athletes and rows from before this change: an athlete who finished onboarding without the new field, and what the server accepts when they clear it.
- **Offline copy.** A new query that a screen reads goes into `OFFLINE_QUERY_KEYS` (`src/integrations/tanstack-query/offline-copy.ts`), or the installed app shows nothing for it offline.
- **Glossary.** UI text uses `GLOSSARY.md` terms, never a phrase it lists under _Avoid_ (`scripts/glossary-terms.test.ts` checks multi-word and hyphenated phrases in `.tsx` files).
- **Athlete deletion.** A new per-athlete table references `user.id` with `onDelete: "cascade"` so deleting an athlete removes it (`src/db/schema.test.ts` checks).
- **Mock Strava.** A newly used Strava endpoint or field also gets implemented in `src/integrations/strava/mock-server.ts`.
- **Reverse states.** A way in needs a way out and a way to see it.

## Dev server

1. `vp run db:up`, then `vp run dev:mock`. Always use the mock: you have no access to strava.com.
2. The port is `PORT` in this checkout's `.env` (3090 in the main checkout). The dev server binds it strictly and fails if it is taken, because `BETTER_AUTH_URL` names the same port.
3. `vp run dev:seed` replaces the mock athlete with a signed-in, synced, onboarded one and prints a storageState file and a sign-in URL for your browser. Its flags, listed atop `scripts/dev-seed.ts`, seed years of history, unsynced recent streams, or a never-synced or mid-onboarding athlete. A script that taps the app waits for `body[data-hydrated]` first: taps before hydration are lost.
4. Stop the server you started by the PID you captured when starting it. Other worktrees run their own dev servers on this machine, so never kill by name or pattern. `vp run` does not pass the signal on: if the port still answers, stop the process `ss -ltnp` shows on your `PORT`.
5. To check production-only behavior, such as the service worker, `vp run start:mock` builds and serves a production build against the mock on the same port. Stop it as soon as you are done: other worktrees share this machine's memory.

**Prod, staging, previews, their databases or logs, or a dev link for the developer:** read [`docs/agents/production.md`](docs/agents/production.md) first. Those environments run on this machine and are read-only without the developer's confirmation.

## Worktrees

Worktrees run in parallel: each gets its own dev port and database, and nothing outside the repo blocks it (mock Strava needs no callback URL, and a real Strava app allows any port on `localhost`).

- **Each worktree gets**, from the setup hook (`vp run db:setup`, run by `t3.json` on creation): `.env` copied once from the main checkout's, then its own `PORT` and `BETTER_AUTH_URL` (from 3100 to 3999) and its own `vo2_wt_*` database, migrated. Rerunning setup keeps both. The database stays empty until **Sync from Strava**.
- **Shared:** one Postgres server, compose project `vo2`, on host port 55432 (`VO2_PG_PORT`), not 5432, which other projects on this machine use. `vp run db:up` runs Compose from the main checkout's folder, so a branch's `docker-compose.yml` never recreates it. The main checkout uses database `vo2`.
- **`vp run dev` and `dev:mock` check first** (`scripts/dev-guard.ts`) and refuse a checkout that isn't set up, a worktree whose `DATABASE_URL` (the shell's wins over `.env`) isn't its own, and a `PORT` another process holds, naming its PID and folder.
- **Never** point a worktree at database `vo2` or migrate `vo2` from one, run `docker compose` or `vp run db:down` from a worktree (it stops the server for every checkout), or kill dev servers by name.
- **Recover:** if setup or sign-in fails, run `vp run doctor` first. A failed install: rerun `bun install --frozen-lockfile`, then `vp run db:setup`. A bad `.env`: delete it and rerun `vp run db:setup`, since setup keeps an existing one. A worktree created before the hook still shares `vo2` until `bun scripts/worktree-setup.ts --isolate`. `vp run db:reset` drops and rebuilds this worktree's database. `vp run db:prune` drops `vo2_wt_*` databases whose worktree is gone (`--dry-run` lists them).

## Generated files

Regenerate these, rather than editing them by hand:

- `src/routeTree.gen.ts`: written by `vp dev` and `vp build`; commit what they write. CI fails when it differs from the build's.
- `src/integrations/strava/strava.types.ts`: `vp run generate:strava-sdk` from `openapi.json`.

## Verifying

- Prove behavior end to end first: a feature is done when a journey or screen shows it, not when its functions pass.
- Vitest holds guards (tests that hold a rule over the whole repository: every athlete table cascades on delete, ADR numbers are unique, mock Strava stays off in production) and tests of a module's behavior through its public interface, where an end-to-end run is too slow or can't reach the case (the weekly budget, a parser, a date rule). Write them test-first, and avoid the `tdd` skill's anti-patterns:
  - **Coupled to the implementation:** mocking internal collaborators, testing private helpers, or checking through a side channel such as the database instead of the interface. If a refactor that keeps the behavior breaks the test, it is coupled.
  - **Tautological:** computing the expected value the way the code does, so the test can never disagree with it. Take expected values from the spec, a worked example, or a known-good literal.
  - **All tests first:** writing every test before any code. Go one test, then just enough code to pass it, then the next.
- Changes to coach-plan rules, budget or paces must pass the property guard (`src/services/coach-plan-rules.property.test.ts`); extend its generators when you add an input.
- Open the app in a browser to verify only when the developer asks for it.
- **Before every commit,** run `vp run gate` and fix what it reports; `vp check --fix` fixes formatting and simple lint issues. The gate runs `vp check` (format, lint, types), Knip (unused files and dependencies), jscpd (duplication over 1%), `bun audit` (high advisories), and the guard tests. CI runs the same steps plus the end-to-end suite on every pull request. Lighthouse (`vp run lighthouse`, on the sign-in page and the calendar, week, and activity screens) runs on main once a day and before each release (`.github/workflows/lighthouse.yml`).
- **Before a pull request that changes what the athlete sees or does,** run `vp run e2e` (needs Docker and `vp run db:up`). It drives a production build against mock Strava, at phone and desktop size, and compares a screenshot of every screen; the `webkit` project also screenshots every screen in WebKit at iPhone size.
  - The full suite takes about ten minutes, longer than a foreground command may run. Run it in the background and wait for it to finish before ending your turn.
  - Pass Playwright arguments straight on: `vp run e2e -g "plan view" --project=phone` runs one test at one size. Use these scripts, never `npx playwright`.
  - Builds, e2e, and Lighthouse take a machine-wide lock (`scripts/heavy.ts`), so a run may first wait for another worktree's. Each run also removes what a killed run of this checkout left on its ports.
  - A screenshot diff you did not intend is a bug. For an intended one, run `vp run e2e:update -g "<test>"` for the tests whose screens you changed; it rewrites their screenshots even when the change is under the diff tolerance, as a one-line text change is. A new screen fails its first run until then. Commit the new images in `e2e/screenshots/`, so the reviewer sees before and after in the pull request. Do not run the full suite again just to confirm the update.
  - A new screen gets a line in `e2e/screens.spec.ts`; a new flow, or a way out of one, gets a journey in `e2e/`.
- **Layout and touch fixes need iPhone evidence.** Athletes mostly use the installed app on an iPhone, and fixes that worked in Chromium have stayed broken there.
  - Reproduce a visual bug in WebKit, or ask the developer for a screen recording, before fixing it. The `webkit` project runs only `e2e/screens.spec.ts`: `vp run e2e -g "<screen>" --project=webkit`, after adding the screen or state there if it is missing.
  - A Chromium screenshot doesn't prove a layout fix. Check it in WebKit or on a preview.
  - Touch gestures use touch events, as `src/components/pull-to-refresh.tsx` does. A desktop click test doesn't prove a swipe works.

## Pull requests and commits

- Diff, review, and rebase against `origin/main`, never a local `main`. Run `git fetch --tags origin` before reading tags or history; the setup hook fetches whenever it runs (at worktree creation and on `vp run db:setup`).
- Branch from `origin/main`. Before merging, rebase onto `origin/main` if it moved (no merge commits from main into a branch), then merge the PR with `gh pr merge --merge`. This is what main's history has done since late October.
- After a rebase or pull, run `bun install` before the gate.
- Before pushing follow-up work, check `gh pr view --json state`. If the PR is merged, branch fresh from `origin/main` and open a new PR.

Commits and PR titles use Conventional Commits in plain language: `fix(calendar): keep the week when returning from an activity`.

Add the `preview` label in its own step after the PR exists, never with `gh pr create --label`. See `.agents/skills/preview-deploy/SKILL.md`.

## Documentation

Most code changes need no documentation change; agents can read the code.

- **ADRs** (`docs/adr/`) record a decision and its reasons. When a decision changes, write a new ADR that supersedes the old one (as 0011 did for field tests). Add a "Superseded by" line to the old one. Pick the ADR number with `bun scripts/next-adr.ts` just before opening the pull request; if main takes it first, `bun scripts/renumber-adr.ts <old> <new>` renames yours and your citations of it. The guard tests fail on a citation of a missing ADR or a missing "Superseded by".
- **`GLOSSARY.md`** defines shared vocabulary; it is not a feature index. See `docs/agents/domain.md`.
- **Comments** say why: a constraint, a Strava quirk, or an invariant the code can't show.

## Work artifacts

Keep plans, research notes, and scratch files outside the worktree. Track work in the GitHub issue that owns it (`SxYxuse/vo2`, via `gh`; see `docs/agents/issue-tracker.md`); the merged PR is the implementation record.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `SxYxuse/vo2`, via `gh`. See `docs/agents/issue-tracker.md`.

### Labels

The eight default labels (`ready-for-agent`, `in-progress`, `in-review`, `wayfinder:*`), each named after its role. See `docs/agents/labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
