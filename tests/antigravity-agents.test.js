// Antigravity (`agy`) keeps workspace skills in `.agents/skills/` and reads the root `GEMINI.md`. Both
// are shared: `.agents/skills/` with the person (and with Codex, which reads it too), `GEMINI.md` with
// the person and with the `gemini` target. So the install has to leave alone what is not rsc's, notice
// when its own block is gone, and keep the shared block while any assistant still reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { applyInstall, syncInstalled, uninstall, purge } from '../scripts/install-apply.js';
import { writeManifest } from '../scripts/lib/manifest-file.js';
import { doctor } from '../scripts/doctor.js';
import { normalizeOnboarding, scanProject, buildOnboardingPlan, identifyPlan } from '../scripts/lib/onboarding.js';
import { applyAcceptedOnboarding } from '../scripts/lib/onboarding-apply.js';

const MARK = '<!-- rsc-suggest:start -->';
const PROSE = '# Team rules\n\nAnswer in Spanish. Tabs, not spaces.\n';
const count = (text, needle) => text.split(needle).length - 1;
const linkedToBase = (cwd, path, id) => lstatSync(path).isSymbolicLink()
  && realpathSync(path) === realpathSync(join(cwd, '.rsc', 'skills', id));

function project(prefix) {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  return cwd;
}

// A clone: the declaration travels, the per-target state does not. The person already has an `orient`
// (a real folder) and a `go` (a link to their own folder) where Antigravity looks for skills.
test('sync keeps the person\'s own skills in .agents/skills and links the ones that are free', { skip: process.platform === 'win32' }, async () => {
  const cwd = project('rsc-agy-own-');
  writeManifest(cwd, { version: 1, targets: ['antigravity'], skills: ['suggest', 'orient', 'go'], agents: [] });
  const ownOrient = join(cwd, '.agents', 'skills', 'orient');
  mkdirSync(ownOrient, { recursive: true });
  writeFileSync(join(ownOrient, 'SKILL.md'), 'mine\n');
  mkdirSync(join(cwd, 'my-skills', 'go'), { recursive: true });
  writeFileSync(join(cwd, 'my-skills', 'go', 'SKILL.md'), 'my go\n');
  const ownGo = join(cwd, '.agents', 'skills', 'go');
  symlinkSync(join('..', '..', 'my-skills', 'go'), ownGo, 'dir');

  const result = await syncInstalled({ target: 'antigravity', cwd });
  assert.equal(readFileSync(join(ownOrient, 'SKILL.md'), 'utf8'), 'mine\n', 'their folder is untouched');
  assert.equal(lstatSync(ownOrient).isSymbolicLink(), false);
  assert.equal(readlinkSync(ownGo), join('..', '..', 'my-skills', 'go'), 'their link is untouched');
  assert.deepEqual(result.skillCollisions.map((c) => c.path).sort(), ['.agents/skills/go', '.agents/skills/orient']);
  // Without a collision the catalog skill is linked as usual.
  assert.ok(linkedToBase(cwd, join(cwd, '.agents', 'skills', 'suggest'), 'suggest'));

  // A second sync and a purge still leave them: rsc never recorded them as its own.
  await syncInstalled({ target: 'antigravity', cwd });
  assert.equal(readFileSync(join(ownOrient, 'SKILL.md'), 'utf8'), 'mine\n');
  await purge({ cwd });
  assert.equal(readFileSync(join(ownOrient, 'SKILL.md'), 'utf8'), 'mine\n', 'purge keeps it too');
  assert.equal(readFileSync(join(ownGo, 'SKILL.md'), 'utf8'), 'my go\n');
  assert.equal(existsSync(join(cwd, '.agents', 'skills', 'suggest')), false, 'and removes what was rsc\'s');
});

// The same cause in another shared skills root: the class, not just the instance.
test('sync keeps the person\'s own skill in .claude/skills as well', async () => {
  const cwd = project('rsc-claude-own-');
  writeManifest(cwd, { version: 1, targets: ['claude'], skills: ['suggest', 'orient'], agents: [] });
  const own = join(cwd, '.claude', 'skills', 'orient');
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'SKILL.md'), 'mine\n');
  const result = await syncInstalled({ target: 'claude', cwd });
  assert.equal(readFileSync(join(own, 'SKILL.md'), 'utf8'), 'mine\n');
  assert.deepEqual(result.skillCollisions, [{ id: 'orient', path: '.claude/skills/orient' }]);
});

// A link rsc made is still refreshed on a clone whose state is gone: it points at the shared base.
test('sync re-adopts a link to the shared base even without state', { skip: process.platform === 'win32' }, async () => {
  const cwd = project('rsc-agy-relink-');
  await applyInstall({ skillIds: ['suggest', 'orient'], target: 'antigravity', cwd });
  rmSync(join(cwd, '.agents', 'skills', '.rsc-state.json'));
  const result = await syncInstalled({ target: 'antigravity', cwd });
  assert.deepEqual(result.skillCollisions, []);
  assert.ok(linkedToBase(cwd, join(cwd, '.agents', 'skills', 'orient'), 'orient'));
});

test('doctor sees a block deleted from GEMINI.md, and sync puts back exactly one around the person\'s prose', async () => {
  const cwd = project('rsc-agy-block-');
  writeFileSync(join(cwd, 'GEMINI.md'), PROSE);
  await applyInstall({ skillIds: ['suggest', 'go'], target: 'antigravity', cwd });
  assert.equal(doctor({ target: 'antigravity', cwd }).hookWired, true);

  // The person tidies their file and the block goes with it; the file is still there.
  writeFileSync(join(cwd, 'GEMINI.md'), PROSE);
  assert.equal(doctor({ target: 'antigravity', cwd }).hookWired, false, 'an existing file without the block is not wired');

  await syncInstalled({ target: 'antigravity', cwd });
  const text = readFileSync(join(cwd, 'GEMINI.md'), 'utf8');
  assert.equal(count(text, MARK), 1, 'exactly one block');
  assert.ok(text.startsWith(PROSE), 'their prose is intact');
  assert.equal(doctor({ target: 'antigravity', cwd }).hookWired, true);
});

test('uninstalling a skill from antigravity leaves gemini\'s copy and the shared block', async () => {
  const cwd = project('rsc-agy-gemini-');
  writeFileSync(join(cwd, 'GEMINI.md'), PROSE);
  await applyInstall({ skillIds: ['suggest', 'go'], target: 'antigravity', cwd });
  await applyInstall({ skillIds: ['suggest', 'go'], target: 'gemini', cwd });
  const text = readFileSync(join(cwd, 'GEMINI.md'), 'utf8');
  assert.equal(count(text, MARK), 1, 'two assistants, one block');
  assert.ok(existsSync(join(cwd, '.agents', 'skills', 'go', 'SKILL.md')), 'antigravity has its go before');

  await uninstall({ skillIds: ['go'], target: 'antigravity', cwd });
  assert.equal(existsSync(join(cwd, '.agents', 'skills', 'go')), false);
  assert.ok(existsSync(join(cwd, '.gemini', 'rsc', 'go', 'SKILL.md')), 'gemini keeps its go');
  assert.equal(count(readFileSync(join(cwd, 'GEMINI.md'), 'utf8'), MARK), 1, 'and the block stays');
});

// Retiring one of the two GEMINI.md readers by re-onboarding keeps the block for the other; retiring
// the last gives the person's file back byte for byte. Both orders, because the shared-file check
// depends on which state survives.
for (const [first, second] of [['antigravity', 'gemini'], ['gemini', 'antigravity']]) {
  test(`re-onboarding retires ${first} then ${second}: the GEMINI.md block lives until the last reader goes`, { timeout: 300000 }, async () => {
    const cwd = project(`rsc-agy-retire-${first}-`);
    writeFileSync(join(cwd, 'GEMINI.md'), PROSE);
    const accept = async (targets) => {
      const record = normalizeOnboarding({ technicalLevel: 'mixed', projectKind: 'software', softwareScope: 'small', goal: 'Run an operations desk', targets });
      const plan = buildOnboardingPlan(record, scanProject(cwd));
      await applyAcceptedOnboarding({ cwd, plan, planId: identifyPlan(plan) });
    };
    await accept(['antigravity', 'gemini']);
    assert.equal(count(readFileSync(join(cwd, 'GEMINI.md'), 'utf8'), MARK), 1);
    assert.ok(existsSync(join(cwd, '.agents', 'skills', '.rsc-state.json')), 'antigravity installed in .agents/skills');

    await accept([second]);
    const kept = readFileSync(join(cwd, 'GEMINI.md'), 'utf8');
    assert.equal(count(kept, MARK), 1, `${second} still reads GEMINI.md, so the block stays`);
    assert.ok(kept.startsWith(PROSE));

    await accept(['claude']);
    assert.equal(readFileSync(join(cwd, 'GEMINI.md'), 'utf8'), PROSE, 'the last reader gone, the file is theirs again');
    assert.equal(existsSync(join(cwd, '.agents', 'skills', '.rsc-state.json')), false);
  });
}
