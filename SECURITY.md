# Security policy

## What agy-delegate protects, and what it does not

agy-delegate drives the official Antigravity CLI with your own account. Its safety relies on agy's native
controls (Auto mode with `request-review`, the terminal sandbox) plus a few rules of its own:

- deny rules for reading credential stores in your home directory (per platform);
- removal of API-key environment variables, so only your subscription is used;
- a per-turn diff with a revert that refuses to overwrite later changes;
- `verify` runs only on the exact code a turn left and only commands written by you or your agent;
- redaction of credential-looking values in stored reports and logs.

It does **not** sandbox Gemini beyond what agy provides. In particular:

- Gemini can read project files, including `.env`, as in normal Antigravity use.
- Auto mode can read files outside the workspace that are not denied.
- `autoVerify` (opt-in per repository) runs code Gemini just wrote natively, outside agy's sandbox, before review.
- If you set `toolPermission: always-proceed` with the sandbox off (opt-in, in your user config), Gemini's commands
  run natively and unreviewed with your user's access to the machine; the credential deny rules then only cover
  agy's file-reading tool, not the terminal.
- Redaction is best effort.

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub security advisories](https://github.com/csalhuaa/agy-delegate/security/advisories/new) rather than in a
public issue. Include the agy version (`agy --version`), your platform and the steps to reproduce.

This is a personal project maintained on a best-effort basis: reports are welcome and will be looked at, but
there is no guaranteed response time or support. The software is provided "as is", without warranty (see
[LICENSE](LICENSE)).
