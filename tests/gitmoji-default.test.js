// gitmoji-default.test.js — rsc-sw D4: emoji and gitmoji are optional and OFF by default, explicit in
// every record, inherited from what the project already decided, and reported coherently.
// Glyphs are written as escapes: this file must itself be readable with emoji off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { normalizeOnboarding, scanProject, buildOnboardingPlan, identifyPlan, inheritedDecisions, ONBOARDING_VALUES } from '../scripts/lib/onboarding.js';
import { applyAcceptedOnboarding, verifyOnboarding } from '../scripts/lib/onboarding-apply.js';
import { EMOJI_NOTE } from '../targets/_md-block.js';
import { doctor } from '../scripts/doctor.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts/rsc.js');
const SPARKLES = '\u2728';
const fresh = (p = 'rsc-gitmoji-') => mkdtempSync(join(tmpdir(), p));
const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, RSC_NO_UPDATE_CHECK: '1' } });
const software = ['--technical-level', 'technical', '--project-kind', 'software', '--software-scope', 'growing', '--workflow', 'main', '--goal', 'A calculator', '--target', 'claude'];
const preview = (cwd, extra = []) => run(cwd, ['onboard', ...software, ...extra]).stdout;
const idOf = (out) => out.match(/Plan id: ([a-f0-9]{64})/)?.[1];
const accept = (cwd, extra = []) => {
  const r = run(cwd, ['onboard', ...software, ...extra, '--accept-plan', idOf(preview(cwd, extra))]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
};
const has = (cwd, rel) => existsSync(join(cwd, rel));
const record = (extra = {}) => normalizeOnboarding({ technicalLevel: 'technical', projectKind: 'software', softwareScope: 'growing', goal: 'A calculator', targets: ['claude'], ...extra });
const decision = (plan, kind, id) => plan.decisions.find((d) => d.kind === kind && d.id === id);
const lineOf = (out, prefix) => out.split('\n').find((l) => l.startsWith(prefix));

function guard(cwd, message) {
  const r = spawnSync(process.execPath, [join(cwd, '.rsc', 'gitmoji-guard.mjs'), cwd], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: `git commit -m "${message}"` } }), encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? 'deny' : 'allow';
}

async function onboarded(extra, targets = ['claude'], scope = 'growing') {
  const cwd = fresh();
  const plan = buildOnboardingPlan(normalizeOnboarding({ technicalLevel: 'technical', projectKind: 'software', softwareScope: scope, goal: 'A calculator', targets, ...extra }), scanProject(cwd));
  await applyAcceptedOnboarding({ cwd, plan, planId: identifyPlan(plan) });
  return { cwd, plan };
}

// ---- the selector ----------------------------------------------------------------

test('gm 1: gitmoji is on|off, off by default, and on requires emoji on', () => {
  assert.deepEqual(ONBOARDING_VALUES.gitmoji, ['on', 'off']);
  assert.equal(record().gitmoji, 'off');
  assert.equal(record({ emoji: 'on' }).gitmoji, 'off', '--emoji on allows emoji without requiring gitmoji');
  assert.equal(record({ emoji: 'on', gitmoji: 'on' }).gitmoji, 'on');
  assert.throws(() => record({ emoji: 'off', gitmoji: 'on' }), /invalid gitmoji: on requires emoji on/);
  assert.throws(() => record({ gitmoji: 'on' }), /invalid gitmoji: on requires emoji on/, 'emoji defaults to off');
  assert.throws(() => record({ emoji: 'on', gitmoji: 'sometimes' }), /gitmoji/);
});

test('gm 2: the CLI rejects --gitmoji on with --emoji off as RSC_ONBOARDING_INVALID, exit 2, writing nothing', () => {
  const cwd = fresh();
  const r = run(cwd, ['onboard', ...software, '--emoji', 'off', '--gitmoji', 'on']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /RSC_ONBOARDING_INVALID: invalid gitmoji: on requires emoji on/);
  assert.equal(has(cwd, '.rsc'), false);
});

// ---- ids (F1-R1-10) --------------------------------------------------------------

test('gm 3: a fork plan never shares its id with an upstream-shaped one, and an upstream receipt still verifies', async () => {
  const cwd = fresh();
  const evidence = scanProject(cwd);
  const upstreamShape = (plan) => {
    const copy = JSON.parse(JSON.stringify(plan));
    for (const key of ['emoji', 'gitmoji', 'aiAttribution']) delete copy.record[key];
    copy.decisions = copy.decisions.filter((d) => d.kind !== 'convention');
    return copy;
  };
  const forkDefault = buildOnboardingPlan(record(), evidence);
  const forkOn = buildOnboardingPlan(record({ emoji: 'on', gitmoji: 'on' }), evidence);
  assert.notEqual(identifyPlan(forkDefault), identifyPlan(upstreamShape(forkDefault)), 'upstream default ≠ fork default');
  assert.notEqual(identifyPlan(forkOn), identifyPlan(upstreamShape(forkOn)), 'upstream «on» ≠ fork on/on');
  assert.equal(identifyPlan(buildOnboardingPlan(record(), evidence)), identifyPlan(forkDefault), 'same fork input, same id');

  const upstream = upstreamShape(forkDefault);
  const id = identifyPlan(upstream);
  await applyAcceptedOnboarding({ cwd, plan: upstream, planId: id });
  const stored = JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8')).onboarding;
  assert.equal(identifyPlan(stored.plan), stored.acceptedPlanId, 'read as it is, never renormalized');
  assert.deepEqual(verifyOnboarding(cwd, stored.plan, stored.acceptedPlanId), []);
});

// ---- defaults, end to end -----------------------------------------------------------

test('gm 4: the default onboarding writes .no-emoji and .no-gitmoji; the real guard takes `feat: x` and refuses an emoji', async () => {
  const cwd = fresh();
  const out = preview(cwd);
  assert.match(out, /Emoji: off/);
  assert.match(out, /Gitmoji: off/);
  assert.match(lineOf(out, 'Accept exactly'), / --emoji off --gitmoji off --ai-attribution on /);
  accept(cwd);
  assert.ok(has(cwd, '.rsc/.no-emoji') && has(cwd, '.rsc/.no-gitmoji'));
  const optOuts = JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8')).optOuts;
  assert.ok(optOuts.includes('emoji') && optOuts.includes('gitmoji'), 'both declared for clones');
  const report = doctor({ cwd, target: 'claude' });
  assert.deepEqual([report.emoji, report.gitmojiConvention, report.gitmojiGuard], ['off', 'off', 'emoji-veto']);
  assert.equal(guard(cwd, 'feat: x'), 'allow');
  assert.equal(guard(cwd, `${SPARKLES} feat: x`), 'deny');
});

test('gm 5: --emoji on allows emoji without requiring gitmoji; --emoji on --gitmoji on requires it', () => {
  const a = fresh();
  accept(a, ['--emoji', 'on']);
  assert.equal(has(a, '.rsc/.no-emoji'), false);
  assert.equal(has(a, '.rsc/.no-gitmoji'), true);
  assert.equal(guard(a, 'feat: x'), 'allow');
  assert.equal(guard(a, `${SPARKLES} feat: x`), 'allow');

  const b = fresh();
  accept(b, ['--emoji', 'on', '--gitmoji', 'on']);
  assert.equal(has(b, '.rsc/.no-emoji'), false);
  assert.equal(has(b, '.rsc/.no-gitmoji'), false);
  assert.equal(guard(b, 'feat: x'), 'deny');
  assert.equal(guard(b, `${SPARKLES} feat: x`), 'allow');
});

// ---- the matrix (F1-R1-11): decision = receipt = doctor = the guard that runs --------------

test('gm 6: Claude with code hooks × off/off, on/off, on/on', async () => {
  const cases = [
    [{}, 'emoji-veto', 'off', 'off', /refuses a commit message that carries an emoji/, 'excluded', { plain: 'allow', glyph: 'deny' }],
    [{ emoji: 'on' }, 'opted-out', 'on', 'off', /stays inert/, 'excluded', { plain: 'allow', glyph: 'allow' }],
    [{ emoji: 'on', gitmoji: 'on' }, 'armed', 'on', 'on', /requires a gitmoji/, 'selected', { plain: 'deny', glyph: 'allow' }],
  ];
  for (const [extra, guardState, emoji, convention, reason, conventionState, decides] of cases) {
    const { cwd, plan } = await onboarded(extra);
    const label = JSON.stringify(extra);
    assert.equal(decision(plan, 'guard', 'gitmoji-guard').state, 'selected', label);
    assert.match(decision(plan, 'guard', 'gitmoji-guard').reason, reason, label);
    assert.equal(decision(plan, 'convention', 'gitmoji').state, conventionState, label);
    assert.equal(decision(plan, 'convention', 'emoji').state, emoji === 'on' ? 'selected' : 'excluded', label);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8')).onboarding.plan.decisions, plan.decisions, `${label}: receipt`);
    const report = doctor({ cwd, target: 'claude' });
    assert.deepEqual([report.gitmojiGuard, report.emoji, report.gitmojiConvention], [guardState, emoji, convention], label);
    assert.equal(guard(cwd, 'feat: x'), decides.plain, `${label}: feat: x`);
    assert.equal(guard(cwd, `${SPARKLES} feat: x`), decides.glyph, `${label}: glyph`);
  }
});

test('gm 7: Claude without code hooks and Codex: the convention may be on, but nothing enforces it there', async () => {
  for (const [targets, scope] of [[['claude'], 'small'], [['codex'], 'growing']]) {
    const { cwd, plan } = await onboarded({ emoji: 'on', gitmoji: 'on' }, targets, scope);
    const label = `${targets} ${scope}`;
    assert.equal(plan.policy.gitmojiGuard, false, label);
    assert.equal(decision(plan, 'guard', 'gitmoji-guard').state, 'deferred', label);
    assert.equal(decision(plan, 'convention', 'gitmoji').state, 'selected', label);
    assert.match(decision(plan, 'convention', 'gitmoji').reason, /nothing enforces it here/, label);
    const report = doctor({ cwd, target: targets[0] });
    assert.deepEqual([report.gitmojiGuard, report.gitmojiConvention, report.emoji], ['deferred', 'on', 'on'], label);
    assert.equal(has(cwd, '.rsc/gitmoji-guard.mjs'), false, `${label}: no guard file`);
  }
});

test('gm 8: claude + codex: doctor agrees on the convention and only Claude carries the guard', async () => {
  const { cwd } = await onboarded({}, ['claude', 'codex']);
  const claude = doctor({ cwd, target: 'claude' });
  const codex = doctor({ cwd, target: 'codex' });
  assert.equal(claude.gitmojiGuard, 'emoji-veto');
  assert.equal(codex.gitmojiGuard, 'deferred', 'Codex has no commit guard, whatever the shared policy says');
  for (const r of [claude, codex]) assert.deepEqual([r.emoji, r.gitmojiConvention], ['off', 'off']);
});

// ---- inheritance (F1-R1-09) --------------------------------------------------------

test('gm 9a: leftovers under .rsc/backups/ accredit nothing: the fork defaults apply', () => {
  const cwd = fresh();
  mkdirSync(join(cwd, '.rsc', 'backups', 'x', 'files', '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.rsc', 'backups', 'x', 'files', '.claude', 'rsc-state.json'), JSON.stringify({ skills: { suggest: {} } }));
  assert.deepEqual(inheritedDecisions(cwd), {});
  const out = preview(cwd);
  assert.match(lineOf(out, 'Accept exactly'), / --emoji off --gitmoji off --ai-attribution on /);
});

test('gm 9b: a declared clone is read from optOuts with upstream semantics, and its plan id is stable', () => {
  const cwd = fresh();
  const declare = (optOuts) => writeFileSync(join(cwd, '.rsc.json'), JSON.stringify({ version: 1, targets: ['claude'], skills: ['suggest'], optOuts }));
  declare(['ai-attribution']);
  const first = preview(cwd);
  assert.match(lineOf(first, 'Accept exactly'), / --emoji on --gitmoji on --ai-attribution off /, 'absent emoji/gitmoji = on, as upstream wrote it');
  assert.equal(idOf(preview(cwd)), idOf(first), 'accepting again without flags names the same plan');
  assert.equal(idOf(preview(cwd, ['--emoji', 'on', '--gitmoji', 'on', '--ai-attribution', 'off'])), idOf(first));
  declare(['emoji', 'gitmoji']);
  assert.match(lineOf(preview(cwd), 'Accept exactly'), / --emoji off --gitmoji off --ai-attribution on /);
  declare(['emoji']);
  assert.match(lineOf(preview(cwd), 'Accept exactly'), / --emoji off --gitmoji off /, 'emoji off is gitmoji off, never an invalid off/on');
});

test('gm 9c: an accredited install is read from its markers, .no-emoji alone normalized to off/off', () => {
  const cwd = fresh();
  accept(cwd, ['--emoji', 'on', '--gitmoji', 'on']);
  writeFileSync(join(cwd, '.rsc', '.no-gitmoji'), '');
  assert.match(lineOf(preview(cwd), 'Accept exactly'), / --emoji on --gitmoji off /);
  rmSync(join(cwd, '.rsc', '.no-gitmoji'));
  writeFileSync(join(cwd, '.rsc', '.no-emoji'), '');
  const out = run(cwd, ['onboard', ...software]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(lineOf(out.stdout, 'Accept exactly'), / --emoji off --gitmoji off /);
  assert.equal(inheritedDecisions(cwd).gitmoji, 'off');
});

test('gm 9d: reassess always names --emoji, --gitmoji and --ai-attribution as the project holds them', () => {
  const cwd = fresh();
  const small = [...software.map((a) => (a === 'growing' ? 'small' : a)), '--emoji', 'on', '--gitmoji', 'on'];
  const accepted = run(cwd, ['onboard', ...small, '--accept-plan', idOf(run(cwd, ['onboard', ...small]).stdout)]);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  for (let i = 0; i < 6; i++) writeFileSync(join(cwd, `new-${i}.js`), 'export {};');
  const out = run(cwd, ['reassess']).stdout;
  assert.match(out, /RSC_REASSESSMENT_RECOMMENDED/);
  assert.match(out, /onboard .* --emoji on --gitmoji on --ai-attribution on --target claude/);
});

// ---- the markdown block and the skills (F1-R1-12) ------------------------------------

test('gm 10: the always-on block of a rules file carries the static EMOJI_NOTE in every state', async () => {
  const blocks = [];
  for (const extra of [{}, { emoji: 'on' }, { emoji: 'on', gitmoji: 'on' }]) {
    const { cwd } = await onboarded(extra, ['gemini']);
    const doc = readFileSync(join(cwd, 'GEMINI.md'), 'utf8');
    const block = doc.slice(doc.indexOf('<!-- rsc-suggest:start -->'), doc.indexOf('<!-- rsc-suggest:end -->'));
    assert.ok(block.includes(EMOJI_NOTE), JSON.stringify(extra));
    blocks.push(block);
  }
  assert.equal(new Set(blocks).size, 1, 'the block does not change with the decision, so its digest does not drift');
  assert.match(EMOJI_NOTE, /\.rsc\/\.no-emoji/);
  assert.match(EMOJI_NOTE, /Dónde estás:/);
});

test('gm 11: no skill makes gitmoji mandatory unconditionally, and the docs say off by default', () => {
  const read = (p) => readFileSync(join(ROOT, p), 'utf8');
  for (const p of ['skills/git-workflow/SKILL.md', 'skills/git-workflow/references/gitmoji.md', 'skills/ship/SKILL.md']) {
    const body = read(p);
    assert.doesNotMatch(body, /gitmoji is mandatory/i, p);
    assert.doesNotMatch(body, /gitmoji is \*\*not optional\*\*/i, p);
    assert.doesNotMatch(body, /every commit opens with a gitmoji, then/i, p);
    assert.match(body, /\.rsc\/\.no-gitmoji/, `${p} names the opt-out`);
  }
  assert.match(read('skills/init/SKILL.md'), /por defecto no/);
  assert.match(read('skills/init/SKILL.md'), /--gitmoji/);
  assert.match(read('README.md'), /--gitmoji <on\|off>`, default off/);
  assert.doesNotMatch(read('skills/constitution/references/constitution-template.md'), /gitmoji \+ Conventional Commits/);
});
