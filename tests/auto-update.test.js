import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Upstream installed a release of the same major by itself, in the background, through npx. rsc-sw
// never updates itself: it is installed from a git checkout, so the notice only says a newer version
// exists (when a test or a mirror says so through RSC_LATEST) and how to update — refresh the
// checkout, then `rsc-sw sync`. Nothing is launched, ever.
//
// The fake below is what upstream launched through RSC_AUTO_UPDATE_CMD. It records being called; every
// test asserts it never is, and that no `.rsc/auto-update.json` is written.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_START = join(ROOT, 'targets', 'session-start.mjs');

function project(installed, { optOut = false, targets = ['claude', 'codex'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rsc-auto-'));
  mkdirSync(join(root, '.rsc'), { recursive: true });
  writeFileSync(join(root, '.rsc', '.version'), `${installed}\n`);
  writeFileSync(join(root, '.rsc.json'), JSON.stringify({ version: 1, targets, skills: [] }));
  if (optOut) writeFileSync(join(root, '.rsc', '.no-auto-update'), '');
  const fake = join(root, 'fake-npx.mjs');
  writeFileSync(fake, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, 'called.json'))}, JSON.stringify({ args: process.argv.slice(2), to: process.env.RSC_AUTO_UPDATE_TO }));
if (!process.env.FAKE_FAIL) writeFileSync(${JSON.stringify(join(root, '.rsc', '.version'))}, process.env.RSC_AUTO_UPDATE_TO + '\\n');
`);
  return { root, fake };
}

function sessionStart({ root, fake }, latest, extra = {}) {
  const suggest = join(root, 'suggest-SKILL.md');
  writeFileSync(suggest, '# suggest\n');
  return spawnSync('node', [SESSION_START, suggest, root], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RSC_NO_UPDATE_CHECK: '',
      RSC_LATEST_JSON: '',
      RSC_LATEST: latest,
      RSC_AUTO_UPDATE_CMD: JSON.stringify([process.execPath, fake]),
      ...extra,
    },
  }).stdout;
}

// The background process is detached: wait for its footprint, never for the hook.
function waitFor(path, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path)) return true;
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},50)']);
  }
  return false;
}
const state = (root) => JSON.parse(readFileSync(join(root, '.rsc', 'auto-update.json'), 'utf8'));
const writeState = (root, s) => writeFileSync(join(root, '.rsc', 'auto-update.json'), JSON.stringify(s));
const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

const NC2 = /rsc-sw never updates itself; to update,\s+refresh the rsc-sw checkout \(git pull there\), then run in this project:\n  rsc-sw sync/;
function launchedNothing(root) {
  assert.equal(waitFor(join(root, 'called.json'), 500), false, 'nothing was launched');
  assert.equal(existsSync(join(root, '.rsc', 'auto-update.json')), false, 'no background-update state');
  assert.equal(readFileSync(join(root, '.rsc', '.version'), 'utf8').trim(), '2.1.0', 'the install is untouched');
}

test('a minor in the same major is announced with the fork\'s update instruction, and launches nothing', () => {
  const p = project('2.1.0');
  const out = sessionStart(p, '2.2.0');
  assert.match(out, /update available/);
  assert.match(out, NC2);
  assert.doesNotMatch(out, /rsc updating|installing itself|@ericrisco|npx/);
  launchedNothing(p.root);
});

test('a patch is announced too, and launches nothing', () => {
  const p = project('2.1.0');
  assert.match(sessionStart(p, '2.1.1'), NC2);
  launchedNothing(p.root);
});

test('an upstream background-update record is never reported as an update that happened', () => {
  const p = project('2.1.0');
  writeState(p.root, { from: '2.0.0', to: '2.1.0', startedAt: hoursAgo(1) });
  const out = sessionStart(p, '2.1.0');
  assert.doesNotMatch(out, /rsc updat/);
  assert.equal(state(p.root).reported, undefined, 'the leftover record is not rewritten');
  assert.equal(waitFor(join(p.root, 'called.json'), 500), false);
});

test('a new major is announced the same way, and launches nothing', () => {
  const p = project('2.1.0');
  const out = sessionStart(p, '3.0.0');
  assert.match(out, /update available/);
  assert.match(out, NC2);
  launchedNothing(p.root);
});

test('with .no-auto-update the notice is the same: there is nothing automatic to turn off', () => {
  const p = project('2.1.0', { optOut: true });
  const out = sessionStart(p, '2.1.1');
  assert.match(out, /update available/);
  assert.doesNotMatch(out, /major/);
  launchedNothing(p.root);
});

test('an upstream "still running" or "failed" record changes nothing and launches nothing', () => {
  for (const age of [0.01, 2, 25]) {
    const p = project('2.1.0');
    writeState(p.root, { from: '2.1.0', to: '2.2.0', startedAt: hoursAgo(age) });
    const out = sessionStart(p, '2.2.0');
    assert.match(out, NC2);
    assert.doesNotMatch(out, /still installing|did not finish|auto-update\.log/);
    assert.equal(waitFor(join(p.root, 'called.json'), 500), false);
  }
});

test('a version from the mirror that is not a plain version says nothing and launches nothing', () => {
  const p = project('2.1.0');
  const out = sessionStart(p, '2.2.0 && rm -rf ~');
  assert.doesNotMatch(out, /rsc updat|update available/);
  launchedNothing(p.root);
});

test('a current install hears nothing', () => {
  const p = project('2.1.0');
  assert.doesNotMatch(sessionStart(p, '2.1.0'), /rsc updat|update available/);
});

// --- the same rule, for every assistant ---------------------------------------------------------

const MODULE = join(ROOT, 'targets', 'auto-update.mjs');
const runModule = ({ root, fake }, args, latest) => spawnSync('node', [MODULE, ...args], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env, RSC_NO_UPDATE_CHECK: '', RSC_LATEST_JSON: '', RSC_LATEST: latest, RSC_AUTO_UPDATE_CMD: JSON.stringify([process.execPath, fake]) },
}).stdout;

test('run by an agent with no hook, the module announces in plain text and launches nothing', () => {
  const p = project('2.1.0');
  const out = runModule(p, [], '2.2.0');
  assert.match(out, NC2);
  launchedNothing(p.root);
  // Nothing to announce: it says it never checks, instead of claiming "up to date".
  assert.match(runModule(project('2.1.0'), [], '2.1.0'), /rsc-sw never checks for or installs updates on its own\. To update: refresh your rsc-sw checkout, then run `rsc-sw sync`\./);
});

test('as a session-start hook it answers in each assistant’s own shape', () => {
  const codex = JSON.parse(runModule(project('2.1.0', { optOut: true }), ['hook', 'codex'], '2.1.1'));
  assert.equal(codex.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(codex.hookSpecificOutput.additionalContext, /update available/);
  const cursor = JSON.parse(runModule(project('2.1.0', { optOut: true }), ['hook', 'cursor'], '2.1.1'));
  assert.match(cursor.additional_context, /update available/);
  assert.deepEqual(JSON.parse(runModule(project('2.1.0'), ['hook', 'gemini'], '2.1.0')), {}, 'nothing to say → empty object');
});

test('wiring: Codex, Gemini and Cursor get a session-start hook beside whatever is there', async () => {
  const { wireUpdate, unwireUpdate } = await import('../targets/update-wiring.js');
  for (const [target, file, event] of [['codex', '.codex/hooks.json', 'SessionStart'], ['gemini', '.gemini/settings.json', 'SessionStart'], ['cursor', '.cursor/hooks.json', 'sessionStart']]) {
    const cwd = mkdtempSync(join(tmpdir(), `rsc-wire-${target}-`));
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), JSON.stringify({ hooks: { [event]: [{ hooks: [{ type: 'command', command: 'node mine.mjs' }] }] } }));
    wireUpdate(target, cwd);
    wireUpdate(target, cwd); // idempotent
    const wired = JSON.parse(readFileSync(join(cwd, file), 'utf8')).hooks[event];
    assert.equal(wired.length, 2, `${target}: the user's hook plus one of ours`);
    assert.match(JSON.stringify(wired), new RegExp(`auto-update\\.mjs.*hook ${target}`));
    assert.ok(existsSync(join(cwd, '.rsc', 'auto-update.mjs')), `${target}: module copied`);
    unwireUpdate(target, cwd);
    const left = JSON.parse(readFileSync(join(cwd, file), 'utf8')).hooks[event];
    assert.deepEqual(left, [{ hooks: [{ type: 'command', command: 'node mine.mjs' }] }], `${target}: unwire leaves the user's hook`);
  }
});

test('wiring: an assistant with no hook still gets the module the agent is told to run', async () => {
  const { wireUpdate } = await import('../targets/update-wiring.js');
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-wire-aider-'));
  assert.equal(wireUpdate('aider', cwd).mode, 'agent');
  assert.ok(existsSync(join(cwd, '.rsc', 'auto-update.mjs')));
  assert.equal(wireUpdate('claude', cwd).mode, 'hook');
});

// OpenCode's first call is its title generator: a notice handed over only once never reached the
// agent (seen with OpenCode 1.18.34). So every call carries it, and says to mention it once.
test('OpenCode: the plugin hands the notice to every call, checked once, said once', async () => {
  const { wireUpdate } = await import('../targets/update-wiring.js');
  const p = project('2.1.0', { optOut: true });
  wireUpdate('opencode', p.root);
  const saved = { ...process.env };
  Object.assign(process.env, { RSC_NO_UPDATE_CHECK: '', RSC_LATEST_JSON: '', RSC_LATEST: '2.1.1' });
  try {
    const { RscUpdatePlugin } = await import(join(p.root, '.opencode', 'plugins', 'rsc-update.js'));
    const hooks = await RscUpdatePlugin({ directory: p.root });
    const first = { system: ['base'] };
    await hooks['experimental.chat.system.transform']({}, first);
    assert.match(first.system[1], /update available/);
    assert.match(first.system[1], /only in your first reply/);
    const second = { system: ['base'] };
    await hooks['experimental.chat.system.transform']({}, second);
    assert.equal(second.system[1], first.system[1], 'the agent call after the title call still gets it');
  } finally {
    process.env = saved;
  }
});

test('the rules file of an assistant without hooks tells the agent to run the module', async () => {
  const { applyInstall } = await import('../scripts/install-apply.js');
  for (const [target, file] of [['aider', 'CONVENTIONS.md'], ['windsurf', '.windsurf/rules/rsc-suggest.md']]) {
    const cwd = mkdtempSync(join(tmpdir(), `rsc-rules-${target}-`));
    await applyInstall({ skillIds: ['suggest'], target, cwd });
    assert.ok(existsSync(join(cwd, '.rsc', 'auto-update.mjs')), `${target}: the module is there to run`);
    const rules = readFileSync(join(cwd, ...file.split('/')), 'utf8');
    assert.match(rules, /node \.rsc\/auto-update\.mjs/, `${target}: the agent is told to run it`);
  }
  // Claude Code checks from its hook: its always-on body does not carry the instruction.
  assert.doesNotMatch(readFileSync(join(ROOT, 'skills', 'suggest', 'SKILL.md'), 'utf8'), /auto-update\.mjs/);
});
