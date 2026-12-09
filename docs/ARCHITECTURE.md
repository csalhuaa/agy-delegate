# Architecture and design decisions

## Components

| Piece | File |
|---|---|
| Command-line interface, human output (`stats`, `quota`, `sessions`, `doctor`, `init`, `skill`, `prune`) | `src/cli.mjs` |
| A delegation turn: locks, pre-checks, model selection, classification, ledger | `src/delegate.mjs` |
| agy process, timeout and cancellation (whole process tree), log and stream parsers, redaction | `src/agy.mjs` |
| Direct isolation: git trees with a temporary index, per-turn diff and revert | `src/tree.mjs` |
| Copy isolation: disposable copy of the repository, fingerprints of the original | `src/snapshot.mjs` |
| Prompt, report extraction, verification, compact report | `src/report.mjs` |
| Session settings (native modes plus credential deny rules) | `src/permissions.mjs`, `config/profiles.json` |
| Models, quota, task kinds | `src/models.mjs`, `config/models.json` |
| Plan discovery for `init` | `src/discover.mjs` |
| Per-repository settings | `src/repoconfig.mjs` |
| Sessions, locks, ledger | `src/store.mjs` |
| Agent instructions | `skills/agy-delegate/SKILL.md`, `instructions/agy-delegate.md` |

## Decisions

**Direct isolation by default: same repository, same environment.** Gemini works at the git root of the project
with its dependencies, `.env`, local configuration and services, as in normal Antigravity use. It runs in Auto
mode with `toolPermission: request-review` and the terminal sandbox: it edits and runs tests or scripts without
asking; destructive actions or paths outside the project require approval, which is denied when headless and
ends the turn.

**Sequential work.** A per-repository lock prevents two agy turns (or `verify`/`revert`) on the same repository
at once, also across sessions. The calling agent must not edit that repository while Gemini works (a rule in the
skill). Changes made between turns by the agent or by you are not attributed to Gemini, and the next `continue`
tells Gemini which files changed.

**Recording each turn without touching your git state.** Before and after the turn the working tree is
snapshotted: copy of `.git/index` → temporary index → `git add -A` → `git write-tree`. This captures tracked and
new non-ignored files and deletions; it never touches your index, HEAD, branches, stash or uncommitted work (only
loose objects are added, which `git gc` cleans). The diff between the two snapshots is exactly what the turn
changed, even with pre-existing uncommitted changes. Tested with repositories without commits, merges in
conflict, detached HEAD, names with spaces and accents, partially staged files and `autocrlf=true`.

**Safe revert.** `revert RUN_ID` restores the turn's files only if they are still exactly as the turn left them.
If any changed afterwards, nothing is touched and the conflict is reported. Original bytes are restored when they
can be known (line endings); revert data is saved with the run, so it survives `git gc`.

**Copy isolation (`--isolation copy`) as an alternative.** A disposable copy without secrets or ignored files;
changes reach the original as a patch. Useful for parallel work or directories without git.

**One extra rule only:** deny *reading* credential stores in your home directory, because Auto reads outside the
workspace without asking. Project files, including `.env`, are not blocked. Plus `trustedWorkspaces` = the
repository and `useG1Credits: false` (no paid credits).

**Claims are not evidence.** Findings need a verbatim quote that is checked in the file. Changes come from git.
Commands and tests are matched with the tool calls agy executed; only finished calls with a real exit code count
(`observed`, `exit_mismatch`, `no_exit`, `started_only`, `failed_in_agy`, `not_observed`).

**Verdicts.** Write turns are only `corroborated` when passing tests were observed (the bridge's own verify, or a
test run in agy's stream with exit 0); otherwise they are `unverified`, which tells the agent to review and test
before accepting. This came from usage data: most write turns had been accepted on a "partial" verdict without
tests, and rework concentrated there.

**Opt-in auto-verify.** `.agy-delegate.json` can run the project's tests natively right after each write turn.
It is opt-in per repository because it runs unreviewed code outside the sandbox; the settings are read before the
turn, and a turn that modifies that file never triggers it.

**Exact conversations.** `continue` resumes only the session's conversation ID after checking that it exists, and
the log must confirm agy used that ID; it is never silently replaced. A conversation belongs to one session.

**Confirmed model.** Without evidence in the log of a Gemini model from the expected quota group over the
subscription route, the run is `model_unverified` (exit 8). The actual variant is recorded and `stats` groups by
it.

**Plan-adaptive policy.** Tiers list candidate patterns (`gemini-*-neon-high`; `*` is the version and the highest
wins). `init` resolves them against `agy models`, maps families to the quota groups `/usage` reports, borrows a
neighbouring tier when one has no candidate, and writes the result to the user config with `$replace`, so later
package updates do not mix old and new tier definitions.

**Quota.** Before each turn, `/usage` (free) is checked; below the thresholds (weekly 10 %, 5-hour 5 %) the turn
is blocked (exit 9) before anything is created. If `/usage` fails or does not report the selected group, the turn
is blocked too. The group is never switched silently. After the turn, usage is read again and the ledger stores
the measured consumption (approximate: it includes any concurrent use of the account).

## Sandbox cost and caveats

Measured with the same commands: about 5-8 s per command inside agy's sandbox versus under 1 s natively, of which
1-1.5 s is agy's own safety reviewer (active with or without the sandbox). The sandbox also appears to block
writes to git-ignored paths (`node_modules`, `dist`, caches), so builds and installs are better run by the
calling agent or by `verify`, natively. The prompt asks Gemini to report such blocks instead of retrying.

`sandbox.enabled: false` (or `AGY_DELEGATE_SANDBOX=0`) alone does **not** remove the isolation. Measured with agy
1.5.21 (a local HTTP server and a `fetch` to it on 127.0.0.1): with `toolPermission: request-review` the connection
fails with `EACCES` with the sandbox off, with or without Auto mode; only `toolPermission: always-proceed` with the
sandbox off runs commands natively (local connections, git-ignored paths and full speed work). That combination
also removes agy's command reviewer: commands run unreviewed with your user's access to the machine, exactly as in
your own `always-proceed` use of agy. The default stays isolated; `terminalIsolated()` decides whether Gemini gets
the sandbox warning and the report says which case applied.

**Command guard.** agy ignores `permissions.deny` `command(...)` rules with `always-proceed` (measured: a denied
`git log` still ran). A `PreToolUse` hook answering `{"decision":"deny"}` blocks the call in any mode, so
`src/guard.mjs` is installed once in agy's shared `~/.gemini/config/hooks.json`. Because that file also applies to
the user's own agy sessions, the hook does nothing unless `AGY_DELEGATE_GUARD` is set: the bridge sets it, for its
own agy process only, to the turn's rules file (rules from `profiles.json` plus the workspace and home paths). A
denied call is logged next to the rules and shown in the report; missing rules fail closed. Two checks are code
rather than patterns: deletes are resolved against the workspace (outside, the root itself, `.git`, or an
unresolvable variable are denied), and credential paths are matched only under the home directory, so a project's
`.npmrc` stays readable.

Bridge overhead per turn: two tree snapshots (0.4-0.6 s each on a 5,000-file repository) and one `/usage` query
(~5 s; the post-turn answer is reused as the next pre-turn check for 10 minutes).

## Discarded approaches

- **A custom allow-list of commands**: replaced by native Auto mode, which lets Gemini run tests and scripts
  inside the sandbox instead of only reading.
- **`strict` permission mode**: when headless it cancels the turn on any unlisted command.
- **A separate lightweight agy profile**: saved tokens on the first call but split the history and prevented
  resuming your own conversations.
- **Copy isolation by default**: required reinstalling or linking dependencies, lost `.env` and local config and
  added a patch-apply step. Kept as `--isolation copy`.
- **git worktrees for parallelism**: same dependency problems as the copy, which already covers the case.
- **An MCP server**: possible later; a shell CLI works with any agent today and keeps the agent's context small.

## Known limits

- Auto can read outside the workspace (except denied paths), e.g. other projects; the bridge flags every external
  path used.
- If the agent or you edit the repository *while* Gemini works, those edits appear in the turn's diff.
- Changes to git-ignored files and inside submodules are not recorded; `revert` cannot restore ignored files.
- Redaction covers common names and formats, not every possible secret.
- agy's log and stream formats are internal. The parsers are covered by fixtures from real runs; `doctor` warns
  on untested agy versions.
