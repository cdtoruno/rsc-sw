// rsc-sw has no channel back to upstream's published package: nothing it installs checks npm, nothing
// it runs launches an update, and nothing it tells an agent to run fetches `@ericrisco/rsc`. Each
// test below fails on upstream 4.2.1: the background auto-update, the registry lookup, the
// `npx @ericrisco/rsc` instructions in hooks, skills and commands, and a base materialized by upstream
// at the same version that the fork would otherwise keep reusing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { applyInstall, syncInstalled } from '../scripts/install-apply.js';
import { updateNotice } from '../targets/auto-update.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const UPSTREAM = /@ericrisco\/rsc\b(?!-harness)|registry\.npmjs\.org/;

function project(prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  spawnSync('git', ['init', '-q', root]);
  return root;
}
function pause(ms) { spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${ms})`]); }

// --- network and launch --------------------------------------------------------------------------

test('without RSC_LATEST or RSC_LATEST_JSON the update notice makes no network request', async () => {
  const root = project('rsc-sw-net-');
  mkdirSync(join(root, '.rsc'), { recursive: true });
  writeFileSync(join(root, '.rsc', '.version'), '4.2.1\n');
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { json: async () => ({ version: '9.9.9' }) }; };
  try {
    const notice = await updateNotice(root, { PATH: process.env.PATH });
    assert.equal(notice, '', 'nothing to say without a version handed in');
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls, 0, 'fetch was never called');
});

test('a newer release of the same major is announced, and nothing is launched or fetched', async () => {
  const root = project('rsc-sw-launch-');
  mkdirSync(join(root, '.rsc'), { recursive: true });
  writeFileSync(join(root, '.rsc', '.version'), '4.2.1\n');
  writeFileSync(join(root, '.rsc.json'), JSON.stringify({ version: 1, targets: ['claude'], skills: [] }));
  const sentinel = join(root, 'launched');
  const spy = join(root, 'spy.mjs');
  writeFileSync(spy, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, process.argv.slice(2).join(' '));\n`);
  const env = { PATH: process.env.PATH, RSC_LATEST: '4.3.0', RSC_AUTO_UPDATE_CMD: JSON.stringify([process.execPath, spy]) };

  // In process, with fetch spied.
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { json: async () => ({}) }; };
  let notice;
  try { notice = await updateNotice(root, env); } finally { globalThis.fetch = real; }
  assert.match(notice, /rsc 4\.3\.0 is out — you have 4\.2\.1/);
  assert.match(notice, /refresh the rsc-sw checkout \(git pull there\), then run in this project:\n  rsc-sw sync/);
  assert.doesNotMatch(notice, UPSTREAM);
  assert.equal(calls, 0, 'no registry lookup');

  // And the hook entry points every assistant runs: Claude's session start, the module as a hook.
  const suggest = join(root, 'suggest-SKILL.md'); writeFileSync(suggest, '# suggest\n');
  spawnSync(process.execPath, [join(ROOT, 'targets', 'session-start.mjs'), suggest, root], { encoding: 'utf8', env: { ...process.env, ...env, RSC_NO_UPDATE_CHECK: '' } });
  spawnSync(process.execPath, [join(ROOT, 'targets', 'auto-update.mjs'), 'hook', 'codex', root], { encoding: 'utf8', env: { ...process.env, ...env, RSC_NO_UPDATE_CHECK: '' } });
  pause(700); // upstream's launch was detached: give it the time to leave its footprint
  assert.equal(existsSync(sentinel), false, 'nothing was launched');
  assert.equal(existsSync(join(root, '.rsc', 'auto-update.json')), false, 'no background-update state');
  assert.equal(readFileSync(join(root, '.rsc', '.version'), 'utf8'), '4.2.1\n');
});

// --- the operational inventory -------------------------------------------------------------------

const TARGETS = ['claude', 'codex', 'gemini', 'antigravity'];
const SKILLS = ['suggest', 'worktrees', 'implement', 'specify', 'ship', 'review', 'asdd', 'harness', 'tasks', 'ftd'];

/**
 * Every file the harness acts on or hands to an agent: hooks (`.rsc/*.mjs`, the bootstrap), assistant
 * settings and hook files, rules/instruction blocks, commands, agents, plugins, the skill bodies an
 * agent reads (`.rsc/skills/**\/*.md`, minus eval fixtures, which quote what must NOT be done), and
 * the git hook. Snapshots (`.rsc/backups/`) and files that were already there are not the harness.
 */
function inventory(root, preexisting = new Map()) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join('/');
      if (entry.isDirectory()) {
        if (rel === '.git') { if (existsSync(join(abs, 'hooks', 'post-merge'))) out.push('.git/hooks/post-merge'); continue; }
        if (rel === '.rsc/backups' || entry.name === 'evals' || entry.name === 'node_modules') continue;
        walk(abs);
        continue;
      }
      if (preexisting.has(rel)) continue;
      if (rel.startsWith('.rsc/skills/') && !rel.endsWith('.md')) continue;
      out.push(rel);
    }
  };
  walk(root);
  return out;
}
function upstreamHits(root, files) {
  return files.filter((rel) => {
    try { return UPSTREAM.test(readFileSync(join(root, rel), 'utf8')); } catch { return false; }
  });
}

async function installEverywhere(root) {
  for (const target of TARGETS) await applyInstall({ cwd: root, home: root, target, skillIds: SKILLS });
}

test('a clean install for the four assistants leaves no instruction or lookup that reaches upstream', async () => {
  const root = project('rsc-sw-inventory-');
  const own = '# My notes\nWe used to run `npx @ericrisco/rsc sync` here.\n';
  writeFileSync(join(root, 'README.md'), own);
  const preexisting = new Map([['README.md', own]]);
  await installEverywhere(root);
  const files = inventory(root, preexisting);
  for (const must of ['.rsc/session-start.mjs', '.rsc/auto-update.mjs', '.claude/rsc-bootstrap.mjs', '.claude/settings.json',
    'AGENTS.md', 'GEMINI.md', '.rsc/skills/suggest/SKILL.md', '.rsc/skills/worktrees/references/orca.md']) {
    assert.ok(files.includes(must), `the inventory covers ${must} (it holds: ${files.length} files)`);
  }
  assert.ok(files.some((f) => f.startsWith('.claude/commands/')), 'commands are in the inventory');
  assert.ok(files.some((f) => f.startsWith('.claude/agents/')), 'agents are in the inventory');
  for (const hooks of ['.codex/hooks.json', '.gemini/settings.json']) assert.ok(files.includes(hooks), `hook config ${hooks} is in the inventory`);
  assert.ok(files.some((f) => f.startsWith('.agents/skills/')), 'antigravity skills are in the inventory');
  assert.deepEqual(upstreamHits(root, files), [], 'no operational file names the upstream package or registry');
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), own, "the user's own README is left exactly as it was");
});

test('the inventory check is not vacuous: an injected upstream command is caught; backups and own files are not', async () => {
  const root = project('rsc-sw-selftest-');
  await applyInstall({ cwd: root, home: root, target: 'claude', skillIds: ['suggest'] });
  const backup = join(root, '.rsc', 'backups', 'old', 'files'); mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, 'session-start.mjs'), 'npx @ericrisco/rsc@4.2.1 sync\n');
  const files = inventory(root);
  assert.deepEqual(upstreamHits(root, files), [], 'a historical backup is not the harness');
  const hook = join(root, '.rsc', 'session-start.mjs');
  writeFileSync(hook, `${readFileSync(hook, 'utf8')}\n// npx @ericrisco/rsc sync\n`);
  assert.deepEqual(upstreamHits(root, inventory(root)), ['.rsc/session-start.mjs']);
});

// --- a base materialized by upstream at the same version -----------------------------------------

// Upstream stamped each base `<version>:rsc` or `<version>:npx`. Same version, so without the fork's
// own mark in the stamp the fork would reuse those bases forever, `npx @ericrisco/rsc` and all.
for (const mark of ['rsc', 'npx']) {
  test(`an upstream ${VERSION}:${mark} base is refreshed by the first sync, and reused by the second`, async () => {
    const root = project(`rsc-sw-refresh-${mark}-`);
    const options = { cwd: root, home: root, target: 'gemini' };
    await applyInstall({ ...options, skillIds: ['suggest', 'worktrees'] });
    // Put the project back the way upstream left it: verbatim catalog text in the bases (upstream's
    // `npx` materialization), the md block built from it, and upstream's stamps.
    const skill = join(root, '.rsc', 'skills', 'suggest', 'SKILL.md');
    const upstreamLine = '\nRun `npx @ericrisco/rsc@4.2.1 sync` to rebuild.\n';
    writeFileSync(skill, readFileSync(join(ROOT, 'skills', 'suggest', 'SKILL.md'), 'utf8') + upstreamLine);
    const orca = join(root, '.rsc', 'skills', 'worktrees', 'references', 'orca.md');
    writeFileSync(orca, 'npx -y "@ericrisco/rsc@$rscVersion" sync\n');
    const gemini = join(root, 'GEMINI.md');
    writeFileSync(gemini, readFileSync(gemini, 'utf8').replace('<!-- rsc-suggest:end -->', `${upstreamLine}<!-- rsc-suggest:end -->`));
    const versions = join(root, '.rsc', '.base-versions.json');
    const stamps = JSON.parse(readFileSync(versions, 'utf8'));
    for (const id of Object.keys(stamps)) stamps[id] = `${VERSION}:${mark}`;
    writeFileSync(versions, JSON.stringify(stamps, null, 2));
    assert.ok(UPSTREAM.test(readFileSync(skill, 'utf8')) && UPSTREAM.test(readFileSync(gemini, 'utf8')));

    await syncInstalled(options);
    for (const file of [skill, orca, gemini]) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), UPSTREAM, `${relative(root, file)} is refreshed`);
    }
    assert.match(readFileSync(orca, 'utf8'), /^rsc-sw sync$/m);
    const first = { ino: statSync(skill).ino, text: readFileSync(skill, 'utf8'), stamps: readFileSync(versions, 'utf8') };
    assert.match(first.stamps, new RegExp(`"${VERSION.replace(/\./g, '\\.')}:sw1:(local|absent)"`));

    await syncInstalled(options);
    assert.equal(statSync(skill).ino, first.ino, 'the second sync reuses the base');
    assert.equal(readFileSync(skill, 'utf8'), first.text);
    assert.equal(readFileSync(versions, 'utf8'), first.stamps);
  });
}

// --- what a person reads -------------------------------------------------------------------------

test('the README and the installed recipes send nobody to npm for rsc', async () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /npx @ericrisco\/rsc|npm (?:i|install) -g @ericrisco\/rsc|@ericrisco\/rsc@/);
  assert.match(readme, /rsc-sw never updates itself/);
  assert.match(readme, /`rsc-sw` \(`@cdtoruno\/rsc-sw`\) is a personal fork of \[ericrisco\/rsc-harness\]/);
  assert.match(readFileSync(join(ROOT, 'LICENSE'), 'utf8'), /^Copyright \(c\) 2026 Eric Risco$/m);

  const root = project('rsc-sw-recipes-');
  await applyInstall({ cwd: root, home: root, target: 'claude', skillIds: ['suggest', 'worktrees'] });
  const orca = readFileSync(join(root, '.rsc', 'skills', 'worktrees', 'references', 'orca.md'), 'utf8');
  assert.match(orca, /^rsc-sw sync$/m, 'the Orca setup hook syncs with the fork');
  assert.match(orca, /catalogVersion/, 'and still checks the pinned version first');
  const suggest = readFileSync(join(root, '.rsc', 'skills', 'suggest', 'SKILL.md'), 'utf8');
  assert.match(suggest, /Name `rsc-sw sync`/, 'the clone rule names the fork\'s sync');
  for (const text of [orca, suggest]) assert.doesNotMatch(text, UPSTREAM);
});
