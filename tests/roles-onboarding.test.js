// roles-onboarding.test.js — `onboard --roles` and the `roles` section of `doctor` (rsc-sw F4).
// Every repo, fake CLI and synthetic HOME lives under a path with spaces; the real HOME is never
// read and no model is ever called (the fake CLIs only answer `--version`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from './helpers/scratch.js';
import { buildOnboardingPlan, identifyPlan, normalizeOnboarding, scanProject } from '../scripts/lib/onboarding.js';
import { verifyOnboarding } from '../scripts/lib/onboarding-apply.js';
import { readManifest, writeManifest } from '../scripts/lib/manifest-file.js';
import { formatRoles, parseRoles } from '../scripts/lib/roles-onboarding.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts', 'rsc.js');
const MAPPING = 'gemini:orquesta,claude:ejecuta,codex:revisa';
const BASE = ['--technical-level', 'technical', '--software-scope', 'small', '--workflow', 'main', '--goal', 'A calculator', '--target', 'claude'];
const WITH_ROLES = [...BASE, '--roles', MAPPING];
const posix = process.platform !== 'win32';

const fresh = (prefix = 'roles onboard ') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
};
const run = (cwd, args, env = {}) => spawnSync(process.execPath, [CLI, ...args], {
  cwd, encoding: 'utf8', env: { ...process.env, RSC_NO_UPDATE_CHECK: '1', ...env },
});
const planId = (cwd, args) => run(cwd, ['onboard', ...args]).stdout.match(/Plan id: ([a-f0-9]{64})/)?.[1];
const accept = (cwd, args = WITH_ROLES) => run(cwd, ['onboard', ...args, '--accept-plan', planId(cwd, args)]);

// Every file and directory under `dir`, `.git` included, with its size and mtime: "writes nothing".
function snapshot(dir) {
  const out = [];
  const visit = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const s = statSync(p);
      out.push(`${p}|${s.isDirectory() ? 'd' : s.size}|${s.mtimeMs}`);
      if (s.isDirectory()) visit(p);
    }
  };
  visit(dir);
  return out;
}

// Synthetic PATH: fake agy/claude/codex that only print a version, plus git. Synthetic HOME.
const SANDBOX = mkdtempSync(join(tmpdir(), 'roles doctor sandbox '));
const GIT = posix ? execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim() : null;
// The shape each real CLI prints for `--version`.
const VERSION_OUT = { agy: '9.9.9', claude: '9.9.9 (Claude Code)', codex: 'codex-cli 9.9.9' };
function toolDir(name, clis, salida = (bin) => `echo "${VERSION_OUT[bin]}"`) {
  const dir = join(SANDBOX, name);
  mkdirSync(dir, { recursive: true });
  if (GIT) symlinkSync(GIT, join(dir, 'git'));
  for (const bin of clis) {
    writeFileSync(join(dir, bin), `#!/bin/sh\nif [ "$1" = "--version" ]; then\n${salida(bin)}\nexit 0\nfi\necho "unexpected call" >&2\nexit 9\n`);
    chmodSync(join(dir, bin), 0o755);
  }
  return dir;
}
function home(name, withAuth) {
  const dir = join(SANDBOX, name);
  mkdirSync(dir, { recursive: true });
  if (withAuth) {
    mkdirSync(join(dir, '.gemini'), { recursive: true });
    mkdirSync(join(dir, '.claude'), { recursive: true });
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, '.gemini', 'oauth_creds.json'), '{"secret":"never-printed-gemini"}');
    writeFileSync(join(dir, '.claude', '.credentials.json'), '{"secret":"never-printed-claude"}');
    writeFileSync(join(dir, '.codex', 'auth.json'), '{"secret":"never-printed-codex"}');
  }
  return dir;
}
const WITH_CLIS = posix ? toolDir('with clis', ['agy', 'claude', 'codex']) : null;
const NO_CLIS = posix ? toolDir('no clis', []) : null;
const HOME_AUTH = home('home with auth', true);
const HOME_EMPTY = home('home empty', false);
const GOVERNED = ['.rsc/roles/.gitignore', '.rsc/roles/contratos/ejecutor.md', '.rsc/roles/contratos/revisor.toml', '.rsc/roles/esquema-revisor.json'];
const doctorEnv = (path, homeDir) => ({ PATH: path, HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: '' });
const doctorJson = (cwd, env) => {
  const r = run(cwd, ['doctor', '--target', 'claude', '--json'], env);
  return { status: r.status, report: JSON.parse(r.stdout), stderr: r.stderr };
};

test('roles 1: parseRoles accepts the three roles once each and formats them in a fixed order', () => {
  assert.equal(parseRoles(undefined), null);
  assert.equal(parseRoles('off'), null);
  assert.equal(parseRoles(' OFF '), null);
  assert.deepEqual(parseRoles(MAPPING), { orquesta: 'gemini', ejecuta: 'claude', revisa: 'codex' });
  assert.deepEqual(parseRoles('codex:revisa, antigravity:orquesta,claude:ejecuta'), { orquesta: 'antigravity', ejecuta: 'claude', revisa: 'codex' });
  assert.deepEqual(parseRoles({ orquesta: 'gemini', ejecuta: 'claude', revisa: 'codex' }), parseRoles(MAPPING));
  assert.equal(formatRoles(parseRoles('codex:revisa,claude:ejecuta,gemini:orquesta')), MAPPING);
  assert.equal(formatRoles(null), 'off');
  for (const bad of ['foo:bar', 'gemini:orquesta', 'gemini:orquesta,claude:ejecuta,codex:revisa,codex:revisa',
    'cursor:orquesta,claude:ejecuta,codex:revisa', 'gemini=orquesta,claude:ejecuta,codex:revisa', 'gemini:verifica,claude:ejecuta,codex:revisa']) {
    assert.throws(() => parseRoles(bad), /invalid roles/, bad);
  }
});

test('roles 2: without --accept-plan the plan shows capability/roles and the three skills, and writes nothing', () => {
  const cwd = fresh();
  const before = snapshot(cwd);
  const r = run(cwd, ['onboard', ...WITH_ROLES]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^RSC_ONBOARDING_PLAN$/m);
  assert.match(r.stdout, /^ {2}\+ capability\/roles — Three-role flow \(--roles gemini:orquesta,claude:ejecuta,codex:revisa\)/m);
  for (const id of ['orquestar', 'ejecutar', 'revisar']) assert.match(r.stdout, new RegExp(`^ {2}\\+ skill/${id} — Role skill`, 'm'));
  for (const path of GOVERNED) {
    assert.ok(r.stdout.split('\n').includes(`  ${path}`), `managed path ${path}`);
  }
  assert.match(r.stdout, /Accept exactly this plan: .* --roles gemini:orquesta,claude:ejecuta,codex:revisa --target claude --accept-plan [a-f0-9]{64}$/m);
  assert.deepEqual(snapshot(cwd), before, 'onboard without --accept-plan must not write a single file');
});

test('roles 3: --roles off (or absent) is the plan it always was: same id, roles excluded, no key', () => {
  const dir = fresh();
  const answers = { technicalLevel: 'technical', softwareScope: 'small', goal: 'A calculator', targets: ['claude'] };
  const none = buildOnboardingPlan(normalizeOnboarding(answers), scanProject(dir));
  const off = buildOnboardingPlan(normalizeOnboarding({ ...answers, roles: 'off' }), scanProject(dir));
  assert.deepEqual(off, none);
  assert.equal(identifyPlan(off), identifyPlan(none));
  assert.ok(!('roles' in none.record));
  assert.equal(none.decisions.find((d) => d.kind === 'capability' && d.id === 'roles').state, 'excluded');
  assert.ok(!none.policy.skills.includes('orquestar'));
  assert.ok(!none.governedPaths.some((p) => p.startsWith('.rsc/roles/')));
  const on = buildOnboardingPlan(normalizeOnboarding({ ...answers, roles: MAPPING }), scanProject(dir));
  assert.notEqual(identifyPlan(on), identifyPlan(none));
  const out = run(dir, ['onboard', ...BASE, '--roles', 'off']).stdout;
  assert.match(out, /^ {2}× capability\/roles — The three-role flow is off/m);
  assert.doesNotMatch(out.split('\n').find((l) => l.startsWith('Accept exactly')), /--roles/);
  assert.equal(planId(dir, [...BASE, '--roles', 'off']), planId(dir, BASE));
});

test('roles 4: an invalid --roles exits 2 with RSC_ONBOARDING_INVALID and writes nothing', () => {
  const cwd = fresh();
  const before = snapshot(cwd);
  for (const bad of ['foo:bar', 'gemini:orquesta', 'claude:ejecuta,claude:ejecuta,codex:revisa']) {
    const plan = run(cwd, ['onboard', ...BASE, '--roles', bad]);
    assert.equal(plan.status, 2, bad);
    assert.match(plan.stderr, /^RSC_ONBOARDING_INVALID: invalid roles/m, bad);
    const accepted = run(cwd, ['onboard', ...BASE, '--roles', bad, '--accept-plan', 'a'.repeat(64)]);
    assert.equal(accepted.status, 2, bad);
  }
  assert.deepEqual(snapshot(cwd), before);
});

test('roles 5: --accept-plan installs the role skills, records the roles, materializes the contracts and verifies', () => {
  const cwd = fresh();
  const r = accept(cwd);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^RSC_ONBOARDING_READY [a-f0-9]{64}$/m);
  const manifest = readManifest(cwd);
  assert.deepEqual(manifest.roles, { orquesta: 'gemini', ejecuta: 'claude', revisa: 'codex' });
  for (const id of ['orquestar', 'ejecutar', 'revisar']) {
    assert.ok(manifest.skills.includes(id), `manifest skill ${id}`);
    assert.ok(existsSync(join(cwd, '.claude', 'skills', id, 'SKILL.md')), `installed skill ${id}`);
  }
  for (const rel of ['contratos/ejecutor.md', 'contratos/revisor.toml', 'esquema-revisor.json']) {
    assert.equal(readFileSync(join(cwd, '.rsc', 'roles', rel), 'utf8'), readFileSync(join(ROOT, 'roles', rel), 'utf8'), rel);
  }
  assert.equal(readFileSync(join(cwd, '.rsc', 'roles', '.gitignore'), 'utf8'), '*\n');
  assert.deepEqual(verifyOnboarding(cwd, manifest.onboarding.plan, manifest.onboarding.acceptedPlanId), []);
  for (const path of GOVERNED) assert.ok(Object.keys(manifest.onboarding.artifactDigests).includes(path), path);
  // The roles survive an install that rewrites the manifest (recordInManifest).
  const added = run(cwd, ['add', 'ftd', '--target', 'claude']);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  assert.deepEqual(readManifest(cwd).roles, manifest.roles);
  // Accepting the same plan again is idempotent (the transaction holds the materialized contracts).
  assert.equal(accept(cwd).status, 0);
});

test('roles 6: doctor after onboarding is healthy and reports CLIs, auth and contracts without spending quota', { skip: !posix }, () => {
  const cwd = fresh();
  assert.equal(accept(cwd).status, 0);
  const { status, report } = doctorJson(cwd, doctorEnv(WITH_CLIS, HOME_AUTH));
  assert.equal(status, 0);
  assert.equal(report.healthy, true);
  const roles = report.roles;
  assert.equal(roles.enabled, true);
  assert.deepEqual(roles.mapping, { orquesta: 'gemini', ejecuta: 'claude', revisa: 'codex' });
  for (const bin of ['agy', 'claude', 'codex']) {
    assert.deepEqual(roles.clis[bin], { present: true, version: '9.9.9' });
    assert.equal(roles.auth[bin], 'present');
  }
  assert.equal(roles.contracts.project.ok, true);
  assert.equal(roles.contracts.package.ok, true);
  assert.deepEqual(roles.skills, { ejecutar: 'installed', orquestar: 'installed', revisar: 'installed' });
  assert.deepEqual(roles.warnings, []);
  assert.deepEqual(roles.problems, []);
  const text = run(cwd, ['doctor', '--target', 'claude'], doctorEnv(WITH_CLIS, HOME_AUTH));
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^Harness health: healthy$/m);
  assert.match(text.stdout, /^Roles: ok \(gemini:orquesta,claude:ejecuta,codex:revisa\)$/m);
  assert.doesNotMatch(text.stdout + JSON.stringify(report), /never-printed/, 'a session file is never read or printed');
});

test('roles 7: missing CLIs or sessions are warnings, never a false red', { skip: !posix }, () => {
  const cwd = fresh();
  assert.equal(accept(cwd).status, 0);
  const noAuth = doctorJson(cwd, doctorEnv(WITH_CLIS, HOME_EMPTY));
  assert.equal(noAuth.report.healthy, true);
  assert.equal(noAuth.status, 0);
  for (const bin of ['agy', 'claude', 'codex']) assert.equal(noAuth.report.roles.auth[bin], 'missing');
  assert.equal(noAuth.report.roles.warnings.length, 3);
  assert.match(noAuth.report.roles.warnings.join('\n'), /CLI codex: no local session found/);
  const noClis = doctorJson(cwd, doctorEnv(NO_CLIS, HOME_AUTH));
  assert.equal(noClis.report.healthy, true);
  assert.equal(noClis.status, 0);
  for (const bin of ['agy', 'claude', 'codex']) assert.deepEqual(noClis.report.roles.clis[bin], { present: false, version: null });
  assert.match(noClis.report.roles.warnings.join('\n'), /CLI agy not found on PATH/);
});

test('roles 8: a missing or corrupt materialized contract makes doctor unhealthy', { skip: !posix }, () => {
  const cwd = fresh();
  assert.equal(accept(cwd).status, 0);
  const env = doctorEnv(WITH_CLIS, HOME_AUTH);
  const cases = [
    ['contratos/ejecutor.md', (p) => rmSync(p), 'missing'],
    ['contratos/ejecutor.md', (p) => writeFileSync(p, '  \n'), 'invalid'],
    ['esquema-revisor.json', (p) => writeFileSync(p, '{ not json'), 'invalid'],
    ['esquema-revisor.json', (p) => writeFileSync(p, '{"type":"no-such-type"}'), 'invalid'],
    ['contratos/revisor.toml', (p) => writeFileSync(p, 'developer_instructions = [unclosed'), 'invalid'],
    ['contratos/revisor.toml', (p) => writeFileSync(p, 'name = "x"\n'), 'invalid'],
  ];
  for (const [rel, damage, state] of cases) {
    const path = join(cwd, '.rsc', 'roles', rel);
    const original = readFileSync(join(ROOT, 'roles', rel), 'utf8');
    damage(path);
    const { status, report } = doctorJson(cwd, env);
    assert.equal(report.roles.contracts.project.ok, false, rel);
    assert.equal(report.roles.contracts.project.files[rel], state, rel);
    assert.equal(report.roles.ok, false, rel);
    assert.equal(report.healthy, false, rel);
    assert.equal(status, 1, rel);
    writeFileSync(path, original);
    assert.equal(doctorJson(cwd, env).report.healthy, true, `${rel} restored`);
  }
});

test('roles 9: roles declared without the onboarding (no skills, no contracts) are reported broken', { skip: !posix }, () => {
  const cwd = fresh();
  assert.equal(accept(cwd, BASE).status, 0);
  const env = doctorEnv(WITH_CLIS, HOME_AUTH);
  const off = doctorJson(cwd, env);
  assert.equal(off.report.healthy, true);
  assert.equal(off.report.roles.enabled, false);
  assert.equal(off.report.roles.clis, undefined, 'no CLI is probed when the roles are off');
  const manifest = readManifest(cwd);
  writeManifest(cwd, { ...manifest, roles: { orquesta: 'gemini', ejecuta: 'claude', revisa: 'codex' } });
  const on = doctorJson(cwd, env);
  assert.equal(on.report.roles.enabled, true);
  assert.equal(on.report.healthy, false);
  assert.deepEqual(on.report.roles.skills, { ejecutar: 'missing', orquestar: 'missing', revisar: 'missing' });
  assert.equal(on.report.roles.contracts.project.ok, false);
});

test('roles 10: .rsc.json keeps a well-formed roles mapping and drops a malformed one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roles manifest '));
  writeManifest(dir, { targets: ['claude'], skills: ['orient'], roles: { revisa: 'codex', orquesta: 'gemini', ejecuta: 'claude' } });
  assert.deepEqual(readManifest(dir).roles, { orquesta: 'gemini', ejecuta: 'claude', revisa: 'codex' });
  const text = readFileSync(join(dir, '.rsc.json'), 'utf8');
  assert.ok(text.indexOf('"roles"') > text.indexOf('"agents"'));
  writeFileSync(join(dir, '.rsc.json'), JSON.stringify({ targets: ['claude'], skills: ['orient'], roles: ['gemini'] }));
  assert.equal(readManifest(dir).roles, undefined);
  writeFileSync(join(dir, '.rsc.json'), JSON.stringify({ targets: ['claude'], skills: ['orient'], roles: { orquesta: 'gemini' } }));
  assert.equal(readManifest(dir).roles, undefined);
});

test('roles 11: reassess repeats --roles in the plan it proposes', () => {
  const cwd = fresh();
  assert.equal(accept(cwd).status, 0);
  mkdirSync(join(cwd, 'src'));
  for (let i = 0; i < 6; i++) writeFileSync(join(cwd, 'src', `m${i}.js`), `export const v${i} = ${i};\n`);
  const r = run(cwd, ['reassess']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /RSC_REASSESSMENT_RECOMMENDED/);
  assert.match(r.stdout, /^rsc-sw onboard .* --roles gemini:orquesta,claude:ejecuta,codex:revisa --target claude$/m);
  // A tampered committed mapping is never echoed into a command an agent will run.
  writeManifest(cwd, { ...readManifest(cwd), roles: { orquesta: 'gemini; touch pwned', ejecuta: 'claude', revisa: 'codex' } });
  const tampered = run(cwd, ['reassess']);
  assert.equal(tampered.status, 0, tampered.stderr);
  assert.doesNotMatch(tampered.stdout, /--roles|pwned/);
});

test('roles 12: a symlink on any governed roles path is refused (RSC_ROOT_AMBIGUOUS) and nothing outside is written', () => {
  if (process.platform === 'win32') return;
  const outside = mkdtempSync(join(tmpdir(), 'roles outside '));
  for (const rel of GOVERNED) {
    for (const kind of ['file', 'dangling']) {
      const cwd = fresh();
      const link = join(cwd, rel);
      mkdirSync(join(link, '..'), { recursive: true });
      const victim = join(outside, `${kind}-${rel.replace(/[/.]/g, '_')}`);
      if (kind === 'file') writeFileSync(victim, 'victim\n');
      symlinkSync(victim, link);
      const r = accept(cwd);
      assert.notEqual(r.status, 0, `${rel} (${kind})`);
      assert.match(r.stderr, /RSC_ROOT_AMBIGUOUS/, `${rel} (${kind}): ${r.stderr}`);
      if (kind === 'file') assert.equal(readFileSync(victim, 'utf8'), 'victim\n', rel);
      else assert.equal(existsSync(victim), false, rel);
    }
  }
  const cwd = fresh();
  const dir = join(outside, 'roles dir');
  mkdirSync(dir);
  mkdirSync(join(cwd, '.rsc'));
  symlinkSync(dir, join(cwd, '.rsc', 'roles'));
  const r = accept(cwd);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /RSC_ROOT_AMBIGUOUS/);
  assert.deepEqual(readdirSync(dir), []);
  // A clean project gets exactly the governed contracts, nothing listed from the package directory.
  const ok = fresh();
  assert.equal(accept(ok).status, 0);
  assert.deepEqual(readdirSync(join(ok, '.rsc', 'roles', 'contratos')).sort(), ['ejecutor.md', 'revisor.toml']);
});

test('roles 14: turning roles off with a linked contract of the previous receipt fails before the backup and keeps the link', () => {
  if (process.platform === 'win32') return;
  const outside = mkdtempSync(join(tmpdir(), 'roles outside off '));
  const backups = (cwd) => (existsSync(join(cwd, '.rsc', 'backups')) ? readdirSync(join(cwd, '.rsc', 'backups')).sort() : []);
  const refused = (cwd, link, victim, kind, label) => {
    const before = backups(cwd);
    const r = accept(cwd, BASE);
    assert.notEqual(r.status, 0, `${label} (${kind})`);
    assert.match(r.stderr, /RSC_ROOT_AMBIGUOUS/, `${label} (${kind}): ${r.stderr}`);
    assert.deepEqual(backups(cwd), before, `${label} (${kind}): no backup was created`);
    assert.ok(lstatSync(link).isSymbolicLink(), `${label} (${kind}): the link itself is kept`);
    assert.equal(readlinkSync(link), victim, `${label} (${kind})`);
    if (kind === 'file') assert.equal(readFileSync(victim, 'utf8'), 'victim\n');
    else assert.equal(existsSync(victim), false);
  };
  for (const kind of ['file', 'dangling']) {
    // The previous receipt governs the four files; one of them is now a link.
    const cwd = fresh();
    assert.equal(accept(cwd).status, 0);
    const link = join(cwd, '.rsc', 'roles', 'contratos', 'ejecutor.md');
    const victim = join(outside, `${kind} ejecutor.md`);
    if (kind === 'file') writeFileSync(victim, 'victim\n');
    rmSync(link);
    symlinkSync(victim, link);
    refused(cwd, link, victim, kind, 'contract file');
    // An older receipt that governed `.rsc/roles/contratos/` as a directory: a link inside it.
    const old = fresh();
    assert.equal(accept(old).status, 0);
    const manifest = readManifest(old);
    const governed = manifest.onboarding.plan.governedPaths.filter((path) => !path.startsWith('.rsc/roles/contratos/'));
    writeManifest(old, { ...manifest, onboarding: { ...manifest.onboarding, plan: { ...manifest.onboarding.plan, governedPaths: [...governed, '.rsc/roles/contratos/'] } } });
    const inner = join(old, '.rsc', 'roles', 'contratos', 'extra.md');
    const innerVictim = join(outside, `${kind} extra.md`);
    if (kind === 'file') writeFileSync(innerVictim, 'victim\n');
    symlinkSync(innerVictim, inner);
    refused(old, inner, innerVictim, kind, 'contratos/ directory');
  }
  // Without links, turning roles off is accepted.
  const clean = fresh();
  assert.equal(accept(clean).status, 0);
  const off = accept(clean, BASE);
  assert.equal(off.status, 0, off.stdout + off.stderr);
});

test('roles 13: doctor publishes only the numeric version, never other --version output', () => {
  if (process.platform === 'win32') return;
  const marker = `MARCADOR-${randomBytes(6).toString('hex')}`;
  const notice = `aviso ${marker}: actualiza desde 1.2.3`;
  const dir = toolDir('marker clis', ['agy', 'claude', 'codex'], (bin) => ({
    agy: `echo "${notice}"\necho "agy 9.9.9-${marker}"\necho "${marker}" >&2`,
    claude: `echo "${notice}"\necho "${marker}" >&2`,
    codex: `echo "${VERSION_OUT.codex}"`,
  })[bin]);
  const cwd = fresh();
  assert.equal(accept(cwd).status, 0);
  const env = doctorEnv(dir, HOME_AUTH);
  const json = run(cwd, ['doctor', '--target', 'claude', '--json'], env);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.roles.clis.agy, { present: true, version: '9.9.9' });
  assert.deepEqual(report.roles.clis.claude, { present: true, version: null });
  assert.deepEqual(report.roles.clis.codex, { present: true, version: '9.9.9' });
  assert.ok(report.roles.warnings.includes('CLI claude: --version output not recognized.'), JSON.stringify(report.roles.warnings));
  const text = run(cwd, ['doctor', '--target', 'claude'], env);
  for (const out of [json.stdout, json.stderr, text.stdout, text.stderr]) assert.equal(out.includes(marker), false);
});

test('gates-doctor: versionDe keeps only the numeric triple of a recognised --version line', async () => {
  const { versionDe } = await import('../scripts/lib/roles-doctor.js');
  assert.equal(versionDe('agy', 'aviso MARCADOR: actualiza desde 1.2.3\nagy 9.9.9\n'), '9.9.9');
  assert.equal(versionDe('agy', 'aviso MARCADOR: actualiza desde 1.2.3\n'), null);
  assert.equal(versionDe('agy', 'agy fake 9.9.9'), null);
  assert.equal(versionDe('claude', '2.0.14 (Claude Code)'), '2.0.14');
  assert.equal(versionDe('codex', 'codex-cli 0.46.0'), '0.46.0');
  assert.equal(versionDe('agy', 'agy 9.9.9-MARCADOR'), '9.9.9');
  assert.equal(versionDe('agy', '9.9.9-MARCADOR'), '9.9.9');
  assert.equal(versionDe('codex', 'codex-cli 0.46.0-alpha.3'), '0.46.0');
  assert.equal(versionDe('agy', 'agy 9.9.9-'), null);
  assert.equal(versionDe('agy', 'agy 9.9.9-MARCADOR_123'), null, 'an underscore is outside the accepted suffix');
  assert.equal(versionDe('agy', ''), null);
});
