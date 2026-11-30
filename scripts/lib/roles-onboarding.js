// roles-onboarding.js — the `--roles` answer of `rsc-sw onboard` (rsc-sw fork, F4).
// One assistant per role: who orchestrates, who executes, who reviews read-only. `off` (the default)
// is the absence of the key, so a plan without roles keeps its record, and its id, exactly as before.
// Accepting a plan with roles copies the package contracts to `.rsc/roles/` (governed paths: backed up
// by the onboarding transaction and digested in its receipt). Spec: roles/README.md (D6: per project).

import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROLE_NAMES = Object.freeze(['orquesta', 'ejecuta', 'revisa']);
export const ROLE_ASSISTANTS = Object.freeze(['gemini', 'antigravity', 'claude', 'codex']);
export const ROLE_SKILLS = Object.freeze(['ejecutar', 'orquestar', 'revisar']);
export const ROLES_PACKAGE_DIR = fileURLToPath(new URL('../../roles/', import.meta.url));
// What the project gets under `.rsc/roles/`. `tareas/` and the writer lock are runtime state of
// `rsc-sw roles` and are never governed. The `.gitignore` is the same `*` `rsc-sw roles nueva` writes.
export const ROLES_GOVERNED_PATHS = Object.freeze(['.rsc/roles/.gitignore', '.rsc/roles/contratos/', '.rsc/roles/esquema-revisor.json']);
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

/** Copies the package contracts and schema into `<cwd>/.rsc/roles/`. Called inside the transaction. */
export function materializeRoles(cwd) {
  const dir = join(cwd, '.rsc', 'roles');
  mkdirSync(join(dir, 'contratos'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), ROLES_IGNORE);
  for (const name of readdirSync(join(ROLES_PACKAGE_DIR, 'contratos'))) {
    copyFileSync(join(ROLES_PACKAGE_DIR, 'contratos', name), join(dir, 'contratos', name));
  }
  copyFileSync(join(ROLES_PACKAGE_DIR, 'esquema-revisor.json'), join(dir, 'esquema-revisor.json'));
}
