# agy-delegate

Let your coding agent (Claude Code, Codex, or any agent with a shell) hand real engineering work to **Gemini
through [Antigravity CLI](https://antigravity.google) (`agy`)**, in the same repository, and get back a
report it can trust.

Your agent's quota is the scarce resource; an Antigravity subscription often has quota to spare. `agy-delegate`
lets the agent delegate investigations, debugging, implementations, test writing and independent reviews to
Gemini, and then **checks what Gemini claims** before the agent relies on it:

- **Findings** must quote the file they cite; quotes are checked against the file.
- **Changes** come from a real git diff of the turn, not from Gemini's description.
- **Commands and tests** are cross-checked with the tool calls agy actually ran and their real exit codes.
- **Every turn is a diff** you can inspect and **revert** safely, even with uncommitted work in the repo.
- **Quota guards** read `agy /usage` before each turn (free) and never switch model groups silently.

Zero runtime dependencies. Node.js 22+. MIT licensed.

```
agent ──(shell)──> agy-delegate start ──> agy -p … (Auto mode, sandboxed terminal, credential paths denied)
                         │                    │
                         │   agy log ──> live guards: effective permissions, model and quota group,
                         │               conversation, workspace
                         │   stream ──> structured report + tool calls actually executed
                         ▼
     deterministic checks (quotes in files, git diff, observed commands, optional local verify)
                         ▼
     compact report on stdout + details on demand + local ledger for stats
```

## Install

Requirements: Node.js 22+, git, and [Antigravity CLI](https://antigravity.google) installed and signed in
(`agy` on your PATH).

```bash
npm install -g agy-delegate
agy-delegate setup
```

`setup` does everything in one step, uses no quota and can be re-run safely:

1. `init`: reads `agy models` and `agy /usage` and writes a model policy for **your** plan. On the free plan
   (Hydrogen + Flash) Hydrogen takes the standard and deep tiers. On plans with Helium (half Neon's price per
   token), Helium takes light and standard and Neon strong and deep. Carbon, which costs more than Neon, is never picked.
2. `skill install --instructions` for every agent found on the machine (Claude Code, Codex): the skill plus a
   short "delegate by default" rule in its global instructions (`--no-instructions` to skip the rule).
3. `doctor`: checks agy, models, permissions, quota and the installation.

Run `agy-delegate init` again when your plan changes or new models ship; `doctor` tells you when a tier is no
longer available. Each step is also available on its own (below).

### Agents

| Agent | Command | What it installs |
|---|---|---|
| Claude Code | `agy-delegate skill install` | `~/.claude/skills/agy-delegate` |
| Codex | `agy-delegate skill install --agent codex` | `~/.agents/skills/agy-delegate` (a copy in the deprecated `~/.codex/skills` is moved) |
| Both | `agy-delegate skill install --agent all` | both of the above |

Add `--instructions` to also add a short "delegate by default" rule to the agent's global instructions (an
`@import` line in `~/.claude/CLAUDE.md`, or a delimited block in `~/.codex/AGENTS.md`). Without it, the agent
decides from the skill description alone, which in practice delegates less often. `skill uninstall` removes
exactly what install added and nothing else.

**Per project (for teams).** `agy-delegate setup --project` (or `skill install --project`, both with an optional
`--repo DIR`, default the current directory) puts the skill and the rule inside the repository instead:
`.claude/skills/agy-delegate` and a block in `CLAUDE.md` for Claude Code, `.agents/skills/agy-delegate` and a block
in `AGENTS.md` for Codex. Commit them and everyone who clones the repository gets the skill; each person still needs
the CLI (`npm i -g agy-delegate`) and agy signed in. The model policy stays personal, since it depends on each
person's plan.

Claude Code users can also install the skill as a plugin (the CLI above is still required):

```
/plugin marketplace add csalhuaa/agy-delegate
/plugin install agy-delegate@agy-delegate
```

Start a new agent session after installing.

## How it is used

You normally do not run these yourself: the agent does, following the skill. They are listed here so you know
what it is doing.

```bash
# investigate (read mode is the default)
agy-delegate start --repo . --session auth-bug --kind bug-hunt --task-file - <<'EOF'
Goal: find why logins fail after a token refresh ...
EOF

# implement in the real repository; the turn is recorded as a diff
agy-delegate start --repo . --session fix-auth --kind impl --mode write --task-file brief.md
agy-delegate show <RUN_ID> --section patch     # what changed in this turn
agy-delegate verify --session fix-auth         # run the project's tests natively; failures go back to Gemini
agy-delegate continue --session fix-auth --task "Fix the failing test in auth.spec.ts"
agy-delegate revert <RUN_ID>                   # undo the turn if nobody touched those files afterwards
agy-delegate outcome <RUN_ID> --result accepted --close   # close the loop; feeds stats
```

A turn prints a compact report like this:

```
agy-delegate r20261127-091930-5ab8 · session fix-auth · conv 3c1f… (new) · turn 1
status: completed · verdict: corroborated (2/2 findings corroborated) · model: Gemini 4 Neon (High) ✓ · 812s
quota Gemini Models: before weekly 64%, 5h 88% · approx. used weekly 1.90 pp, 5h 6.80 pp
summary (agent, declared status: completed): The refresh handler reused the expired token ...
findings:
 [✓] F1 (high/high) refresh() keeps the old token after rotation — src/auth/refresh.ts:42
changes made in the repo this turn: 3 file(s) [+48 -9] → diff: … · undo: agy-delegate revert r2026…
local verify: `npm test` → exit 0 ✓ (auto)
```

### Verdicts

| Verdict | Meaning |
|---|---|
| `corroborated` | Evidence checks out; in write mode, passing tests were observed. |
| `unverified` | Clean write turn, but no passing tests yet: review the diff and run `verify`. |
| `no_findings` | Clean read turn with nothing to report (a valid result for reviews). |
| `partial` | Real problems, listed under `problems` (unsupported claims, failing tests, undeclared changes...). |
| `unsupported` | Nothing verifiable came back. |

### Task kinds and models

`--kind` picks a tier from your policy: `explore`, `bug-hunt`, `debug`, `tests`, `impl` → standard · `review` →
strong · `architecture` → deep · `logs`, `inventory`, `docs` → light. Aliases such as `implement`,
`investigate` or `audit` are normalized. Precedence: `--model` > `--tier` > kind > mode default. Each kind also
has a default timeout taken from real usage (implementation turns: median ~14 minutes). At most
`quota.maxConcurrent` turns (default 3) run at once across all sessions; a further `start`/`continue` exits
with code 6.

Every report and `agy-delegate quota` show the **quota pace**: the quota left in each window (weekly and 5-hour)
against the share of the window still ahead. `surplus` means quota that will be lost at the reset (delegate
more), `behind` means spending faster than the window lasts (delegate only large, clear tasks). It is advisory;
only `quota.minRemaining` blocks a turn.

Claude and GPT models offered through Antigravity are never used. The `argon` tier
is only used on request (`--tier argon`, `--model`). On plans where `/usage` reports it as a separate quota
group, `--allow-fallback` also lets it stand in when the main group is below its threshold; where it shares the
main group's quota (the current Google AI Pro plan), `init` merges it and there is no fallback.

### Per-repository settings: `.agy-delegate.json`

`agy-delegate repo-config [--repo DIR] [--auto-verify]` writes this file for you: it detects the test command
(`npm`/`pnpm`/`yarn`/`bun test`, pytest with the project's virtualenv, also the main checkout's one from a git
worktree, `go test`, `cargo test`), or takes `--verify "<command>"`, and keeps the keys already in the file.
`--dry-run` shows the result without writing it.

```json
{
  "verify": "npm test",
  "autoVerify": false,
  "verifyTimeoutSec": 600,
  "timeoutSec": 1500
}
```

- `verify`: default command for `agy-delegate verify`, also suggested to Gemini as the project check.
- `autoVerify` (opt-in): run `verify` natively right after every write turn that changed files, so the report
  already says whether the tests pass. This runs code Gemini just wrote **outside agy's sandbox before anyone
  reviewed it**; enable it only in repositories where that is acceptable. A turn that modifies
  `.agy-delegate.json` never triggers it.
- `timeoutSec`: default turn timeout for this repository.

**Tests that hang in the sandbox.** agy's terminal sandbox blocks loopback connections: on Windows even Python's
`socket.socketpair()` waits forever (measured with agy 1.5.18; it runs in 1 s outside the sandbox). Tests that open
local sockets or an event loop (FastAPI/Starlette `TestClient`, asyncio, local servers, browsers) therefore hang
instead of failing, whether the workspace is the main checkout or a git worktree; the turn then waits until agy stops it. Gemini is told to stop such a test and leave it to you, and when
agy stops a turn the report names the commands that never finished. For repositories with this kind of test, set
`verify` with `autoVerify: true`: the bridge then runs the suite natively right after each write turn (also after a
timeout), and Gemini is told not to wait on tests that hang (or let Gemini run them itself: see "Running
Gemini's commands natively"):

```bash
agy-delegate repo-config --auto-verify        # or: --verify "<your test command>" --auto-verify
```

## Commands for humans

```bash
agy-delegate quota       # remaining quota per group, with reset times
agy-delegate stats       # acceptance, rework, time and quota per task kind and model, with insights
agy-delegate sessions    # open sessions, history size, last activity
agy-delegate doctor      # setup check (exit 1 on failure)
agy-delegate guard install   # command guard for delegated turns (setup installs it; see below)
agy-delegate prune       # delete old run details and close sessions idle for a week (the ledger is kept)
```

All of them accept `--json`. Colours are used on a TTY only (`NO_COLOR` and `FORCE_COLOR` are honoured).
Human-facing output is available in Spanish with `AGY_DELEGATE_LANG=es`; agent-facing output is always English.

## Security model

- Gemini runs in agy's **Auto mode with `request-review`** and the **terminal sandbox**: it edits inside the
  workspace and runs commands in the sandbox; anything destructive or outside the project needs approval, which
  is denied when headless, ending the turn (fail closed). The sandbox keeps `.git` read-only, so Gemini cannot
  commit or move HEAD. This is the default; you can opt out (see "Running Gemini's commands natively").
- The only extra rule denies **reading credential stores in your home directory** (`.ssh`, `.aws`, `.gnupg`,
  `.npmrc`, cloud CLI configs, OS keychains...), per platform. Project files, including `.env`, stay readable,
  as in your normal Antigravity use.
- API-key environment variables (`GEMINI_API_KEY`, ...) are removed so agy uses your subscription; a turn is
  aborted if the log shows another model group or the paid API endpoint.
- The model is confirmed from agy's log; a turn that cannot be confirmed is `model_unverified` (exit 8).
- Secrets that look like credentials are redacted from stored reports and logs (best effort).
- A **command guard** (an agy `PreToolUse` hook) blocks destructive or outward-facing commands in delegated
  turns, in any permission mode: see "Command guard".
- Every write turn is a diff and can be reverted. `revert` refuses to touch files changed after the turn.
- `verify` runs only on the exact code the turn left, and only a command you or your agent wrote (never one
  taken from Gemini's report).

See [SECURITY.md](SECURITY.md) for limits and reporting, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for
the design decisions.

## Privacy

Everything stays on your machine: run details and the ledger live in your user state directory
(`%LOCALAPPDATA%\agy-delegate\state`, `~/Library/Application Support/agy-delegate/state`, or
`$XDG_STATE_HOME/agy-delegate`).
Nothing is sent anywhere except what agy itself sends to Google. agy's own log (`agy.log`) may contain your
account e-mail; do not share run folders without checking them.

## Configuration

| Variable | Purpose |
|---|---|
| `AGY_DELEGATE_CONFIG` | User config directory (default: `%APPDATA%\agy-delegate`, `~/Library/Application Support/agy-delegate`, `$XDG_CONFIG_HOME/agy-delegate`). Files there (`models.json`, `profiles.json`) are deep-merged over the package defaults. |
| `AGY_DELEGATE_STATE` | State directory (sessions, runs, ledger). |
| `AGY_DELEGATE_LANG` | `es` for Spanish human output. |
| `AGY_DELEGATE_SESSION_TTL_DAYS` | Days of inactivity after which an unclosed session is closed automatically (default 7, `0` disables). |
| `AGY_DELEGATE_SANDBOX` | `0` to request no terminal sandbox. Alone it does not remove the isolation: see "Running Gemini's commands natively". |
| `AGY_DELEGATE_AGY_CMD` | JSON array overriding the agy command (testing). |

Exit codes: 0 ok · 1 error · 2 usage · 3 agy (incl. `permission_denied`) · 4 timeout · 5 cancelled ·
6 busy · 7 invalid output · 8 integrity · 9 quota.

### Settings

Put only the keys you want to change in `models.json` or `profiles.json` in your config directory; they are
merged over the package defaults (`config/` in the package), and `init` keeps them (it only rewrites `groups`,
`tiers` and `fallback`).

| File · key | Default | Purpose |
|---|---|---|
| `models.json` · `quota.minRemaining` | `{ "weekly": 0.1, "5h": 0.05 }` | Below this fraction left, a turn is refused (exit 9). |
| `models.json` · `quota.maxConcurrent` | `3` | agy turns running at once across all sessions; `0` = no limit. |
| `models.json` · `quota.paceSlack` | `0.15` | How far quota left may drift from the time left before the pace reads `surplus` or `behind`. |
| `models.json` · `quota.check` | `true` | `false` delegates without reading the quota (no threshold, no pace). |
| `models.json` · `quota.cacheSec` | `600` | Seconds a `/usage` reading is reused before a turn. |
| `models.json` · `kinds` | see `config/models.json` | Tier per task kind, e.g. `{ "impl": "deep" }`. |
| `models.json` · `defaults` | `{ "read": "standard", "write": "standard" }` | Tier when no kind is given. |
| `profiles.json` · `limits.timeoutSec`, `limits.timeoutByKind` | 900 s; per kind | Turn timeout (`--timeout` and the repository's `timeoutSec` take precedence). |
| `profiles.json` · `limits.maxTurnsPerSession`, `limits.maxConsecutiveBad` | `12`, `2` | Safety caps for a session and for correction loops. |
| `profiles.json` · `sandbox.enabled` | `true` | agy's terminal sandbox for Gemini's commands. Turning it off alone does not remove the isolation (see below). |
| `profiles.json` · `read.settings.toolPermission`, `write.settings.toolPermission` | `request-review` | `always-proceed` (with the sandbox off) runs Gemini's commands natively and unreviewed. |
| `profiles.json` · `guard.extraRules`, `guard.disable` | `[]` | Your own guard rules (`{ id, pattern, reason }`, case-insensitive JS regex) and the ids of rules or checks to turn off. `guard.enabled: false` turns the guard off. |

Per-repository settings (`verify`, `autoVerify`, `timeoutSec`) live in `.agy-delegate.json` (see above).

### Running Gemini's commands natively

By default Gemini's terminal commands are isolated: local connections (localhost, test clients, browsers),
writes to git-ignored paths and the network are blocked, and each command takes ~5-8 s. Turning the sandbox off is
not enough: with `toolPermission: request-review` agy still isolates commands (measured with agy 1.5.21). To let
Gemini run tests with databases or local servers, use localhost and browsers, and install dependencies, as in your
own `always-proceed` use of agy, put this in `profiles.json` in your config directory:

```json
{
  "sandbox": { "enabled": false },
  "read":  { "settings": { "toolPermission": "always-proceed" } },
  "write": { "settings": { "toolPermission": "always-proceed" } }
}
```

The trade-off: agy's command reviewer is off too, so Gemini's commands run unreviewed with your user's access to
the machine (including files outside the project; the deny rules only cover agy's file-reading tool). What remains:
the command guard below, the revertible diff of each turn, and the report, which lists the commands that ran and
warns that there was no isolation. Also keep production credentials out of the `.env` files Gemini works with.

### Command guard

agy ignores `permissions.deny` command rules with `always-proceed` (measured with agy 1.5.21), but a `PreToolUse`
hook that answers "deny" blocks a command in any mode. `agy-delegate guard install` (part of `setup`) adds one to
agy's shared `~/.gemini/config/hooks.json`. It acts **only in delegated turns**: the bridge marks its own agy process
and points the hook at that turn's rules, so your own agy sessions are not affected.

It blocks, by default:

- git: `push`, `reset --hard`, `clean -f`, `restore` and `checkout` that discard changes, deleting branches,
  dropping stashes, rebasing or rewriting history;
- Docker volumes and prunes (`down -v`, `volume rm`, `system prune`...); database resets and drops (`prisma migrate
  reset`, `DROP DATABASE`, `dropdb`);
- deleting anything outside the workspace, the workspace root or `.git` (rm, del, rd, Remove-Item...), and deletes
  whose target is a variable it cannot resolve;
- publishing packages, deploying (vercel, netlify, firebase, terraform, kubectl, helm, cloud CLIs), changing GitHub
  state with `gh`, and dumping stored credentials;
- naming credential files under your home directory (`~/.ssh`, `~/.aws`, `~/.npmrc`...); shutdown and disk tools.

Gemini is told what is forbidden, a blocked command fails with the reason, and the report lists what was blocked.
Tested with a real turn: the five forbidden commands were blocked and the allowed ones ran. It guards against
mistakes, not an adversary: a command phrased to dodge the patterns (or a `cd` before a relative delete) gets
through. Add rules with `guard.extraRules` or turn some off with `guard.disable` (see Settings); `doctor` reports
whether the guard is installed and fails when there is no terminal isolation and no guard.

## Status

Used daily by the author on Windows with Claude Code (70+ delegated turns, ~83% accepted). The test suite runs on
Windows, macOS and Linux against a simulated agy; real-agy use on macOS and Linux is not yet field-tested. agy's
log and stream formats are internal and may change between versions: `doctor` warns when your agy version is
newer than the tested range.

## Disclaimer

Not affiliated with, endorsed by or sponsored by Google or Anthropic. Antigravity, Gemini, Claude and Codex are
trademarks of their respective owners. You are responsible for using Antigravity according to its terms of
service; this tool only drives the official CLI with your own signed-in account.

## License

[MIT](LICENSE)
