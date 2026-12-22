# Changelog

## 0.2.2 (2026-12-21)

### Fixed
- agy 1.6.1 dropped the version from model labels in its log ("Gemini Neon (Medium)" instead of "Gemini 4 Neon
  (Medium)"), so every turn was aborted with `integrity_error: model_group_mismatch` before doing any work. Labels
  are now compared without the version. agy 1.5.19–1.6.1 are marked as tested.
- Turning the sandbox off (`sandbox.enabled: false`, `AGY_DELEGATE_SANDBOX=0`) was documented as removing the
  isolation, but with `toolPermission: request-review` agy still isolates terminal commands (local connections fail
  with `EACCES`, measured with agy 1.5.21). Gemini now keeps the sandbox warning in that case, and the report says
  which case applied. Only `always-proceed` with the sandbox off runs commands natively.

### Changed
- Gemini Helium (successor of Hydrogen, half Neon's price per token) is now the light and standard model on plans
  that have it; a new `strong` tier keeps Neon Medium for reviews (`review` → strong), and `deep` stays Neon
  High. Run `agy-delegate init` to apply it to your plan.

### Added
- Command guard: `agy-delegate guard install|uninstall|status` (also run by `setup`) adds an agy `PreToolUse` hook
  that blocks destructive or outward-facing commands in delegated turns (git push/reset --hard/clean, Docker
  volumes, database drops, deletes outside the workspace, publishing, deploys, `gh` writes, credential files),
  in any permission mode. It does nothing in your own agy sessions. Rules are configurable (`guard.extraRules`,
  `guard.disable`); Gemini is told what is forbidden, the report lists blocked commands and `doctor` checks it.
- README: "Running Gemini's commands natively", the opt-in user setting for that and its trade-off (no command
  reviewer); SECURITY and ARCHITECTURE updated to match.

## 0.2.1 (2026-12-02)

### Added
- `repo-config`: writes `.agy-delegate.json`, detecting the test command (npm/pnpm/yarn/bun, pytest with the
  virtualenv, also from a git worktree, go, cargo) or taking `--verify`; `--auto-verify`, `--dry-run`.

### Changed
- Cost-aware model policy: `impl` and write-mode turns use the standard tier (Neon Medium) instead of deep
  (Neon High), which cost 2-3x the quota per turn; deep stays for `architecture` and explicit `--tier deep`.
  Hydrogen (half Neon's price per token) is now a light-tier candidate when the plan has no Flash; Carbon, now
  pricier than Neon, is never a tier candidate.
- At most `quota.maxConcurrent` (default 3) agy turns run at once; parallel turns drained the 5-hour window.
- Quota pace: every report and `quota` say whether the quota left is ahead of (`surplus`), on, or `behind` the
  time left to each reset (weekly and 5-hour), so the calling agent delegates more when the quota would be lost
  and less when it is running short. Advisory; `quota.paceSlack` (default 0.15) sets the margin.
- `stats` groups by model and effort by default; `stats --by kind` keeps the per-task-kind view.
- README: a Settings section listing every tunable key with its default.

### Fixed
- After agy 1.5.21 dropped Flash, `quota`, `doctor` and the light kinds failed with a misleading
  "was it run as a prompt?": the free slash commands now use the standard tier's model, and an unknown model is
  reported as such, suggesting `init`.
- Tests that hang in agy's sandbox (FastAPI/Starlette TestClient, asyncio on Windows, local servers) no longer
  burn whole turns: Gemini is told to stop such a test after ~3 minutes without progress and never rerun it, the
  report names the commands agy was still waiting on when it stopped the turn and how to run them natively, and
  `autoVerify` also runs after a timed-out write turn.

## 0.2.0 (2026-11-27)

First public-ready version, renamed from `claude-agy-bridge` to `agy-delegate`.

### Added
- `setup`: one command that runs `init`, installs the skill and rule for the agents found, and runs `doctor`.
- `--project` for `setup` and `skill install`: skill and rule inside the repository, to commit and share.
- Plans without Neon (free plan: Hydrogen + Flash) get Hydrogen for the standard and deep tiers.
- `init`: detects the models and quota groups of your Antigravity plan (`agy models`, `/usage`) and writes a
  matching model policy to your user config. Tiers use version-agnostic candidate patterns.
- Codex support: `skill install --agent claude|codex|all`; optional `--instructions` adds a short rule to
  `~/.claude/CLAUDE.md` (import line) or `~/.codex/AGENTS.md` (delimited block).
- Claude Code plugin manifests (`.claude-plugin/`).
- `.agy-delegate.json` per repository: `verify`, opt-in `autoVerify`, `verifyTimeoutSec`, `timeoutSec`.
- Verdicts `unverified` (write turn without passing tests) and `no_findings` (clean read turn).
- Task-kind aliases (`implement`, `investigate`, `audit`...) and default timeouts per kind.
- Styled human output (tables, quota bars, relative reset times, insights in `stats`), `--json` on human
  commands, Spanish output with `AGY_DELEGATE_LANG=es`.
- Cross-platform state and config directories, per-platform credential deny rules, CI on Windows, macOS and
  Linux, type checking with `tsc`.

### Changed
- All agent-facing output and messages are in English.
- `--allow-argon` is now `--allow-fallback` (the old flag still works).
- A write turn with real changes but failing tests is `partial` (was `unsupported`) and counts towards the rework
  guard.
- `init` follows `/usage` for separate quota groups: a group the plan no longer reports (Argon, now part of
  "Gemini Models") is merged into the main group instead of staying blocked, and no fallback is set to the same
  quota group.
- Sessions left open are closed automatically after 7 days without activity (on `start` and `prune`;
  `AGY_DELEGATE_SESSION_TTL_DAYS`, `prune --idle-days`); `drop` no longer refuses a session whose lock was left
  by a dead process.
- Codex skills install to `~/.agents/skills` (Codex's current location); copies in `$CODEX_HOME/skills` are moved.
- `sessions` shows a lock left by a dead process as `interrupted` instead of `running`; `doctor` labels quota as
  remaining.
- `skill install` no longer edits the agent's global instructions unless `--instructions` is given; links and
  import lines from the previous layout are migrated.

## 0.1.0

Initial private version for Claude Code on Windows.
