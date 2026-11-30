// Off by default: a harness installed from scratch adds no permission rules. `git-permissions on` lets
// the agent close the lane — git commit, git push, gh pr create — without asking each time; a force-push
// still asks. A project decision (`gitPermissions` in .rsc.json), so older projects are not changed
// behind anyone's back and a clone gets what the team decided.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { applyInstall, syncInstalled } from '../scripts/install-apply.js';
import { readManifest, writeManifest } from '../scripts/lib/manifest-file.js';
import { normalizeOnboarding, scanProject, buildOnboardingPlan, identifyPlan } from '../scripts/lib/onboarding.js';
import { applyAcceptedOnboarding, verifyOnboarding } from '../scripts/lib/onboarding-apply.js';
import { wireGitPermissions, unwireGitPermissions, gitPermissionsWired, gitPermissionsState } from '../targets/git-permissions.js';

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
function project() {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-gp-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  return cwd;
}

test('gp01 · a harness installed from scratch adds no git permissions until someone turns them on', async () => {
  const cwd = project();
  await applyInstall({ skillIds: ['suggest'], target: 'claude', cwd });
  assert.equal(json(join(cwd, '.claude', 'settings.json')).permissions, undefined, 'no allow, no ask');
  assert.equal(gitPermissionsWired('claude', cwd), false);
  assert.equal(readManifest(cwd).gitPermissions, false, 'the decision travels with the project');
  const codex = project();
  await applyInstall({ skillIds: ['suggest'], target: 'codex', cwd: codex });
  assert.equal(existsSync(join(codex, '.codex', 'rules', 'rsc-git.rules')), false, 'no Codex rules file either');
  assert.equal(readManifest(codex).gitPermissions, false);
});

test('gp02 · a project adopted before this keeps its permissions untouched until someone turns it on', async () => {
  const cwd = project();
  writeManifest(cwd, { version: 1, targets: ['claude'], skills: ['suggest'], agents: [] });
  await applyInstall({ skillIds: ['suggest'], target: 'claude', cwd });
  assert.equal(json(join(cwd, '.claude', 'settings.json')).permissions, undefined);
  assert.equal(readManifest(cwd).gitPermissions, undefined);
});

test('gp03 · off removes only rsc\'s entries and sticks across sync; on puts them back', async () => {
  const cwd = project();
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test *)'], deny: ['Bash(rm -rf *)'] } }));
  await applyInstall({ skillIds: ['suggest'], target: 'claude', cwd });
  // Turned on explicitly: commit, push and PR without asking, and a force-push still asks.
  writeManifest(cwd, { ...readManifest(cwd), gitPermissions: true });
  await syncInstalled({ target: 'claude', cwd });
  const on = json(join(cwd, '.claude', 'settings.json')).permissions;
  for (const rule of ['Bash(git commit *)', 'Bash(git push *)', 'Bash(gh pr create *)']) assert.ok(on.allow.includes(rule), rule);
  assert.ok(on.ask.includes('Bash(git push --force*)'));
  writeManifest(cwd, { ...readManifest(cwd), gitPermissions: false });
  await syncInstalled({ target: 'claude', cwd });
  let p = json(join(cwd, '.claude', 'settings.json')).permissions;
  assert.deepEqual(p.allow, ['Bash(npm test *)'], 'the person\'s own allow stays');
  assert.deepEqual(p.deny, ['Bash(rm -rf *)'], 'the person\'s own deny stays');
  assert.equal(p.ask, undefined);
  await syncInstalled({ target: 'claude', cwd });
  assert.equal(gitPermissionsWired('claude', cwd), false, 'sync does not bring them back');
  writeManifest(cwd, { ...readManifest(cwd), gitPermissions: true });
  await syncInstalled({ target: 'claude', cwd });
  p = json(join(cwd, '.claude', 'settings.json')).permissions;
  assert.ok(p.allow.includes('Bash(git push *)') && p.allow.includes('Bash(npm test *)'));
});

test('gp04 · a clone of a project that decided "on" gets the same permissions', async () => {
  const cwd = project();
  writeManifest(cwd, { version: 1, targets: ['codex'], skills: ['suggest'], agents: [], gitPermissions: true });
  await syncInstalled({ target: 'codex', cwd });
  assert.match(readFileSync(join(cwd, '.codex', 'rules', 'rsc-git.rules'), 'utf8'), /prefix_rule\(pattern = \["git", "push"\], decision = "allow"/);
});

test('gp06 · Gemini adds to tools.allowed; an unreadable config is never overwritten; Antigravity is not touched', () => {
  const cwd = project();
  assert.equal(wireGitPermissions('gemini', cwd).mode, 'wired');
  assert.ok(json(join(cwd, '.gemini', 'settings.json')).tools.allowed.includes('run_shell_command(git push)'));
  writeFileSync(join(cwd, '.gemini', 'settings.json'), '{ not json');
  assert.equal(wireGitPermissions('gemini', cwd).mode, 'config-invalid');
  assert.equal(readFileSync(join(cwd, '.gemini', 'settings.json'), 'utf8'), '{ not json');
  assert.equal(wireGitPermissions('antigravity', cwd).mode, 'unsupported');
  assert.deepEqual(unwireGitPermissions('antigravity', cwd), []);
});

// ── #298 · an honest `on|off|status` ────────────────────────────────────────────────────────────
const ROOT = join(import.meta.dirname, '..');
const cli = (cwd, args) => execFileSync(process.execPath, [join(ROOT, 'scripts', 'rsc.js'), 'git-permissions', ...args], {
  cwd, encoding: 'utf8',
});

test('gp13 · status and off say what rsc controls, what stops when off, and what is the assistant\'s own job', () => {
  const cwd = project();
  writeManifest(cwd, { version: 1, targets: ['gemini', 'claude'], skills: [], agents: [], gitPermissions: true });
  mkdirSync(join(cwd, '.rsc'), { recursive: true });
  writeFileSync(join(cwd, '.rsc', 'danger-guard.mjs'), '');
  writeFileSync(join(cwd, '.rsc', 'branch-guard.mjs'), '');
  for (const out of [cli(cwd, ['status']), cli(cwd, ['off'])]) {
    assert.match(out, /Gemini CLI/);
    assert.match(out, /rsc controls:/);
    assert.match(out, /When off:/);
    assert.match(out, /Gemini CLI's job:/);
    assert.match(out, /no rsc guard/i, 'Gemini CLI runs none of rsc\'s guards — say so');
    assert.match(out, /branch-guard/, 'Claude keeps its guards whatever this switch says');
    assert.match(out, /danger-guard/);
  }
  const status = JSON.parse(cli(cwd, ['status', '--json']));
  assert.equal(status.declared, false);
  assert.equal(status.format.gemini, 'native');
});

// Off by default must not mean "strip whatever matches rsc's rules": on a first install nothing was
// ever rsc's, so a force-push `ask` (or a push `allow`) the person wrote stays exactly as written.
const OWN_RULES = { permissions: {
  allow: ['Bash(git push *)', 'Bash(npm test *)'],
  ask: ['Bash(git push --force*)', 'Bash(git push -f*)'],
  deny: ['Bash(rm -rf *)'],
} };

test('gp14 · a first install keeps the person\'s own git rules in .claude/settings.json intact', async () => {
  const cwd = project();
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify(OWN_RULES));
  await applyInstall({ skillIds: ['suggest'], target: 'claude', cwd });
  assert.deepEqual(json(join(cwd, '.claude', 'settings.json')).permissions, OWN_RULES.permissions);
  await syncInstalled({ target: 'claude', cwd });
  assert.deepEqual(json(join(cwd, '.claude', 'settings.json')).permissions, OWN_RULES.permissions, 'and the next sync too');
});

test('gp15 · a first onboarding keeps the person\'s own git rules in .claude/settings.json intact', async () => {
  const cwd = project();
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify(OWN_RULES));
  const record = normalizeOnboarding({ technicalLevel: 'mixed', projectKind: 'software', softwareScope: 'small', goal: 'Run an operations desk', targets: ['claude'] });
  const plan = buildOnboardingPlan(record, scanProject(cwd));
  await applyAcceptedOnboarding({ cwd, plan, planId: identifyPlan(plan) });
  assert.deepEqual(json(join(cwd, '.claude', 'settings.json')).permissions, OWN_RULES.permissions);
  assert.equal(readManifest(cwd).gitPermissions, false);
});

// The accepted plan used to list `.codex/rules/rsc-git.rules` as a governed path. With permissions off
// by default that file is never written, so a real Codex onboarding failed its own verification.
const onboard = (cwd, extra = []) => execFileSync(process.execPath, [join(ROOT, 'scripts', 'rsc.js'), 'onboard',
  '--technical-level', 'mixed', '--project-kind', 'software', '--software-scope', 'small', '--goal', 'Run a small operations desk',
  '--target', 'codex', ...extra], { cwd, encoding: 'utf8' });

test('gp16 · a real Codex onboarding is READY without rsc-git.rules, which only `on` writes', { timeout: 300000 }, () => {
  const cwd = project();
  const planId = /--accept-plan ([a-f0-9]{64})/.exec(onboard(cwd))?.[1];
  assert.ok(planId, 'the proposal offers a plan id');
  const accepted = onboard(cwd, ['--accept-plan', planId]);
  assert.match(accepted, /RSC_ONBOARDING_READY/, accepted.slice(-600));
  const manifest = readManifest(cwd);
  assert.equal(manifest.gitPermissions, false);
  assert.ok(!manifest.onboarding.plan.governedPaths.includes('.codex/rules/rsc-git.rules'), 'not governed by the plan');
  assert.deepEqual(verifyOnboarding(cwd, manifest.onboarding.plan, planId), []);
  assert.equal(existsSync(join(cwd, '.codex', 'rules', 'rsc-git.rules')), false);
  cli(cwd, ['on']);
  assert.match(readFileSync(join(cwd, '.codex', 'rules', 'rsc-git.rules'), 'utf8'), /rsc-git-permissions:managed/);
});

// Outside the plan, but not outside the transaction: an onboarding that wires the rules (a project that
// declared `on`) and then fails takes them back with everything else.
test('gp17 · a failed onboarding rolls back the git-permissions file it wrote', async () => {
  const cwd = project();
  writeManifest(cwd, { version: 1, targets: [], skills: [], agents: [], gitPermissions: true });
  const record = normalizeOnboarding({ technicalLevel: 'mixed', projectKind: 'software', softwareScope: 'small', goal: 'Run an operations desk', targets: ['codex'] });
  const plan = buildOnboardingPlan(record, scanProject(cwd));
  await assert.rejects(applyAcceptedOnboarding({ cwd, plan, planId: identifyPlan(plan), apply: async (input) => {
    await applyInstall(input);
    assert.ok(existsSync(join(cwd, '.codex', 'rules', 'rsc-git.rules')), 'written before the failure');
    throw new Error('late failure');
  } }), /RSC_ONBOARDING_INCOMPLETE/);
  assert.equal(existsSync(join(cwd, '.codex', 'rules', 'rsc-git.rules')), false);
});
