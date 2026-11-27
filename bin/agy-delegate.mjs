#!/usr/bin/env node
// agy-delegate: verifiable delegation from a coding agent (Claude Code, Codex, ...) to Antigravity CLI.
import { run } from '../src/cli.mjs';

run(process.argv.slice(2));
