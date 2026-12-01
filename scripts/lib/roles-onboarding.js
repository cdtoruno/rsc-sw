// roles-onboarding.js — the `--roles` answer of `rsc-sw onboard` (rsc-sw fork, F4).
// One assistant per role: who orchestrates, who executes, who reviews read-only. `off` (the default)
// is the absence of the key, so a plan without roles keeps its record, and its id, exactly as before.
// Accepting a plan with roles copies the package contracts to `.rsc/roles/` (governed paths: backed up
// by the onboarding transaction and digested in its receipt). Spec: roles/README.md (D6: per project).

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROLE_NAMES = Object.freeze(['orquesta', 'ejecuta', 'revisa']);
export const ROLE_ASSISTANTS = Object.freeze(['gemini', 'antigravity', 'claude', 'codex']);
export const ROLE_SKILLS = Object.freeze(['ejecutar', 'orquestar', 'revisar']);
export const ROLES_PACKAGE_DIR = fileURLToPath(new URL('../../roles/', import.meta.url));
// What the project gets under `.rsc/roles/`, file by file (never a directory listing). `tareas/` and
// the writer lock are runtime state of `rsc-sw roles` and are never governed. The `.gitignore` is the
// same `*` `rsc-sw roles nueva` writes.
export const ROLES_GOVERNED_PATHS = Object.freeze([
  '.rsc/roles/.gitignore',
  '.rsc/roles/contratos/ejecutor.md',
  '.rsc/roles/contratos/revisor.toml',
  '.rsc/roles/esquema-revisor.json',
]);
const ROLES_IGNORE = '*\n';

/**
 * `off` or absent → null. Otherwise `assistant:role` pairs, comma separated, every role exactly once.
 * Returns `{ orquesta, ejecuta, revisa }`; throws `invalid roles: …` (the caller turns it into
 * RSC_ONBOARDING_INVALID). A string or an already-parsed mapping (a stored record) are both accepted.
 */
export function parseRoles(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return parseRoles(ROLE_NAMES.map((role) => `${value[role]}:${role}`).join(','));
  }
  const text = String(value).trim().toLowerCase();
  if (!text || text === 'off') return null;
  const usage = `expected off or ${ROLE_NAMES.map((r) => `<${ROLE_ASSISTANTS.join('|')}>:${r}`).join(',')}`;
  const mapping = {};
  for (const pair of text.split(',').map((part) => part.trim())) {
    const match = /^([a-z]+):([a-z]+)$/.exec(pair);
    if (!match) throw new Error(`invalid roles: ${JSON.stringify(pair.slice(0, 40))} is not assistant:role; ${usage}`);
    const [, assistant, role] = match;
    if (!ROLE_ASSISTANTS.includes(assistant)) throw new Error(`invalid roles: unknown assistant ${JSON.stringify(assistant.slice(0, 20))}; ${usage}`);
    if (!ROLE_NAMES.includes(role)) throw new Error(`invalid roles: unknown role ${JSON.stringify(role.slice(0, 20))}; ${usage}`);
    if (mapping[role]) throw new Error(`invalid roles: ${role} is assigned twice; ${usage}`);
    mapping[role] = assistant;
  }
  const missing = ROLE_NAMES.filter((role) => !mapping[role]);
  if (missing.length) throw new Error(`invalid roles: missing ${missing.join(', ')}; ${usage}`);
  return Object.fromEntries(ROLE_NAMES.map((role) => [role, mapping[role]]));
}

/** The flag value for a mapping, always in the order orquesta, ejecuta, revisa; `off` for none. */
export const formatRoles = (mapping) => (mapping ? ROLE_NAMES.map((role) => `${mapping[role]}:${role}`).join(',') : 'off');

// No symlink (dangling too) anywhere inside a directory a previous receipt governed as a whole.
function assertNoLinkInside(dir, rel) {
  for (const name of readdirSync(dir)) {
    const stat = lstatSync(join(dir, name));
    if (stat.isSymbolicLink()) throw new Error(`RSC_ROOT_AMBIGUOUS: roles path goes through a symlink: ${rel}${name}`);
    if (stat.isDirectory()) assertNoLinkInside(join(dir, name), `${rel}${name}/`);
  }
}

/**
 * Refuses any symlink (dangling too) on the way to a governed roles path, an ancestor that is not a
 * directory and a target that is not a regular file. Walked with lstat from the real project root.
 * `extra` adds the roles paths of a previous receipt (a `…/` entry is a directory governed whole, as
 * `.rsc/roles/contratos/` once was): they are snapshotted and rolled back by the same transaction.
 * Throws `RSC_ROOT_AMBIGUOUS: …`, like the other managed-path checks of the onboarding.
 */
export function assertRolesTargets(cwd, extra = []) {
  const root = realpathSync(cwd);
  for (const rel of new Set([...ROLES_GOVERNED_PATHS, ...extra])) {
    const isDir = rel.endsWith('/');
    const parts = rel.replace(/\/$/, '').split('/');
    let cursor = root;
    for (let i = 0; i < parts.length; i++) {
      cursor = join(cursor, parts[i]);
      let stat;
      try { stat = lstatSync(cursor); } catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error(`RSC_ROOT_AMBIGUOUS: roles path goes through a symlink: ${parts.slice(0, i + 1).join('/')}`);
      const last = i === parts.length - 1;
      if (!last && !stat.isDirectory()) throw new Error(`RSC_ROOT_AMBIGUOUS: roles path has a non-directory ancestor: ${parts.slice(0, i + 1).join('/')}`);
      if (last && isDir) {
        if (!stat.isDirectory()) throw new Error(`RSC_ROOT_AMBIGUOUS: roles path is not a directory: ${rel}`);
        assertNoLinkInside(cursor, rel);
      } else if (last && !stat.isFile()) throw new Error(`RSC_ROOT_AMBIGUOUS: roles path is not a regular file: ${rel}`);
    }
  }
}

// A temp file created exclusively next to the target, then renamed over it: never written through a link.
function writeGoverned(path, data) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, data, { flag: 'wx' });
  try { renameSync(tmp, path); } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Copies the package contracts and schema into `<cwd>/.rsc/roles/`. Called inside the transaction. */
export function materializeRoles(cwd) {
  assertRolesTargets(cwd);
  mkdirSync(join(cwd, '.rsc', 'roles', 'contratos'), { recursive: true });
  for (const rel of ROLES_GOVERNED_PATHS) {
    const inside = rel.slice('.rsc/roles/'.length);
    writeGoverned(join(cwd, rel), inside === '.gitignore' ? ROLES_IGNORE : readFileSync(join(ROLES_PACKAGE_DIR, inside)));
  }
}
