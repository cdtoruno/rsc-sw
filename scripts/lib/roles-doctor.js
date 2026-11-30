// roles-doctor.js — the `roles` section of `rsc-sw doctor` (rsc-sw fork, F4).
// Read-only and quota-free: `--version` of each CLI (never a model call), the mere existence of the
// local session files (never their content), and the validity of the role contracts. What breaks the
// three-role flow — a contract or a role skill gone — makes `ok` false, and with it `healthy`. A
// missing CLI or session is a warning: a CI box without credentials must not read as a broken harness.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Ajv from 'ajv';
import TOML from '@iarna/toml';
import { ROLE_SKILLS, ROLES_PACKAGE_DIR, formatRoles, parseRoles } from './roles-onboarding.js';

const CLIS = Object.freeze(['agy', 'claude', 'codex']);
const VERSION_LINE = 80;

function probeCli(bin, env) {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 2000, env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.error?.code === 'ENOENT') return { present: false, version: null };
  const line = String(res.stdout || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  return {
    present: true,
    version: !res.error && res.status === 0 && line ? line.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, VERSION_LINE) : null,
  };
}

// Only `existsSync`: a session file is a secret, and its content is never read or printed.
function authFiles(env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const codexHome = env.CODEX_HOME || join(home, '.codex');
  return {
    agy: [join(home, '.gemini', 'oauth_creds.json'), join(home, '.gemini', 'google_accounts.json'), join(home, '.gemini', 'antigravity')],
    claude: [join(home, '.claude', '.credentials.json'), join(home, '.claude.json')],
    codex: [join(codexHome, 'auth.json')],
  };
}

const CHECKS = {
  'esquema-revisor.json': (text) => { new Ajv({ allErrors: true }).compile(JSON.parse(text)); },
  'contratos/revisor.toml': (text) => {
    const toml = TOML.parse(text);
    if (typeof toml.developer_instructions !== 'string' || !toml.developer_instructions.trim()) throw new Error('developer_instructions is missing');
  },
  'contratos/ejecutor.md': (text) => { if (!text.trim()) throw new Error('empty'); },
};

function inspectContracts(dir) {
  const files = {};
  for (const [name, check] of Object.entries(CHECKS)) {
    const path = join(dir, name);
    if (!existsSync(path)) { files[name] = 'missing'; continue; }
    try { check(readFileSync(path, 'utf8')); files[name] = 'ok'; } catch { files[name] = 'invalid'; }
  }
  return { ok: Object.values(files).every((v) => v === 'ok'), files };
}

/**
 * @param {{ root: string, manifest: object|null, installedSkills: string[], env?: object }} input
 */
export function rolesDoctor({ root, manifest, installedSkills = [], env = process.env }) {
  let mapping = null;
  const problems = [];
  try { mapping = parseRoles(manifest?.roles); } catch {
    problems.push('.rsc.json declares roles that are not valid; run `rsc-sw onboard --roles …` again.');
  }
  const enabled = Boolean(manifest?.roles);
  const packageContracts = inspectContracts(ROLES_PACKAGE_DIR);
  if (!enabled) return { enabled: false, mapping: null, ok: true, contracts: { package: packageContracts }, problems: [], warnings: [] };
  const warnings = [];
  const clis = Object.fromEntries(CLIS.map((bin) => [bin, probeCli(bin, env)]));
  const files = authFiles(env);
  const auth = Object.fromEntries(CLIS.map((bin) => [bin, files[bin].some((f) => existsSync(f)) ? 'present' : 'missing']));
  for (const bin of CLIS) {
    if (!clis[bin].present) warnings.push(`CLI ${bin} not found on PATH (needed to run its role).`);
    else if (auth[bin] === 'missing') warnings.push(`CLI ${bin}: no local session found; log in before running its role.`);
  }
  const project = inspectContracts(join(root, '.rsc', 'roles'));
  if (!packageContracts.ok) problems.push('The rsc-sw package role contracts are missing or invalid; reinstall rsc-sw.');
  for (const [name, state] of Object.entries(project.files)) {
    if (state !== 'ok') problems.push(`.rsc/roles/${name} is ${state}; accept the onboarding plan again (rsc-sw onboard … --roles ${formatRoles(mapping)}).`);
  }
  const skills = Object.fromEntries(ROLE_SKILLS.map((id) => [id, installedSkills.includes(id) ? 'installed' : 'missing']));
  for (const [id, state] of Object.entries(skills)) {
    if (state === 'missing') problems.push(`Role skill ${id} is not installed; run \`rsc-sw add ${id}\` or accept the onboarding plan again.`);
  }
  return {
    enabled: true,
    mapping,
    ok: problems.length === 0,
    clis,
    auth,
    contracts: { package: packageContracts, project },
    skills,
    problems,
    warnings,
  };
}
