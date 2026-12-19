---
name: agy-delegate
description: Delegate real engineering work to Gemini through Antigravity CLI (agy), working directly in the same repository, to save your own quota - investigations across many files, debugging and root-cause analysis, implementations of a clear plan, refactors, writing and running tests, and independent reviews of complex changes you made. Every turn comes back as a compact report with verified evidence and the exact diff. Before starting a substantial engineering task, use this skill to decide whether to hand it (or part of it) to Gemini; also when the user gives an Antigravity conversation ID. Skip trivial tasks and decisions the user must make.
---

# Delegate to Gemini (Antigravity) with agy-delegate

`agy-delegate` (below `$B`) runs Gemini on the user's Antigravity subscription **in the same repository you are
working in**: same dependencies, `.env`, configuration and tests. Gemini reads, edits, refactors, debugs and runs
tests under Antigravity's native permissions (Auto mode with review, terminal sandbox, credential paths denied).
You get back a compact report whose claims were checked by the bridge, plus the exact diff of the turn.

Requires `agy-delegate` on the PATH (`npm i -g agy-delegate`; from a development checkout, `npm link`).
If `$B doctor` reports problems, tell the user instead of working around them.

## When to delegate (split by strength, not all-or-nothing)
The premise: your own quota is the scarce resource and the user's Antigravity quota is not, so a few extra
minutes of Gemini work are worth it. Do not keep a task just because you could finish it a bit faster.

- **You:** design and architecture, clarifying requirements with the user, small edits tightly coupled to this
  conversation (1–2 obvious files), reviewing diffs, and small fixes (<20 lines) on top of Gemini's work.
- **Delegate to Gemini by default:**
  - finding a bug's root cause, understanding a module or tracing a flow across several files (≥4 files);
  - implementing a clear plan or spec you already wrote (≥2–3 files, or a module plus its tests);
  - writing or extending tests, mechanical migrations, repetitive refactors;
  - run → read error → fix loops;
  - an **independent review** of a complex change you made, before calling it done (`--kind review`, read mode,
    looking at `git diff` for real bugs, edge cases and missing tests).

You can split the work: you write the interface or plan in 15–20 lines; Gemini implements modules and tests.

Do not delegate what 1–2 reads or obvious edits solve, product or design decisions that belong to the user,
deployments or irreversible actions, or anything the user asked you to do yourself.

Check `$B stats` now and then: acceptance, rework, time and quota per task kind and model. If a kind keeps
needing rework or costs a lot of quota for what it delivers, brief it differently, change tier or do it yourself.

## Coordination: one writer at a time
- While Gemini works in a repo, **do not edit files in that repo**. The bridge prevents two agy turns on the same
  repo, but cannot stop your edits; they would get mixed into the turn's diff.
- You may read, think, or work in another repo meanwhile.
- Your changes between turns are not attributed to Gemini; on the next `continue` Gemini gets the list of files
  you touched.

## How to brief
Gemini **does not see this conversation**. Structure every brief in 4 short points:
1. **Goal:** the problem to solve, or what to implement or review.
2. **Scope:** exact files, modules or branches to read or touch (when reviewing another branch with
   `git diff`/`git show`, ask it to fill `ref` in its citations).
3. **Constraints / invariants:** decisions already made, conventions, what NOT to touch.
4. **Done when:** tests that must pass or concrete questions to answer (for `review`, ask for real defects only,
   with honest `severity`, and `findings: []` if there are none).

```bash
B="agy-delegate"
$B start --repo "<repo path>" --session <short-name> --kind <kind> [--mode write] --task-file - <<'EOF'
<brief>
EOF
```
- Always pass the brief with `--task-file -` and a quoted heredoc (shells may rewrite text starting with `/`).
- `--kind` picks the model tier from the user's policy (`$B init` adapts it to their plan):
  `explore`, `bug-hunt`, `debug`, `tests`, `impl` → standard · `review` → strong · `architecture` → deep ·
  `logs`, `inventory`, `docs` → light. Aliases such as `implement` or `investigate` are normalized.
- `--mode read` (default) to investigate; `--mode write` to implement, refactor or write tests.
- `--tier strong` (about twice the per-token cost of standard) when a standard turn already failed or a wrong
  conclusion is costly; `--tier deep` (several times the quota) only for architecture or a genuinely hard problem
  where strong failed. A separate-quota fallback (e.g. Argon) only with `--tier` or `--allow-fallback` when
  the user authorized it.
- One feature or module (with its tests) per turn; split plans that span several features. At most
  `quota.maxConcurrent` turns (3 by default) run at once.
- A command guard blocks destructive or outward-facing commands in delegated turns (git push, hard resets, Docker
  volumes, deletes outside the workspace, deploys...). If the report says it blocked something the task needs, run
  it yourself after checking it, or ask the user.
- Every report has a `quota pace:` line (`surplus` / `on-pace` / `behind`, from the quota left against the time to
  each reset): delegate more on surplus; when behind, prefer fewer, larger turns and keep small tasks yourself. Never Claude or GPT models through agy.
- Turns take minutes (implementation: median ~14 min). Run them in the background when your harness allows it;
  the per-kind default timeout already covers typical turns. Do not edit that repo until the turn ends.
- Follow-up in the same conversation: `$B continue --session <name> --task-file - <<'EOF' … EOF`.
- Existing Antigravity conversation (the user gives you an ID): `$B start --repo "<path>" --session <name>
  --conversation <ID> --task-file - …`.
- **Session lifecycle: one task/PR = one new session.** Use `continue` within that task (`$B sessions --repo
  "<path>"` shows open sessions). Never adopt old conversations on your own. When the task is done, close it with
  `outcome <RUN_ID> --result … --close`.
- Tell the user in one line that you are delegating and why; when it ends, summarize the result in your words.

## Reviewing (proportional to risk)
- Do not redo Gemini's investigation. `[✓]` means the quote exists in the file; `[✗]` is an unsupported claim:
  check it before relying on it.
- Verdicts: `corroborated` (evidence checks out; in write mode, passing tests observed) · `unverified` (clean
  changes, but no passing tests yet: review and verify) · `no_findings` (clean read turn with nothing to report) ·
  `partial` (real problems listed under `problems`) · `unsupported` (nothing verifiable).
- Command/test checks: `observed` (ran, exit code matches) · `exit_mismatch` (real exit code contradicts the
  claim) · `no_exit` (result could not be confirmed) · `not_observed` (never ran).
- Investigation: read the 1–3 citations you will rely on.
- Implementation: the changes **are already in the repo**. Review the turn's diff
  (`$B show <RUN_ID> --section patch`): fully if small or delicate; by sampling if large and mechanical.
- Then run the project's tests. `$B verify --session <name>` runs the repo's `verify` command from
  `.agy-delegate.json` (or `--cmd "<tests>"`) natively, only on the exact code the turn left, and sends failures
  to Gemini on the next `continue`. If the repo enables `autoVerify`, this already happened.
- Not convinced, or errors?
  - Small, localized fix (<15–20 lines, clear cause): **fix it yourself** (cheaper than another turn).
  - Wrong approach, missing cases or complex test failures: `verify` + `continue` **at most 1–2 times**. If it does
    not converge, `$B revert <RUN_ID>` or take over.
  - `$B revert <RUN_ID>` only reverts if nobody touched those files afterwards; otherwise it reports the conflict.
- If Gemini reports repeated blockers (tools, sandbox, tests), do not insist: continue from where it stopped.

## Failures (exit codes)
- ≠ 0: the delegation failed; take over. Do not retry more than once.
- 3 `permission_denied`: agy denied something destructive or outside the project. Rethink it or do it yourself.
- 4 timeout: the brief was too big for one turn; split it. If the report says agy was waiting on commands that
  never finished, those tests hung in the sandbox (local sockets, web test clients): run them with `verify`
  instead of asking Gemini again, and suggest to the user `agy-delegate repo-config --repo <repo> --auto-verify` (writes `.agy-delegate.json`).
- 6: the repo or session is busy with another turn; wait, or use `continue` for `conversation_in_use`.
- 8 integrity (conversation or model not confirmed, code differs from what was verified): do not use the result;
  tell the user.
- 9 quota exhausted or unreadable: do not switch models or groups on your own; do it yourself or tell the user.

## Close the loop (required)
`$B outcome <RUN_ID> --result accepted|rework|rejected --note "<why>" [--close]`
- `accepted`: used as is or with minor touch-ups · `rework`: you had to fix or redo a significant part ·
  `rejected`: not useful.
- Add `--close` when the task/PR is finished: it removes the session and the disposable agy conversation the
  bridge created (adopted conversations are never deleted), keeping the ledger. Sessions nobody closes are
  closed automatically after 7 days without activity.

Outcomes plus the quota the bridge measures are what `stats` uses to tell what is worth delegating.
