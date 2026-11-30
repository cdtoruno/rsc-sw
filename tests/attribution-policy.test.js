// attribution-policy.test.js — rsc-sw D3: the author is always the person, and the Co-Authored-By
// trailer the assistant adds on its own is KEPT by default. Only `.rsc/.no-ai-attribution` omits it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { normalizeOnboarding, scanProject, buildOnboardingPlan, identifyPlan, inheritedDecisions, ONBOARDING_VALUES } from '../scripts/lib/onboarding.js';
import { applyAcceptedOnboarding, MUTABLE_DECISION_MARKERS } from '../scripts/lib/onboarding-apply.js';
import { applyInstall } from '../scripts/install-apply.js';
import { PROJECT_OPT_OUTS, projectOptOuts } from '../targets/opt-outs.js';
import { PROJECT_OPT_OUTS as BOOTSTRAP_OPT_OUTS } from '../targets/clone-bootstrap.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts/rsc.js');
const fresh = (p = 'rsc-attr-') => mkdtempSync(join(tmpdir(), p));
const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, RSC_NO_UPDATE_CHECK: '1' } });
const software = ['--technical-level', 'technical', '--project-kind', 'software', '--software-scope', 'small', '--workflow', 'main', '--goal', 'A calculator', '--target', 'claude'];
const planId = (cwd, args) => run(cwd, ['onboard', ...args]).stdout.match(/Plan id: ([a-f0-9]{64})/)?.[1];
const accept = (cwd, args) => {
  const r = run(cwd, ['onboard', ...args, '--accept-plan', planId(cwd, args)]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r;
};
const settings = (cwd) => JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'));
const manifest = (cwd) => JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8'));
const has = (cwd, rel) => existsSync(join(cwd, rel));
const NO_ATTR = '.rsc/.no-ai-attribution';
const OWNED = '.rsc/attribution-default';

test('attr 1: the selector is on|off, explicit in every record, on by default, and rejects anything else', () => {
  assert.deepEqual(ONBOARDING_VALUES.aiAttribution, ['on', 'off']);
  const base = { technicalLevel: 'technical', projectKind: 'software', softwareScope: 'small', goal: 'x', targets: ['claude'] };
  assert.equal(normalizeOnboarding(base).aiAttribution, 'on');
  assert.equal(normalizeOnboarding({ ...base, aiAttribution: ' OFF ' }).aiAttribution, 'off');
  assert.throws(() => normalizeOnboarding({ ...base, aiAttribution: 'maybe' }), /ai-attribution/);
  const bad = run(fresh(), ['onboard', ...software, '--ai-attribution', 'quizas']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /RSC_ONBOARDING_INVALID: invalid ai-attribution/);
});

test('attr 2: ai-attribution is a PROJECT opt-out, in both copies of the table', () => {
  assert.ok(PROJECT_OPT_OUTS.includes('ai-attribution'));
  assert.deepEqual(BOOTSTRAP_OPT_OUTS, PROJECT_OPT_OUTS);
  assert.deepEqual(projectOptOuts(['ai-attribution', 'harness']), ['ai-attribution']);
  assert.ok(MUTABLE_DECISION_MARKERS.includes(NO_ATTR));
  assert.ok(MUTABLE_DECISION_MARKERS.includes(OWNED));
});

test('attr 3: onboarding by default keeps the trailer: no marker, no attribution, doctor on, decision selected', async () => {
  const cwd = fresh();
  const preview = run(cwd, ['onboard', ...software]).stdout;
  assert.match(preview, /Co-author trailer: on/);
  assert.match(preview, /AGENT: ask the person «¿Los commits llevan la línea Co-Authored-By del asistente\? \(sí \| no; por defecto sí\)»/);
  assert.match(preview, /Accept exactly this plan: .*--ai-attribution on .*--accept-plan/);
  assert.match(preview, /\+ convention\/ai-attribution — /);
  accept(cwd, software);
  assert.equal(has(cwd, NO_ATTR), false);
  assert.equal(has(cwd, OWNED), false);
  assert.equal(settings(cwd).attribution, undefined, 'Claude Code keeps its own Co-Authored-By');
  assert.ok(!manifest(cwd).optOuts.includes('ai-attribution'));
  assert.equal(manifest(cwd).onboarding.plan.record.aiAttribution, 'on');
  const { doctor } = await import('../scripts/doctor.js');
  assert.equal(doctor({ cwd, target: 'claude' }).aiAttribution, 'on');
});

test('attr 4: --ai-attribution off hides it, is declared for clones, inherited on re-onboard, and on takes it back', async () => {
  const cwd = fresh();
  const off = [...software, '--ai-attribution', 'off'];
  accept(cwd, off);
  assert.equal(has(cwd, NO_ATTR), true);
  assert.equal(has(cwd, OWNED), true);
  assert.deepEqual(settings(cwd).attribution, { commit: '', pr: '' });
  assert.ok(manifest(cwd).optOuts.includes('ai-attribution'), 'rebuilt in a clone from .rsc.json');
  const decision = manifest(cwd).onboarding.plan.decisions.find((d) => d.kind === 'convention' && d.id === 'ai-attribution');
  assert.equal(decision.state, 'excluded');
  assert.equal(decision.provenance, 'declared-intent');
  const { doctor } = await import('../scripts/doctor.js');
  assert.equal(doctor({ cwd, target: 'claude' }).aiAttribution, 'off');

  // No flag: the installed decision is inherited, never reset to the default.
  assert.match(run(cwd, ['onboard', ...software]).stdout, /Co-author trailer: off/);

  accept(cwd, [...software, '--ai-attribution', 'on']);
  assert.equal(has(cwd, NO_ATTR), false);
  assert.equal(has(cwd, OWNED), false);
  assert.equal(settings(cwd).attribution, undefined, 'the empty default rsc owned goes back out (NC6)');
  assert.ok(!manifest(cwd).optOuts.includes('ai-attribution'));
  assert.equal(doctor({ cwd, target: 'claude' }).aiAttribution, 'on');
});

test('attr 5: inheritance reads an install, then a declared clone, and never a backup leftover', () => {
  const residue = fresh();
  mkdirSync(join(residue, '.rsc', 'backups', 'x'), { recursive: true });
  writeFileSync(join(residue, '.rsc', '.no-ai-attribution'), '');
  assert.deepEqual(inheritedDecisions(residue), {}, 'no install and no declaration: the fork defaults apply');
  assert.match(run(residue, ['onboard', ...software]).stdout, /Co-author trailer: on/);

  const clone = fresh();
  writeFileSync(join(clone, '.rsc.json'), JSON.stringify({ version: 1, targets: ['claude'], skills: ['suggest'], optOuts: ['ai-attribution'] }));
  assert.equal(inheritedDecisions(clone).aiAttribution, 'off');
  assert.match(run(clone, ['onboard', ...software]).stdout, /Co-author trailer: off/);
  writeFileSync(join(clone, '.rsc.json'), JSON.stringify({ version: 1, targets: ['claude'], skills: ['suggest'], optOuts: [] }));
  assert.equal(inheritedDecisions(clone).aiAttribution, 'on', 'upstream semantics: an absent name means on');
});

test('attr 6: the recovery command repeats the accepted choice explicitly', async () => {
  const cwd = fresh();
  const plan = buildOnboardingPlan(normalizeOnboarding({ technicalLevel: 'technical', projectKind: 'software', softwareScope: 'small', goal: 'Ops', targets: ['codex'], aiAttribution: 'off' }), scanProject(cwd));
  await assert.rejects(applyAcceptedOnboarding({ cwd, plan, planId: identifyPlan(plan), apply: async () => { throw new Error('disk full'); } }),
    /Recover with: .*--ai-attribution off/);
});

// F1-R1-08 — Claude is applied, the second target fails: the three elements come back exactly as they
// were, and the retry lands them, in both directions.
async function failAfterClaude(cwd, aiAttribution) {
  const record = normalizeOnboarding({ technicalLevel: 'technical', projectKind: 'software', softwareScope: 'small', goal: 'A calculator', targets: ['claude', 'codex'], aiAttribution });
  const plan = buildOnboardingPlan(record, scanProject(cwd));
  const id = identifyPlan(plan);
  await assert.rejects(applyAcceptedOnboarding({ cwd, plan, planId: id, apply: async (input) => {
    await applyInstall(input);
    if (input.target === 'codex') throw new Error('late failure');
  } }), /RSC_ONBOARDING_INCOMPLETE/);
  return { plan, id };
}

test('attr 7: rollback both ways — upstream empty default → on', async () => {
  const cwd = fresh();
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  mkdirSync(join(cwd, '.rsc'), { recursive: true });
  const upstream = JSON.stringify({ attribution: { commit: '', pr: '' } }, null, 2) + '\n';
  writeFileSync(join(cwd, '.claude', 'settings.json'), upstream);
  writeFileSync(join(cwd, OWNED), '');
  const { plan, id } = await failAfterClaude(cwd, 'on');
  assert.equal(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'), upstream, 'settings.json restored byte for byte');
  assert.equal(has(cwd, OWNED), true, 'the ownership marker is restored');
  assert.equal(has(cwd, NO_ATTR), false);
  await applyAcceptedOnboarding({ cwd, plan, planId: id });
  assert.equal(settings(cwd).attribution, undefined);
  assert.equal(has(cwd, OWNED), false);
  assert.equal(has(cwd, NO_ATTR), false);
});

test('attr 8: rollback both ways — absent → off', async () => {
  const cwd = fresh();
  const { plan, id } = await failAfterClaude(cwd, 'off');
  assert.equal(has(cwd, '.claude/settings.json'), false);
  assert.equal(has(cwd, OWNED), false, 'no orphan ownership marker after the rollback');
  assert.equal(has(cwd, NO_ATTR), false, 'no orphan opt-out after the rollback');
  await applyAcceptedOnboarding({ cwd, plan, planId: id });
  assert.deepEqual(settings(cwd).attribution, { commit: '', pr: '' });
  assert.equal(has(cwd, OWNED), true);
  assert.equal(has(cwd, NO_ATTR), true);
});

test('attr 9: the skills keep the author rule and drop the unconditional trailer ban', () => {
  const read = (p) => readFileSync(join(ROOT, p), 'utf8');
  const files = [
    'skills/ship/SKILL.md', 'skills/asdd/SKILL.md', 'skills/constitution/SKILL.md',
    'skills/constitution/references/constitution-template.md', 'skills/implement/SKILL.md', 'skills/git-workflow/SKILL.md',
  ];
  const unconditional = [
    /No `Co-Authored-By` an AI/,
    /No `Co-Authored-By: Claude`\. No `Co-Authored-By` for any AI\./,
    /no AI trailer, ever/i,
    /never an AI trailer/i,
    /Never add a `Co-Authored-By: Claude` trailer/,
    /Ship with Co-Authored-By: Claude/,
    /No AI attribution\b(?!.*no-ai-attribution)/,
  ];
  for (const p of files) {
    const body = read(p);
    for (const re of unconditional) assert.doesNotMatch(body, re, `${p}: ${re}`);
    assert.match(body, /\.rsc\/\.no-ai-attribution/, `${p} names the opt-out`);
  }
  const ship = read('skills/ship/SKILL.md');
  assert.match(ship, /\*\*Never\*\* pass `--author`/, 'the author rule stays absolute');
  assert.match(ship, /kept by default/);
  assert.match(ship, /\[ -e \.rsc\/\.no-ai-attribution \] && git log/, 'the trailer grep only blocks under the opt-out');
  assert.match(ship.split('\n')[2], /no-ai-attribution/, 'the description says it too');
});
