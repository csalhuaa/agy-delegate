# Contributing

Issues and pull requests are welcome. Please keep the project's scope in mind: a small, dependency-free bridge
that lets a coding agent delegate work to Antigravity CLI and verifies what comes back.

## Development

```bash
git clone https://github.com/csalhuaa/agy-delegate.git
cd agy-delegate
npm install          # dev tools only (TypeScript for type checking)
npm link             # puts the development checkout on your PATH as `agy-delegate`
npm run check        # type check + tests
```

From a development checkout, `agy-delegate skill install` links the skill instead of copying it, so edits to
`skills/agy-delegate/SKILL.md` are live.

- The tests use a simulated agy (`test/fake-agy.mjs`) and never spend quota. Behaviour observed in real agy runs
  is captured as fixtures in `test/fixtures/` (anonymized).
- Runtime code is plain ESM JavaScript checked with `tsc --noEmit` (`checkJs`); add JSDoc types where inference
  is not enough. No runtime dependencies, please.
- Agent-facing output (`start`, `continue`, `verify`, `show`) is plain English and stable: agents parse it.
  Human-facing output goes through `src/fmt.mjs` and `tr(en, es)` in `src/i18n.mjs`.
- If agy changes its log or stream format, add a fixture from a real run and a test before changing a parser.

## Commits and releases

Keep changes focused and describe the user-visible effect in `CHANGELOG.md`. Keep the versions in
`package.json` and `.claude-plugin/plugin.json` in sync (a test checks it).
