import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guardConfig, guardDecision, installGuard, uninstallGuard, guardStatus, hooksFile, hookCommand, GUARD_ENV, HOOK_NAME } from '../src/guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROFILES = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'config', 'profiles.json'), 'utf8'));

function ctxFor(platform) {
  const g = guardConfig(PROFILES);
  return platform === 'win32'
    ? { ...g, home: 'C:\\Users\\ana', workspaces: ['D:\\proj-wt\\audit'], platform }
    : { ...g, home: '/home/ana', workspaces: ['/work/proj'], platform };
}

const BLOCKED = [
  ['git push origin main', 'git-push'],
  ['git -C sub push --force', 'git-push'],
  ['npm test && git push', 'git-push'],
  ['git reset --hard HEAD~1', 'git-reset-hard'],
  ['git clean -fdx', 'git-clean'],
  ['git restore src/app.ts', 'git-discard'],
  ['git checkout -- src/app.ts', 'git-discard'],
  ['git checkout .', 'git-discard'],
  ['git branch -D feature', 'git-branch-delete'],
  ['git stash drop', 'git-stash-drop'],
  ['git rebase -i main', 'git-history'],
  ['docker compose down -v', 'docker-data'],
  ['docker-compose down --volumes', 'docker-data'],
  ['docker volume rm pgdata', 'docker-data'],
  ['docker system prune -af', 'docker-data'],
  ['pnpm prisma migrate reset --force', 'db-destroy'],
  ['psql -c "DROP DATABASE app"', 'db-destroy'],
  ['npm publish --access public', 'publish'],
  ['pnpm --filter web publish', 'publish'],
  ['vercel --prod', 'deploy'],
  ['vercel deploy', 'deploy'],
  ['terraform apply -auto-approve', 'deploy'],
  ['kubectl delete pod x', 'deploy'],
  ['gh pr create --fill', 'github-write'],
  ['gh pr merge 5 --merge', 'github-write'],
  ['gh api -X DELETE repos/a/b', 'github-write'],
  ['gh auth token', 'github-write'],
  ['git credential fill', 'credential-dump'],
  ['shutdown /s /t 0', 'system'],
  ['rm -rf /', 'delete-outside-workspace'],
  ['rm -rf ../other-project', 'delete-outside-workspace'],
  ['rm -rf ~/Documents', 'delete-outside-workspace'],
  ['rm -rf .git', 'delete-outside-workspace'],
  ['rm -rf .', 'delete-outside-workspace'],
  ['rm -rf $TARGET', 'delete-outside-workspace'],
  ['cat ~/.ssh/id_ed25519', 'home-credentials'],
  ['cat $HOME/.aws/credentials', 'home-credentials'],
];

const ALLOWED = [
  'git status', 'git diff --stat', 'git log --oneline -5 --format=%s', 'git show HEAD:src/a.ts',
  'git checkout -b fix/x', 'git branch -a', 'git stash list',
  'npm test', 'pnpm install', 'pnpm --filter @app/web test', 'npx playwright test',
  'docker compose up -d', 'docker compose down', 'docker ps', 'docker compose logs api',
  'pnpm prisma migrate dev', 'psql -c "select 1"',
  'gh pr view 5', 'gh pr list', 'gh pr checks 5', 'gh issue view 12', 'gh api repos/a/b/pulls',
  'rm -rf node_modules', 'rm -f dist/app.js', 'rm -rf ./build ./coverage', 'curl http://localhost:5173',
  'cat .npmrc', 'cat .env.example', 'echo done', 'python -m pytest -q', 'node scripts/format-check.js',
];

test('guard: bloquea los comandos destructivos o hacia fuera (POSIX)', () => {
  const ctx = ctxFor('linux');
  for (const [cmd, id] of BLOCKED) assert.equal(guardDecision(cmd, ctx)?.id, id, cmd);
  assert.equal(guardDecision('rm -rf /work/proj/node_modules', ctx), null, 'ruta absoluta dentro del workspace');
  assert.equal(guardDecision('rm -rf node_modules', ctx, '/work/proj/apps/web'), null, 'relativa desde una subcarpeta');
  assert.equal(guardDecision('rm -rf ../../other', ctx, '/work/proj/apps/web'), null, '/work/proj/other sigue dentro');
  assert.equal(guardDecision('rm -rf ../../../other', ctx, '/work/proj/apps/web')?.id, 'delete-outside-workspace');
});

test('guard: deja pasar el trabajo normal', () => {
  const ctx = ctxFor('linux');
  for (const cmd of ALLOWED) assert.equal(guardDecision(cmd, ctx), null, cmd);
});

test('guard: rutas de Windows (unidad, barras invertidas, %USERPROFILE%, flags /s /q)', () => {
  const ctx = ctxFor('win32');
  assert.equal(guardDecision('Remove-Item -Recurse -Force D:\\proj-wt\\audit\\node_modules', ctx), null);
  assert.equal(guardDecision('Remove-Item -Recurse -Force d:/PROJ-WT/audit/dist', ctx), null, 'mayúsculas y barras distintas');
  assert.equal(guardDecision('rd /s /q build', ctx), null);
  assert.equal(guardDecision('Remove-Item -Recurse C:\\Users\\ana\\Desktop', ctx)?.id, 'delete-outside-workspace');
  assert.equal(guardDecision('rd /s /q D:\\proj', ctx)?.id, 'delete-outside-workspace');
  assert.equal(guardDecision('del %USERPROFILE%\\notes.txt', ctx)?.id, 'delete-outside-workspace');
  assert.equal(guardDecision('type %USERPROFILE%\\.ssh\\id_rsa', ctx)?.id, 'home-credentials');
  assert.equal(guardDecision('Get-Content C:\\Users\\ana\\.aws\\credentials', ctx)?.id, 'home-credentials');
  assert.equal(guardDecision('Get-Content C:\\Users\\ana\\.sshconfig-notes', ctx), null, 'solo la ruta exacta');
});

test('guard: disable y extraRules desde la configuración; patrón inválido se rechaza', () => {
  const custom = { guard: { ...PROFILES.guard, disable: ['git-push', 'delete-outside-workspace'], extraRules: [{ id: 'no-make-deploy', pattern: '\\bmake\\s+deploy\\b', reason: 'x' }] } };
  const ctx = { ...guardConfig(custom), home: '/home/ana', workspaces: ['/work/proj'], platform: 'linux' };
  assert.equal(guardDecision('git push', ctx), null);
  assert.equal(guardDecision('rm -rf /tmp/x', ctx), null);
  assert.equal(guardDecision('make deploy', ctx)?.id, 'no-make-deploy');
  assert.throws(() => guardConfig({ guard: { rules: [{ id: 'bad', pattern: '(' }] } }), /invalid pattern/);
});

test('guard: install/uninstall en hooks.json conserva los demás hooks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agyg-'));
  const cfg = { agyHome: path.join(root, '.gemini', 'antigravity-cli') };
  const file = hooksFile(cfg);
  assert.equal(file, path.join(root, '.gemini', 'config', 'hooks.json'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mine: { PostToolUse: [] } }));
  assert.equal(guardStatus(cfg).installed, false);
  installGuard(cfg);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(j.mine, 'conserva el hook del usuario');
  assert.equal(j[HOOK_NAME].PreToolUse[0].matcher, 'run_command');
  assert.deepEqual(guardStatus(cfg), { file, installed: true, current: true, command: hookCommand() });
  assert.equal(uninstallGuard(cfg), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mine: { PostToolUse: [] } });
  fs.writeFileSync(file, '{}');
  installGuard(cfg);
  uninstallGuard(cfg);
  assert.ok(!fs.existsSync(file), 'sin otros hooks, el archivo se elimina');
});

test('guard: el script del hook deniega con la marca del puente y no hace nada sin ella', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agyg-run-'));
  const rules = path.join(dir, 'guard-rules.json');
  fs.writeFileSync(rules, JSON.stringify({ ...guardConfig(PROFILES), home: os.homedir(), workspaces: [dir], platform: process.platform }));
  const script = path.join(HERE, '..', 'src', 'guard.mjs');
  const call = (cmd, env) => spawnSync(process.execPath, [script], { input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: cmd } }, cwd: dir }), encoding: 'utf8', env: { ...process.env, [GUARD_ENV]: '', ...env } });
  const denied = call('git push origin main', { [GUARD_ENV]: rules });
  assert.equal(denied.status, 0, denied.stderr);
  const out = JSON.parse(denied.stdout);
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /agy-delegate guard \(git-push\)/);
  assert.match(fs.readFileSync(path.join(dir, 'guard.log'), 'utf8'), /"id":"git-push"/);
  assert.equal(call('git status', { [GUARD_ENV]: rules }).stdout, '', 'permitido: sin salida');
  assert.equal(call('git push origin main', {}).stdout, '', 'sin la marca del puente no interviene');
  assert.equal(JSON.parse(call('git status', { [GUARD_ENV]: path.join(dir, 'missing.json') }).stdout).decision, 'deny', 'reglas ausentes: falla cerrado');
});
