# AGENTS.md

Instructions for AI coding agents working in the **Far Beyond the Sun** world
repository.

## Project overview

This is the central repository of the Far Beyond the Sun universe - an MMORPG
world - with the setting docs, the concept registry and the MMORPG code built in
it. When one exists, a game lives under `games/<slug>/` as an independent
deployable package with its own `AGENTS.md`, `README.md` and test suite; a
prototype lives under `prototypes/<slug>/` and may import the engine but never a
game. Neither directory exists yet.

The current workspaces are `engine/` (pure simulation and wire contracts),
`platform/opengame/` (the OpenGame adapter), `apps/server/` (the authoritative
rooms: hub and field) and `apps/client/` (the Three.js OpenGame build). Chip
War is developed outside this repository.

## Choosing work

Read `docs/STATUS.md` and follow its links to the relevant concept, report
and decision records. Treat proposed decisions as design work until accepted.
For a new feature, identify the player outcome and the evidence that would
justify it. For a fix, reproduce the failure and add a regression test when
feasible. Keep unrelated fixes and refactors in separate PRs.

## OpenGame agent skills

Vendored OpenGame skills live in `.agents/skills/` (Codex), `.opencode/skills/`,
`.cursor/rules/` and `.claude/skills/` — installed by
`opengame skills add . --agent opencode,cursor,claude,codex --skill <names>`.
Start from `opengame-router` and read only the specialists that apply to the
next change. Do not edit vendored copies; refresh them with
`opengame skills add . --replace` (they are excluded from Prettier for this
reason). Add a specialist the same way when a new kind of work starts.

## Concept-first rule

A new game or mode starts as a concept document in `docs/concepts/` using the
template and gates in `docs/concepts/README.md`. Do not write production code
for an idea that has not passed the concept gate. Prototypes may import the
shared engine but never a game.

## Architecture rules

- Each game is self-contained under `games/<slug>/`: its own `package.json`,
  `opengame.json`, source, tests and docs.
- A shared engine (`engine/`) must stay pure: no Three.js, no OpenGame SDK, no
  DOM, no `window`, no wall clock, no `Math.random`. It may never import from an
  app, a prototype or a game.
- Only `apps/client/` may import `three`; only `platform/opengame/` may touch the
  OpenGame runtime. Keep those at the edges so a renderer or host can be
  replaced without touching the simulation.
- Do not edit another game's files for a game-specific change.
- Keep the world docs in `docs/world/` (canon authority: `docs/world/STORY.md`),
  the concept registry in `docs/concepts/`, architecture in
  `docs/architecture/` and decisions in `docs/decisions/` (read the relevant
  ADR before changing a boundary); `docs/README.md` maps the layers. Do not
  duplicate a game's implementation docs there.

## Checks by change

Choose the checks that match the change. Run the repository checks below
before handing off, and explain any gaps.

- **Simulation.** The server decides outcomes. Clients send intent and may
  predict local movement. Compare snapshots from the same initial state and
  inputs on the base and head revisions. For intentional changes to replayed
  state, bump `SIM_VERSION` and test rejection of the old simulation tag.
  If the difference is unintended, fix the divergence before adding features.
  Bump `LOG_VERSION` for incompatible log or checkpoint format changes.
  Run `npm run test:replay -w @far-beyond-the-sun/server`.
- **Wire protocol.** Update `engine/src/protocol.ts`, both endpoints,
  validation tests and server docs together. Bump `PROTOCOL_VERSION` for
  incompatible changes and test a mismatched client. Refer to the constant
  in examples.
- **Persistence.** Keep one writer per SQLite file. For lock changes, test
  competing processes and assert that only one can own the store at a time.
  For progression changes, test retries and restart with a temporary
  `DATA_FILE`. Check for duplicate rewards and lost progress. Keep tokens
  out of logs, URLs and test artifacts.
- **Client and host.** Check the offline first frame. For multiplayer changes,
  use isolated browser profiles and exercise join, activity, return and
  reconnect. Report any paths you could only check headlessly.
- **Capacity.** Record the revision, host, workload, duration and storage mode.
  Separate room CPU time from live tick wall time, event loop delay, outbound
  bytes and storage latency. Reproduce the bottleneck before changing room
  limits, storage or shard boundaries. Document a boundary change in an ADR.

## Commands

Requires Node 24 (`.nvmrc`).

Local commands:

```bash
npm ci             # clean install from the lockfile on a fresh checkout
npm run check     # typecheck, build, tests, format, timeline and character-sheet checks
npm test           # every workspace's tests + timeline and character-sheet suites
npm run build      # every workspace's build
npm run typecheck
npm run format:check
npm run timeline:check && node scripts/timeline.mjs render --check
npm run character-sheet:check
git diff --check   # before staging, including Markdown ignored by Prettier
npm run dev        # Three.js client (Vite)
npm run dev:server # authoritative world server
```

CI (GitHub Actions) runs: `ci.yml` -- `npm ci`, build, typecheck, tests, the
timeline check and render check, the character-sheet check, and actionlint;
`format.yml` -- `npm run format:check`; `codeql.yml` -- CodeQL for
JavaScript/TypeScript; `labeler.yml` -- PR path labels. The dev servers are
local only.

`npm test` also covers the replay suite; a single workspace runs with
`npm test -w <workspace>` (e.g. `npm test -w @far-beyond-the-sun/server`).
Per game, run from `games/<slug>/` once one exists: `npm run dev`, `npm test`,
`npm run build` (a game may also define `simulate` for headless runs).

## Tracking

`docs/concepts/`, `docs/reports/` and `docs/STATUS.md` are the source of truth;
GitHub issues, milestones and boards are pointers, never copies. The process
details live in `CONTRIBUTING.md`.

- Keep measured values in `docs/reports/` with their method and environment.
  Use stage labels and links in `docs/STATUS.md`. Separate automated evidence
  from human playtests. When measuring a voluntary action, share the scoring
  criteria with the observer only.
- Open an issue only for work that has no document yet (a verified defect, a
  one-line chore): one concern, one paragraph plus a link, closed by
  `Closes #N` in the resolving PR.
- When opening a PR, start from `.github/PULL_REQUEST_TEMPLATE.md` (via the web
  UI or `gh pr create -T`): a content or design change includes a short
  sketch, a code-only change deletes that section.
- Never restate a concept, a metric or a gate position in an issue, milestone
  or board card. Do not create a Projects board; `docs/STATUS.md` is the board.
- Stack PRs only for genuinely dependent layers, at most three, each reviewable
  on its own and merged bottom-up. Never stack a docs gate with code.

## Review before merge

Require green CI before merging. A bot may report a blocker in the PR
conversation even when checks pass and GitHub shows no unresolved threads.

- Read reviews, conversation comments and inline comments. Verify which
  commit each reviewer or bot evaluated. With the PR number in `PR`, run
  these commands from the checkout or inspect the same information on GitHub.

  ```bash
  gh pr view "$PR" --json headRefOid,reviewDecision
  gh api --paginate "repos/{owner}/{repo}/pulls/$PR/reviews"
  gh api --paginate "repos/{owner}/{repo}/issues/$PR/comments"
  gh api --paginate "repos/{owner}/{repo}/pulls/$PR/comments"
  ```

- Account for every finding in the PR. Link the fix and its test or reply
  with the evidence that refutes it. After a push, request review again and
  verify the new head before merging.
- If no reviewer is present at all, run an independent review before merging
  (Greptile CLI when it is signed in, otherwise a fresh-context review subagent
  over `git diff <base> <head>`) and record its verdict in the PR.
- Never merge with unresolved threads, a stale review, or unread bot output.

## Repo conventions

- Branches and commit messages follow `CONTRIBUTING.md` (`feat/ fix/ docs/
  chore/ refactor/ test/`; `type(scope): summary`, imperative, ≤72 chars). Do
  not commit unless asked.
- Report honestly: state what was tested, what failed and what was skipped.
  Never claim a measurement you did not take.
- Keep changes minimal and aligned with the existing style. Run the available
  linters, formatters and tests before declaring work complete.
- Never commit secrets or `.env` files.
