// roles.js — `rsc-sw roles …`: Gemini orchestrates, Claude executes, Codex reviews read-only.
// The hard rules live here, not in a prompt: 3 rounds, the convergence brake, an approved plan with
// its SHA-256 in high risk (R19), one writer, a model-free precheck, a read-only reviewer and a
// verdict computed by this script (finding-verifier). Errors go to stderr as `RSC_ROLES_<CODE> …`.
// Exit codes: 0 APTO/ok, 1 NO_APTO or precheck blockers, 3 INCONCLUSO, 2 operational/integrity error.
// Spec: roles/README.md.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import TOML from '@iarna/toml';
import * as G from './roles-gates.js';
import * as P from './roles-precheck.js';

// fileURLToPath, never `.pathname`: the package may live under a path with spaces.
const ROLES = fileURLToPath(new URL('../../roles/', import.meta.url));
const ESQUEMA = join(ROLES, 'esquema-revisor.json');
const BUF = 256 * 1024 * 1024;
const SALIDA = { APTO: 0, NO_APTO: 1, INCONCLUSO: 3 };
const DEFECTOS = {
  ejecutor: { modelo: 'claude-opus-5-5', esfuerzo: 'high' },
  revisor: { modelo: 'gpt-6.2-astra', esfuerzo: 'high' },
};

const AYUDA = [
  'Use: rsc-sw roles <command> <id> [options]',
  '  nueva <id> [--objetivo "..."] [--riesgo normal|alto] [--base <ref>] [--rutas a,b]',
  '  plan <id> [--ronda N] [--modelo M] [--esfuerzo E]',
  '  ejecutar <id> --ronda N [--forzar-convergencia] [--modelo M] [--esfuerzo E]',
  '  precheck <id> [--ronda N] [--test-cmd "..."] [--skip-tests]',
  '  revisar <id> --ronda N [--modo codigo|plan] [--modelo M] [--esfuerzo E]',
  '  estado <id> [--json]',
  '  verificar-sello <id>',
  'Exit: 0 APTO/ok · 1 NO_APTO or precheck blockers · 3 INCONCLUSO · 2 error. Guide: roles/README.md',
].join('\n');

const decir = (s) => process.stdout.write(`${s}\n`);
function fallo(code, mensaje) {
  process.stderr.write(`${code} ${mensaje}\n`);
  return 2;
}

const BOOL = new Set(['--json', '--skip-tests', '--forzar-convergencia']);
const VALOR = new Set(['--objetivo', '--riesgo', '--base', '--rutas', '--ronda', '--modelo', '--esfuerzo', '--test-cmd', '--modo', '--target']);
function leerArgs(args) {
  const pos = [];
  const fl = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (BOOL.has(name)) { fl[name.slice(2)] = true; continue; }
    if (!VALOR.has(name)) return { error: `opción desconocida: ${name}` };
    const v = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (v === undefined) return { error: `${name} necesita un valor` };
    fl[name.slice(2)] = v;
  }
  return { pos, fl };
}

const rolesDir = (root) => join(root, '.rsc', 'roles');
const tareaDir = (root, id) => join(rolesDir(root), 'tareas', id);
const leerJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

// Every task path stays inside the repository with no symlink on the way: `.rsc/roles`, a task
// directory or a task file pointing elsewhere (dangling or not) is refused, never followed.
// Throws RSC_ROLES_PATH_ESCAPE; returns `destino`. (lstat-then-use leaves a TOCTOU window: declared.)
const escape = (que) => Object.assign(new Error(`${que}: .rsc/roles no sigue enlaces simbólicos ni sale del repositorio`), { code: 'RSC_ROLES_PATH_ESCAPE' });
function contenido(root, destino) {
  const rel = relative(root, destino);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw escape(destino);
  let cur = root;
  for (const parte of rel.split(sep)) {
    cur = join(cur, parte);
    let st;
    try { st = lstatSync(cur); } catch (e) {
      if (e.code === 'ENOENT') return destino;
      throw e;
    }
    if (st.isSymbolicLink()) throw escape(relative(root, cur));
  }
  return destino;
}
// A task file: a plain name directly inside the task directory, checked by `contenido` before any
// existence check, read or re-read. Resolve it OUTSIDE a try/catch, so RSC_ROLES_PATH_ESCAPE is never
// turned into "missing" or "altered".
function archivoTarea(root, dir, nombre) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nombre)) throw escape(nombre);
  return contenido(root, join(dir, nombre));
}
const escribir = (root, p, data) => writeFileSync(contenido(root, p), data);
// A JSON file (estado.json above all) is published whole or not at all: written to an exclusive 0600
// temp file in the same checked directory, then renamed over the target. A failed write or rename
// keeps the previous version intact and leaves no temp file of its own. `.tmp-…`: the leading dot keeps
// it out of the task-file names (archivoTarea). Only a temp file this call created is ever removed: a
// name that already exists (EEXIST) belongs to someone else, is kept byte for byte and another random
// name is tried; after three collisions the error is returned.
function escribirJson(root, p, v) {
  const destino = contenido(root, p);
  const datos = `${JSON.stringify(v, null, 2)}\n`;
  let tmp;
  let fd;
  for (let intento = 1; fd === undefined; intento++) {
    tmp = contenido(root, join(dirname(destino), `.tmp-${randomBytes(6).toString('hex')}-${basename(destino)}`));
    try { fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); } catch (e) {
      if (e.code === 'EEXIST' && intento < 3) continue;
      throw e;
    }
  }
  try {
    try { writeFileSync(fd, datos); } finally { closeSync(fd); }
    renameSync(tmp, destino);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}
// What the reviewer is told about the tests: never the command line, which may carry anything.
const etiquetaPruebas = (pr) => (pr?.comando === 'npm test' ? 'npm test'
  : `custom${/^[0-9a-f]{12}$/.test(String(pr?.comando_sha256 ?? '')) ? ` (sha256 ${pr.comando_sha256})` : ''}`);
const archivoRonda = (base, modo, n, ext) => `${base}-${modo === 'plan' ? 'plan-' : ''}r${n}.${ext}`;

function cargar(root, id) {
  if (!G.validarId(id)) return { code: fallo('RSC_ROLES_BAD_ID', `id de tarea inválido: ${JSON.stringify(id ?? '')} (usa [a-z0-9][a-z0-9._-]*)`) };
  const dir = contenido(root, tareaDir(root, id));
  let estado;
  try { estado = leerJson(contenido(root, join(dir, 'estado.json'))); } catch (e) {
    if (e.code === 'RSC_ROLES_PATH_ESCAPE') throw e;
    return { code: fallo('RSC_ROLES_NO_TASK', `no existe la tarea ${id} (rsc-sw roles nueva ${id})`) };
  }
  estado.rondas ||= { plan: {}, codigo: {} };
  estado.rondas.plan ||= {};
  estado.rondas.codigo ||= {};
  return { dir, estado };
}

// `fl` is never modified: the default round is computed again from each reading of estado.json.
function rondaDe(fl, { requerida = false, porDefecto } = {}) {
  if (fl.ronda === undefined && requerida) return { code: fallo('RSC_ROLES_USAGE', 'falta --ronda N') };
  const ronda = fl.ronda ?? String(porDefecto);
  const v = G.validarRonda(ronda);
  if (!v.ok) {
    return { code: fallo(v.code, v.code === 'RSC_ROLES_MAX_ROUNDS'
      ? `ronda ${ronda}: el máximo es ${G.MAX_ROUNDS}; devuelve el caso al propietario`
      : `ronda inválida: ${ronda}`) };
  }
  return { n: v.n };
}

function perfil(fl, rol) {
  const modelo = fl.modelo ?? DEFECTOS[rol].modelo;
  const esfuerzo = fl.esfuerzo ?? DEFECTOS[rol].esfuerzo;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/.test(modelo) || !/^[a-z]+$/.test(esfuerzo)) return null;
  return { modelo, esfuerzo };
}

// RSC_ROLES_EXECUTOR_CMD / RSC_ROLES_REVIEWER_CMD replace only the binary (a JSON argv); the flags
// below are always the script's, so a test sees the real arguments.
function binario(variable, defecto) {
  const raw = process.env[variable];
  if (!raw) return { argv: [defecto] };
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v) && v.length && v.every((s) => typeof s === 'string' && s)) return { argv: v };
  } catch { /* fall through */ }
  return { error: `${variable} debe ser un argv JSON, p. ej. ["/ruta/a/claude"]` };
}

function lanzar(argv, args, { cwd, input }) {
  return spawnSync(argv[0], [...argv.slice(1), ...args], {
    cwd, input, encoding: 'utf8', maxBuffer: BUF, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
}

// The contract goes to a private 0600 file that never outlives the call.
function conTemporal(nombre, contenido, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rsc-roles-'));
  try {
    const f = join(dir, nombre);
    writeFileSync(f, contenido, { mode: 0o600 });
    return fn(f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function lanzarEjecutor(root, { tools, modelo, esfuerzo, input }) {
  const bin = binario('RSC_ROLES_EXECUTOR_CMD', 'claude');
  if (bin.error) return { error: bin.error };
  const contrato = readFileSync(join(ROLES, 'contratos', 'ejecutor.md'), 'utf8');
  return conTemporal('contrato-ejecutor.md', contrato, (f) => lanzar(bin.argv, [
    '-p', '--model', modelo, '--effort', esfuerzo, '--no-session-persistence', '--tools', tools, '--system-prompt-file', f,
  ], { cwd: root, input }));
}

function conLock(root, info, fn) {
  const lockF = contenido(root, join(rolesDir(root), '.writer.lock'));
  // The recovery mutex derives from the lock path: a link there is refused too, never followed.
  contenido(root, join(rolesDir(root), '.writer.lock.recover'));
  const lock = G.adquirirLock(lockF, info);
  if (!lock.ok) {
    const o = lock.owner || {};
    const notas = [
      ...(lock.recuperando ? ['recuperación en curso o interrumpida: si no hay ningún proceso `rsc-sw roles` activo, borra .rsc/roles/.writer.lock.recover'] : []),
      ...(lock.owner ? [] : ['lock ilegible o propietario no verificable: si no hay ningún proceso activo, borra .rsc/roles/.writer.lock']),
    ];
    return fallo('RSC_ROLES_WRITER_BUSY', `otro escritor tiene el lock (pid ${o.pid ?? '?'}, tarea ${o.tarea ?? '?'}, ronda ${o.ronda ?? '?'}, desde ${o.desde ?? '?'})${notas.map((x) => `; ${x}`).join('')}`);
  }
  try { return fn(); } finally { lock.release(); }
}

// Every writing phase (plan, ejecutar, precheck, revisar): `abrir` validates the arguments and reads
// estado.json, the round and its gates once outside the lock (fast failures, the owner's round) and
// again under it; only that second reading is used, since another writer may have changed estado.json
// in between. `abrir` runs no Git command. → { code } | { estado, n, ... }. The lock names the round only
// when `--ronda` fixed it: a default round is resolved again under the lock and may change meanwhile.
function fase(root, nombre, fl, abrir, cuerpo) {
  const t0 = abrir();
  if (t0.code) return t0.code;
  return conLock(root, { tarea: t0.estado.id, ...(fl.ronda !== undefined ? { ronda: t0.n } : {}), fase: nombre }, () => {
    const t = abrir();
    return t.code ? t.code : cuerpo(t);
  });
}

// First thing under the lock: the active branch must be the assigned one. A git error is never read
// as a detached HEAD, and a task that stored `rama: null` without a confirmed detached HEAD is refused.
function compuertaRama(root, estado) {
  const r = P.estadoRama(root);
  if (r.estado === 'error') return fallo('RSC_ROLES_GIT', 'no se pudo leer la rama activa (git symbolic-ref/rev-parse); el modelo no se llama');
  const asignada = G.ramaAsignada(estado);
  if (!asignada.ok) return fallo('RSC_ROLES_BRANCH', 'rama asignada sin confirmar: la tarea guarda rama null sin HEAD separado confirmado (versión anterior o error de git); crea la tarea de nuevo');
  const activa = r.estado === 'rama' ? r.nombre : null;
  if (activa !== asignada.nombre) return fallo('RSC_ROLES_BRANCH', `rama activa ${activa ?? '(detached)'}, asignada ${asignada.nombre ?? '(detached)'}`);
  const amb = ramaAmbigua(root, estado, asignada.nombre);
  return amb ? fallo(amb.error, amb.mensaje) : 0;
}

// Tasks and seals written before `ramaExacta` stored Git's branch name after trim(): a task created on
// `rama\u00a0` says `rama`. Such a record is trusted only while no other local branch's effective short
// name (what `symbolic-ref --short` recorded: `x`, or `heads/x` next to a tag `x`; read as bytes, never
// trimmed) trims to it; a name that trim() would still change cannot come from that reader.
// → null | { error: RSC_ROLES_GIT | RSC_ROLES_BRANCH, mensaje }.
function ramaAmbigua(root, registro, nombre) {
  if (registro?.ramaExacta === true || nombre === null) return null;
  const rehacer = 'registro anterior a la lectura exacta de la rama; crea la tarea de nuevo';
  if (nombre !== nombre.trim()) return { error: 'RSC_ROLES_BRANCH', mensaje: `rama ${JSON.stringify(nombre)} con espacios recortables en un ${rehacer}` };
  const r = P.git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { bytes: true });
  if (!r.ok) return { error: 'RSC_ROLES_GIT', mensaje: 'no se pudieron leer las ramas locales (git for-each-ref)' };
  const ramas = [];
  for (let ini = 0; ini < r.out.length;) {
    const fin = r.out.indexOf(0x0a, ini);
    const corte = fin === -1 ? r.out.length : fin + 1;
    ramas.push(P.lineaGit(r.out.subarray(ini, corte)));
    ini = corte;
  }
  if (ramas.some((b) => b === null)) return { error: 'RSC_ROLES_GIT', mensaje: 'una rama local no es UTF-8 válido; no se puede descartar una rama homónima' };
  const homonima = ramas.find((b) => b !== nombre && b.trim() === nombre);
  if (homonima !== undefined) return { error: 'RSC_ROLES_BRANCH', mensaje: `rama ${JSON.stringify(nombre)} ambigua con la rama local ${JSON.stringify(homonima)} en un ${rehacer}` };
  return null;
}

// The superprojects `policyRoot` (targets/risk-policy.mjs) climbs to choose the policy, read as bytes.
// → null when every one keeps its exact name through trim(), or why the policy cannot be trusted.
function superproyectoInseguro(root) {
  let actual = root;
  for (let n = 0; n < 20; n++) {
    const r = P.git(actual, ['rev-parse', '--show-superproject-working-tree'], { bytes: true });
    if (!r.ok) return 'no se pudo leer el superproyecto (git rev-parse --show-superproject-working-tree)';
    const sup = P.lineaGit(r.out);
    if (sup === null) return 'la raíz de un superproyecto no es UTF-8 válido';
    if (!sup || sup === actual) return null;
    if (sup !== sup.trim()) return 'la raíz de un superproyecto acaba o empieza en un carácter que trim() recorta (espacio, CR…)';
    actual = sup;
  }
  return null;
}

// The same source as `rsc-sw risk` (rsc.js, case 'risk'): the versioned policy of the trunk, merged
// with the local config, paths resolved from the caller's directory (`desde`, validated as bytes by
// `nueva`), and the change details.
async function calcularRiesgo(root, base, rutas, desde) {
  // targets/* resolve the root and every superproject again with trim(): with a root, a superproject
  // (or the directory the paths are resolved from) that trim() changes they could read a sibling
  // repository's policy and content. Never consulted.
  if (root !== root.trim() || (rutas.length && desde !== desde.trim())) {
    return { riesgo: 'alto', fuente: 'la raíz o el directorio actual acaba o empieza en un carácter que trim() recorta (espacio, CR…) y rsc-sw risk no la conserva; se elige alto' };
  }
  const sup = superproyectoInseguro(root);
  if (sup) return { riesgo: 'alto', fuente: `${sup}; rsc-sw risk podría leer la política de otro repositorio; se elige alto` };
  try {
    const K = await import('./risk.js');
    const S = await import('../../targets/sello.mjs');
    const workspace = S.policyRoot(root);
    const local = S.readEffectiveConfig(workspace);
    const policy = S.readPolicy(root, { workspace, localConfig: local });
    const cfg = S.mergePolicyConfig(local, policy);
    let paths;
    let from = null;
    if (rutas.length) {
      paths = rutas.map((p) => relative(root, resolve(desde, p)).split('\\').join('/'));
    } else {
      const c = K.changedPaths(root, base, cfg);
      if (!c.ok) throw new Error(c.message);
      paths = c.paths;
      from = c.from;
    }
    const texts = S.changeText(root, from, paths);
    const a = K.assess(paths, cfg, texts, S.changeDetails(root, from, paths));
    return { riesgo: a.tier >= 2 ? 'alto' : 'normal', fuente: `rsc-sw risk: nivel ${a.tier} (${rutas.length ? 'rutas previstas' : 'diff desde la base'} · política ${policy.source})` };
  } catch (e) {
    return { riesgo: 'alto', fuente: `rsc-sw risk falló (${String(e.message || e).split('\n')[0]}); se elige alto` };
  }
}

async function nueva(root, pos, fl, { cwd = root } = {}) {
  const id = pos[0];
  if (!G.validarId(id)) return fallo('RSC_ROLES_BAD_ID', `id de tarea inválido: ${JSON.stringify(id ?? '')} (usa [a-z0-9][a-z0-9._-]*)`);
  if (fl.riesgo !== undefined && !['normal', 'alto'].includes(fl.riesgo)) return fallo('RSC_ROLES_USAGE', '--riesgo debe ser normal o alto');
  const ref = fl.base ?? 'HEAD';
  if (!ref || ref.startsWith('-')) return fallo('RSC_ROLES_BAD_BASE', `base inválida: ${ref}`);
  const b = P.git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!b.ok) return fallo('RSC_ROLES_BAD_BASE', `no existe el commit ${ref}`);
  const base = b.out.trim();
  // A git error is never recorded as a detached HEAD: no task is created.
  const er = P.estadoRama(root);
  if (er.estado === 'error') return fallo('RSC_ROLES_GIT', 'no se pudo leer la rama activa (git symbolic-ref/rev-parse); la tarea no se crea');
  const rutas = typeof fl.rutas === 'string' ? fl.rutas.split(',').map((s) => s.trim()).filter(Boolean) : [];
  // `--rutas` is relative to the working directory, taken from Git as bytes (its prefix inside the
  // repository), never from the string Node made of it: bytes that are not UTF-8 become U+FFFD and
  // could name a sibling directory. Not representable → no task is created and nothing is read.
  let desde = root;
  if (rutas.length) {
    let propio = false;
    try { propio = cwd === process.cwd(); } catch { /* working directory gone: `-C` reports it */ }
    const px = P.git(propio ? null : cwd, ['rev-parse', '--show-prefix'], { bytes: true });
    const prefijo = px.ok ? P.lineaGit(px.out) : null;
    if (prefijo === null) return fallo('RSC_ROLES_GIT', 'no se pudo leer el directorio actual dentro del repositorio como UTF-8 válido (git rev-parse --show-prefix); --rutas no se resuelve y la tarea no se crea');
    desde = resolve(root, prefijo);
  }
  const dir = contenido(root, tareaDir(root, id));
  mkdirSync(contenido(root, join(rolesDir(root), 'tareas')), { recursive: true });
  // `*` makes .rsc/roles ignore itself: task files never dirty the project tree.
  const gi = contenido(root, join(rolesDir(root), '.gitignore'));
  if (!existsSync(gi)) escribir(root, gi, '*\n');
  try { mkdirSync(dir); } catch (e) {
    if (e.code === 'EEXIST') return fallo('RSC_ROLES_EXISTS', `la tarea ${id} ya existe`);
    throw e;
  }
  const r = fl.riesgo ? { riesgo: fl.riesgo, fuente: '--riesgo' } : await calcularRiesgo(root, base, rutas, desde);
  const objetivo = typeof fl.objetivo === 'string' ? fl.objetivo : '';
  const estado = {
    version: 1,
    id,
    objetivo,
    rama: er.estado === 'rama' ? er.nombre : null,
    // 'rama' | 'detached', as git confirmed it: what makes `rama: null` a real detached HEAD.
    ramaEstado: er.estado,
    // Read with Git's exact name (lineaGit): older tasks trimmed it (ramaAmbigua).
    ramaExacta: true,
    base,
    riesgo: r.riesgo,
    riesgoFuente: r.fuente,
    rondaCodigo: 0,
    rondas: { plan: {}, codigo: {} },
    planAprobado: null,
    creada: new Date().toISOString(),
  };
  escribir(root, join(dir, 'plan.md'), [
    `# Tarea ${id}`,
    '',
    `- **Objetivo:** ${objetivo || '(completar)'}`,
    `- **Riesgo:** ${r.riesgo} (${r.fuente})`,
    `- **Rama asignada:** ${estado.rama || '(detached)'} · **Base:** ${base}`,
    '',
    '## Alcance',
    '- Incluye: (completar)',
    '- Excluye: (completar)',
    '',
    '## Criterios de aceptación (comprobables con un comando real)',
    '1. (completar)',
    '',
    '## Límites declarados y autorizaciones del propietario',
    '- Sin push, PR, merge ni publicación sin autorización explícita.',
    '',
  ].join('\n'));
  escribirJson(root, join(dir, 'estado.json'), estado);
  decir(`RSC_ROLES_TASK ${id} · riesgo ${r.riesgo} (${r.fuente}) · rama ${estado.rama || '(detached)'} · base ${base.slice(0, 12)}`);
  decir(`  ${dir}`);
  return 0;
}

function siguienteRonda(rondas) {
  const revisadas = Object.keys(rondas).map(Number).filter((k) => rondas[k]?.revisada);
  return revisadas.length ? Math.max(...revisadas) + 1 : 1;
}

function compuertaOrden(rondas, n, que) {
  if (rondas[n]?.revisada) return fallo('RSC_ROLES_ROUND_DONE', `la ronda ${n} de ${que} ya fue revisada; abre la ronda ${n + 1}`);
  if (n > 1 && !rondas[n - 1]?.revisada) return fallo('RSC_ROLES_ROUND_SKIP', `la ronda ${n - 1} de ${que} no está revisada; no se pueden saltar rondas`);
  return 0;
}

function plan(root, pos, fl) {
  const abrir = () => {
    const t = cargar(root, pos[0]);
    if (t.code) return t;
    const r = rondaDe(fl, { porDefecto: siguienteRonda(t.estado.rondas.plan) });
    if (r.code) return r;
    const orden = compuertaOrden(t.estado.rondas.plan, r.n, 'plan');
    if (orden) return { code: orden };
    const p = perfil(fl, 'ejecutor');
    if (!p) return { code: fallo('RSC_ROLES_USAGE', '--modelo o --esfuerzo inválidos') };
    return { ...t, n: r.n, p };
  };
  return fase(root, 'plan', fl, abrir, ({ dir, estado, n, p }) => {
    const encargoPlan = archivoTarea(root, dir, `encargo-plan-r${n}.md`);
    const encargo = readFileSync(existsSync(encargoPlan) ? encargoPlan : archivoTarea(root, dir, 'plan.md'), 'utf8');
    const rc = compuertaRama(root, estado);
    if (rc) return rc;
    const antes = P.fotoArbol(root);
    if (!antes.ok) return fallo('RSC_ROLES_GIT', 'no se pudo leer HEAD, la rama o el árbol antes de la fase de plan; el modelo no se llama');
    const input = `# rsc-sw roles · tarea ${estado.id} · FASE DE PLAN (solo lectura) · ronda ${n}/${G.MAX_ROUNDS} · riesgo ${estado.riesgo}\n\n---\n\n${encargo}`;
    const res = lanzarEjecutor(root, { tools: 'Read,Grep,Glob', ...p, input });
    if (typeof res.error === 'string') return fallo('RSC_ROLES_USAGE', res.error);
    const despues = P.fotoArbol(root);
    if (!despues.ok) return fallo('RSC_ROLES_GIT', 'no se pudo leer HEAD, la rama o el árbol después de la fase de plan; plan descartado');
    if (!P.mismaFoto(antes, despues)) return fallo('RSC_ROLES_PLAN_MUTATED', 'el árbol, la rama o HEAD cambió durante la fase de plan (debe ser solo lectura); plan descartado');
    if (res.error || res.status !== 0) return fallo('RSC_ROLES_EXECUTOR_FAILED', `el Ejecutor terminó con ${res.error ? res.error.code || res.error.message : `salida ${res.status}`}`);
    const texto = res.stdout || '';
    if (!texto.trim()) return fallo('RSC_ROLES_EXECUTOR_FAILED', 'el Ejecutor no devolvió ningún plan');
    const archivo = `plan-r${n}.md`;
    escribir(root, join(dir, archivo), texto);
    const sha = G.sha256(texto);
    estado.rondas.plan[n] = { plan_sha256: sha, generado: new Date().toISOString() };
    // A new plan replaces the approved one: it has to be reviewed again.
    estado.planAprobado = null;
    escribirJson(root, join(dir, 'estado.json'), estado);
    decir(`RSC_ROLES_PLAN ${archivo} sha256 ${sha}`);
    return 0;
  });
}

// The approved plan's name comes from its validated round, never from `estado.json`'s free text.
const planAprobadoDe = (ap) => (ap && G.validarRonda(String(ap.ronda)).ok && ap.archivo === `plan-r${ap.ronda}.md` ? ap.archivo : null);

function compuertaPlan(root, dir, estado) {
  const ap = estado.planAprobado;
  const archivo = planAprobadoDe(ap);
  if (!archivo || !ap.sha256 || !Number.isInteger(ap.ronda)) {
    return fallo('RSC_ROLES_PLAN_REQUIRED', 'riesgo alto: falta un plan con revisión APTO (rsc-sw roles plan + revisar --modo plan)');
  }
  const selloF = archivoTarea(root, dir, archivoRonda('sello', 'plan', ap.ronda, 'json'));
  let sello;
  try { sello = leerJson(selloF); } catch { sello = null; }
  if (!sello || !G.verificarFirma(sello) || sello.modo !== 'plan' || sello.ronda !== ap.ronda || sello.veredicto_efectivo !== 'APTO' || sello.plan_sha256 !== ap.sha256) {
    return fallo('RSC_ROLES_PLAN_REQUIRED', `riesgo alto: no hay un sello APTO íntegro para ${archivo}`);
  }
  const planF = archivoTarea(root, dir, archivo);
  let actual;
  try { actual = G.sha256(readFileSync(planF, 'utf8')); } catch { actual = null; }
  if (actual !== ap.sha256) return fallo('RSC_ROLES_PLAN_HASH_MISMATCH', `${archivo} cambió desde su aprobación (aprobado ${ap.sha256}, actual ${actual ?? 'ausente'})`);
  return 0;
}

function ejecutar(root, pos, fl) {
  const abrir = () => {
    const t = cargar(root, pos[0]);
    if (t.code) return t;
    const { dir, estado } = t;
    const r = rondaDe(fl, { requerida: true });
    if (r.code) return r;
    const n = r.n;
    const orden = compuertaOrden(estado.rondas.codigo, n, 'código');
    if (orden) return { code: orden };
    const encargoF = archivoTarea(root, dir, `encargo-r${n}.md`);
    if (!existsSync(encargoF)) return { code: fallo('RSC_ROLES_NO_BRIEF', `falta ${encargoF}`) };
    if (!fl['forzar-convergencia']) {
      const freno = G.frenoConvergencia(estado, n);
      if (freno.activo) return { code: fallo('RSC_ROLES_CONVERGENCE_BRAKE', `${freno.motivo}; consulta al propietario (--forzar-convergencia solo con su autorización)`) };
    }
    if (estado.riesgo === 'alto') {
      const c = compuertaPlan(root, dir, estado);
      if (c) return { code: c };
    }
    const p = perfil(fl, 'ejecutor');
    if (!p) return { code: fallo('RSC_ROLES_USAGE', '--modelo o --esfuerzo inválidos') };
    return { ...t, n, p, encargoF };
  };
  return fase(root, 'ejecutar', fl, abrir, ({ dir, estado, n, p, encargoF }) => {
    const encargo = readFileSync(encargoF, 'utf8');
    const rc = compuertaRama(root, estado);
    if (rc) return rc;
    const cabecera = [
      `# rsc-sw roles · tarea ${estado.id} · ronda ${n}/${G.MAX_ROUNDS} · riesgo ${estado.riesgo}`,
      `Rama asignada: ${estado.rama || '(detached)'} · Base: ${estado.base}`,
      ...(estado.riesgo === 'alto' ? [
        `Plan aprobado: ${archivoTarea(root, dir, planAprobadoDe(estado.planAprobado))}`,
        `SHA-256 del plan aprobado: ${estado.planAprobado.sha256}`,
      ] : []),
    ].join('\n');
    const inicio = new Date().toISOString();
    const headAntes = P.headDe(root);
    if (!headAntes) return fallo('RSC_ROLES_GIT', 'no se pudo leer HEAD antes de la ejecución; el modelo no se llama');
    const res = lanzarEjecutor(root, { tools: 'Read,Write,Edit,Bash,Grep,Glob', ...p, input: `${cabecera}\n\n---\n\n${encargo}` });
    if (typeof res.error === 'string') return fallo('RSC_ROLES_USAGE', res.error);
    escribir(root, join(dir, `entrega-r${n}.md`), res.stdout || '');
    // Nothing is recorded as executed without a readable HEAD afterwards.
    const head = P.headDe(root);
    if (!head) return fallo('RSC_ROLES_GIT', `no se pudo leer HEAD después de la ejecución; la ronda ${n} no se registra (entrega-r${n}.md conservada)`);
    const ejecucion = { ronda: n, head_antes: headAntes, head, codigo: res.status, inicio, fin: new Date().toISOString() };
    escribirJson(root, join(dir, `ejecucion-r${n}.json`), ejecucion);
    estado.rondaCodigo = Math.max(estado.rondaCodigo || 0, n);
    estado.rondas.codigo[n] = { ...(estado.rondas.codigo[n] || {}), ejecutada: true };
    escribirJson(root, join(dir, 'estado.json'), estado);
    if (res.error || res.status !== 0) return fallo('RSC_ROLES_EXECUTOR_FAILED', `el Ejecutor terminó con ${res.error ? res.error.code || res.error.message : `salida ${res.status}`}`);
    decir(`RSC_ROLES_EXECUTED ronda ${n} · HEAD ${ejecucion.head_antes.slice(0, 12)} → ${ejecucion.head.slice(0, 12)} · entrega-r${n}.md`);
    return 0;
  });
}

function precheckCmd(root, pos, fl) {
  const abrir = () => {
    const t = cargar(root, pos[0]);
    if (t.code) return t;
    const r = rondaDe(fl, { porDefecto: Math.max(t.estado.rondaCodigo || 0, 1) });
    if (r.code) return r;
    const n = r.n;
    if (t.estado.rondas.codigo[n]?.revisada) return { code: fallo('RSC_ROLES_ROUND_DONE', `la ronda ${n} ya fue revisada; su precheck sellado no se reescribe`) };
    // Checked before anything runs: a linked report or mark is refused, never followed nor removed.
    return { ...t, n, preF: archivoTarea(root, t.dir, `precheck-r${n}.json`), marcaF: archivoTarea(root, t.dir, `precheck-r${n}.pendiente`) };
  };
  // Under the writer lock, like every phase that writes estado.json: a concurrent plan or precheck
  // can neither be overwritten by this one nor replace its attempt or report.
  return fase(root, 'precheck', fl, abrir, ({ dir, estado, n, preF, marcaF }) => {
    // An open round (sealed ones were refused above): a precheck that does not finish, or whose report
    // cannot be published, leaves no earlier green report alive for `revisar`. First a mark file
    // (precheck-rN.pendiente), then the attempt as pending in estado.json, both BEFORE anything runs;
    // the report is linked only once published and the mark removed only after the final estado.json.
    // `revisar` refuses while the mark exists or the link differs, even if estado.json could not be
    // written and the earlier report could not be removed (that removal is best-effort).
    const estF = join(dir, 'estado.json');
    const invalidar = () => { try { rmSync(archivoTarea(root, dir, `precheck-r${n}.json`), { force: true }); } catch { /* pending attempt blocks */ } };
    const intento = randomBytes(8).toString('hex');
    let res;
    try {
      escribir(root, marcaF, `${intento}\n`);
      estado.rondas.codigo[n] = { ...(estado.rondas.codigo[n] || {}), precheck: { intento, pendiente: true } };
      escribirJson(root, estF, estado);
      res = P.precheck(root, estado, { ronda: n, testCmd: fl['test-cmd'], skipTests: !!fl['skip-tests'], intento });
      if (!res.error) {
        escribirJson(root, preF, res.informe);
        estado.rondas.codigo[n] = { ...estado.rondas.codigo[n], precheck: { intento } };
        escribirJson(root, estF, estado);
        rmSync(archivoTarea(root, dir, `precheck-r${n}.pendiente`), { force: true });
      }
    } catch (e) {
      invalidar();
      throw e;
    }
    if (res.error) { invalidar(); return fallo(res.error, `${res.mensaje}; precheck-r${n}.json anterior invalidado`); }
    const inf = res.informe;
    for (const b of inf.bloqueantes) decir(`  BLOQUEA ${b.regla}${b.tipo ? ` (${b.tipo})` : ''}${b.ubicacion ? ` ${b.ubicacion}` : ''}${b.commit ? ` commit ${b.commit}` : ''}${b.mensaje ? `: ${b.mensaje}` : ''}`);
    for (const a of inf.avisos) decir(`  aviso ${a.regla}: ${a.mensaje}`);
    const pr = inf.pruebas;
    if (pr.ejecutadas) decir(`  pruebas: ${etiquetaPruebas(pr)} → salida ${pr.codigo} · total ${pr.total ?? '?'} · pasadas ${pr.pasadas ?? '?'} · fallidas ${pr.fallidas ?? '?'} · omitidas ${pr.omitidas ?? '?'}`);
    decir(`RSC_ROLES_PRECHECK ronda ${n} · ${inf.listo_para_revisor ? 'listo para el revisor' : `${inf.bloqueantes.length} bloqueante(s)`} · precheck-r${n}.json`);
    return inf.listo_para_revisor ? 0 : 1;
  });
}

function promptRevisor(root, dir, estado, { modo, n, head, hechos, planTexto }) {
  const toml = TOML.parse(readFileSync(join(ROLES, 'contratos', 'revisor.toml'), 'utf8'));
  const encargoF = archivoTarea(root, dir, archivoRonda('encargo-revisor', modo, n, 'md'));
  const encargo = existsSync(encargoF) ? readFileSync(encargoF, 'utf8') : '(sin encargo-revisor: juzga contra plan.md y los criterios de la tarea)';
  const plan = readFileSync(archivoTarea(root, dir, 'plan.md'), 'utf8');
  return [
    toml.developer_instructions,
    '---',
    `# Hechos fijados por rsc-sw roles (no los decide ningún modelo)`,
    `- Tarea: ${estado.id} · revisión de ${modo === 'plan' ? 'PLAN' : 'CÓDIGO'} · ronda ${n}/${G.MAX_ROUNDS} · riesgo ${estado.riesgo}`,
    `- Rama asignada: ${estado.rama || '(detached)'} · Base: ${estado.base} · HEAD: ${head}`,
    ...hechos,
    '',
    '# Tarea (plan.md)',
    plan,
    '# Encargo del Orquestador para esta revisión',
    encargo,
    ...(planTexto !== undefined ? ['', `# Plan a revisar (plan-r${n}.md)`, planTexto] : []),
  ].join('\n');
}

function revisar(root, pos, fl) {
  const modo = fl.modo ?? 'codigo';
  const abrir = () => {
    const t = cargar(root, pos[0]);
    if (t.code) return t;
    if (!['codigo', 'plan'].includes(modo)) return { code: fallo('RSC_ROLES_USAGE', '--modo debe ser codigo o plan') };
    const rondas = t.estado.rondas[modo];
    const porDefecto = modo === 'plan'
      ? Math.max(1, ...Object.keys(rondas).map(Number))
      : Math.max(t.estado.rondaCodigo || 0, 1);
    const r = rondaDe(fl, { porDefecto });
    if (r.code) return r;
    const orden = compuertaOrden(rondas, r.n, modo === 'plan' ? 'plan' : 'código');
    if (orden) return { code: orden };
    const p = perfil(fl, 'revisor');
    if (!p) return { code: fallo('RSC_ROLES_USAGE', '--modelo o --esfuerzo inválidos') };
    return { ...t, n: r.n, p };
  };
  // The branch first; then the precheck, its link to the last attempt and the plan are read under the
  // lock, so no other writer can replace them between the check and the seal.
  return fase(root, `revisar-${modo}`, fl, abrir, ({ dir, estado, n, p }) => {
    const rc = compuertaRama(root, estado);
    if (rc) return rc;
    const rondas = estado.rondas[modo];
    const head = P.headDe(root);
    if (!head) return fallo('RSC_ROLES_GIT', 'el repositorio no tiene HEAD');
    const previos = rondas[n - 1]?.abiertos || [];
    const hechos = [];
    let preRaw = null;
    let planF = null;
    let planSha = null;
    let planTexto;
    let archivosTocados = [];
    if (modo === 'codigo') {
      // A precheck that started and did not finish (its mark survives any failed estado.json write).
      if (existsSync(archivoTarea(root, dir, `precheck-r${n}.pendiente`))) {
        return fallo('RSC_ROLES_PRECHECK_REQUIRED', `hay un precheck de la ronda ${n} sin terminar (precheck-r${n}.pendiente); repite el precheck`);
      }
      const preF = archivoTarea(root, dir, `precheck-r${n}.json`);
      let pre = null;
      try { preRaw = readFileSync(preF, 'utf8'); pre = JSON.parse(preRaw); } catch { pre = null; }
      if (!pre) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `falta precheck-r${n}.json (rsc-sw roles precheck ${estado.id} --ronda ${n}); el Revisor no se llama`);
      if (!G.verificarFirma(pre, 'sha256')) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `precheck-r${n}.json fue alterado; repite el precheck`);
      // Only the report of the last precheck that finished (tasks from before the link: neither side has it).
      const vinculo = rondas[n]?.precheck;
      if (vinculo?.pendiente || (vinculo?.intento ?? null) !== (pre.intento ?? null)) {
        return fallo('RSC_ROLES_PRECHECK_REQUIRED', `precheck-r${n}.json no es el del último precheck terminado de la ronda ${n}; repite el precheck`);
      }
      if (pre.listo_para_revisor !== true) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `precheck-r${n}.json tiene bloqueantes; corrige y repite el precheck`);
      if (pre.head !== head) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `HEAD cambió desde el precheck (${String(pre.head).slice(0, 12)} → ${head.slice(0, 12)}); repite el precheck`);
      const sucios = P.cambiosArbol(root);
      if (sucios === null) return fallo('RSC_ROLES_GIT', 'git status falló; el Revisor no se llama');
      if (sucios.length) return fallo('RSC_ROLES_PRECHECK_REQUIRED', 'el árbol tiene cambios sin commit desde el precheck');
      // Read before the reviewer runs: a failed read is an operational error, never an empty list.
      const desde = rondas[n - 1]?.head || estado.base;
      const tocados = P.git(root, ['diff', '--name-only', '-z', '--no-renames', desde, head]);
      if (!tocados.ok) return fallo('RSC_ROLES_GIT', 'git diff --name-only falló; el Revisor no se llama');
      archivosTocados = tocados.out.split('\0').filter(Boolean);
      hechos.push(
        `- Precheck ronda ${n}: listo para revisor · merge-base ${pre.merge_base} · ${pre.commits} commit(s)`,
        `- Archivos cambiados: ${(pre.archivos_cambiados || []).join(', ') || '(ninguno)'}`,
        `- Pruebas: ${pre.pruebas?.ejecutadas ? `${etiquetaPruebas(pre.pruebas)} → salida ${pre.pruebas.codigo}, total ${pre.pruebas.total ?? '?'}, fallidas ${pre.pruebas.fallidas ?? '?'}, omitidas ${pre.pruebas.omitidas ?? '?'}` : `no ejecutadas (${pre.pruebas?.motivo})`}`,
        `- Avisos del precheck: ${(pre.avisos || []).map((a) => `${a.regla}: ${a.mensaje}`).join(' · ') || 'ninguno'}`,
      );
    } else {
      planF = archivoTarea(root, dir, `plan-r${n}.md`);
      if (!existsSync(planF)) return fallo('RSC_ROLES_NO_PLAN', `falta plan-r${n}.md (rsc-sw roles plan ${estado.id} --ronda ${n})`);
      planTexto = readFileSync(planF, 'utf8');
      planSha = G.sha256(planTexto);
      hechos.push(`- Plan a revisar: ${planF} · SHA-256 ${planSha}`);
    }
    hechos.push(`- IDs P1/P2 abiertos en la ronda anterior: ${previos.join(', ') || 'ninguno'}${previos.length ? ' (ciérralos uno a uno en `cierres`)' : ''}`);
    const input = promptRevisor(root, dir, estado, { modo, n, head, hechos, planTexto });
    const bin = binario('RSC_ROLES_REVIEWER_CMD', 'codex');
    if (bin.error) return fallo('RSC_ROLES_USAGE', bin.error);
    const revName = archivoRonda('revision', modo, n, 'json');
    const selloName = archivoRonda('sello', modo, n, 'json');
    const revF = join(dir, revName);
    const selloF = join(dir, selloName);
    rmSync(archivoTarea(root, dir, revName), { force: true });
    archivoTarea(root, dir, selloName);
    const antes = P.fotoArbol(root);
    if (!antes.ok) return fallo('RSC_ROLES_GIT', 'no se pudo leer HEAD, la rama o el árbol antes de la revisión; el Revisor no se llama');
    // Never `codex exec resume`: a fresh ephemeral session per round, read-only, schema-bound.
    const res = lanzar(bin.argv, [
      'exec', '--ephemeral', '-m', p.modelo,
      '-c', `model_reasoning_effort="${p.esfuerzo}"`, '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
      '-s', 'read-only', '-C', root, '--output-schema', ESQUEMA, '-o', revF, '-',
    ], { cwd: root, input });
    const despues = P.fotoArbol(root);
    if (!despues.ok) return fallo('RSC_ROLES_GIT', 'no se pudo leer HEAD, la rama o el árbol después de la revisión; revisión descartada, sin sello');
    const cambios = [];
    if (!P.mismaFoto(antes, despues)) cambios.push('árbol, rama o HEAD');
    // Re-read through the same check: the reviewer may have swapped a file for a link meanwhile.
    if (planF && (!existsSync(archivoTarea(root, dir, `plan-r${n}.md`)) || G.sha256(readFileSync(planF, 'utf8')) !== planSha)) cambios.push(`plan-r${n}.md`);
    if (preRaw !== null) {
      const preAhora = archivoTarea(root, dir, `precheck-r${n}.json`);
      let ahora = null;
      try { ahora = readFileSync(preAhora, 'utf8'); } catch { /* gone */ }
      if (ahora !== preRaw) cambios.push(`precheck-r${n}.json`);
    }
    if (cambios.length) return fallo('RSC_ROLES_REVIEWER_MUTATED', `cambió durante la revisión: ${cambios.join(', ')}; revisión descartada, sin sello`);
    if (res.error || res.status !== 0) return fallo('RSC_ROLES_REVIEWER_FAILED', `el Revisor terminó con ${res.error ? res.error.code || res.error.message : `salida ${res.status}`}; sin sello`);
    const revAhora = archivoTarea(root, dir, revName);
    let revRaw;
    let revision;
    try { revRaw = readFileSync(revAhora, 'utf8'); revision = JSON.parse(revRaw); } catch {
      return fallo('RSC_ROLES_SCHEMA_INVALID', `${revF} no existe o no es JSON; sin sello`);
    }
    const ajv = new Ajv({ allErrors: true });
    const validar = ajv.compile(leerJson(ESQUEMA));
    if (!validar(revision)) return fallo('RSC_ROLES_SCHEMA_INVALID', `la revisión no cumple el esquema: ${ajv.errorsText(validar.errors)}; sin sello`);

    const ef = G.veredictoEfectivo(revision, previos);
    const vistos = new Set();
    for (const k of Object.keys(rondas).map(Number).filter((k) => k < n)) (rondas[k].hallazgos || []).forEach((h) => vistos.add(h.id));
    const hallazgos = revision.hallazgos.map((h) => ({ id: h.id, prioridad: h.prioridad, verificado: h.verificado, archivo: G.archivoDe(h.ubicacion) }));
    const asignada = G.ramaAsignada(estado);
    const sello = {
      version: 1,
      id: estado.id,
      ronda: n,
      modo,
      head,
      base: estado.base,
      // The branch is signed: the seal is valid only on it (or on a confirmed detached HEAD).
      rama: asignada.nombre,
      ramaEstado: asignada.nombre === null ? 'detached' : 'rama',
      // compuertaRama compared it, under this lock, with the exact name of the active branch.
      ramaExacta: true,
      veredicto_revisor: revision.veredicto,
      veredicto_efectivo: ef.veredicto,
      motivo: ef.motivo,
      hallazgos_sin_verificar: ef.hallazgos_sin_verificar,
      revision_sha256: G.sha256(revRaw),
      ...(modo === 'codigo' ? { precheck_sha256: G.sha256(preRaw) } : { plan_sha256: planSha }),
      emitido: new Date().toISOString(),
    };
    sello.firma = G.firmar(sello);
    const selloRaw = `${JSON.stringify(sello, null, 2)}\n`;
    escribir(root, selloF, selloRaw);
    rondas[n] = {
      ...(rondas[n] || {}),
      revisada: true,
      head,
      veredicto_revisor: revision.veredicto,
      veredicto_efectivo: ef.veredicto,
      hallazgos,
      abiertos: G.abiertosTras(revision, previos),
      nuevos: hallazgos.map((h) => h.id).filter((id) => !vistos.has(id)),
      archivosTocados,
      sello_sha256: G.sha256(selloRaw),
    };
    if (modo === 'plan' && ef.veredicto === 'APTO') estado.planAprobado = { archivo: `plan-r${n}.md`, sha256: planSha, ronda: n };
    escribirJson(root, join(dir, 'estado.json'), estado);
    if (ef.hallazgos_sin_verificar.length) decir(`  sin verificar (P1/P2): ${ef.hallazgos_sin_verificar.join(', ')}`);
    decir(`RSC_ROLES_VERDICT ${ef.veredicto} · revisor ${revision.veredicto} · ${ef.motivo} · ${archivoRonda('sello', modo, n, 'json')}`);
    return SALIDA[ef.veredicto];
  });
}

// The last code seal, checked against every file it binds, estado.json, HEAD and the tree.
function evaluarSello(root, dir, estado) {
  const rondas = estado.rondas.codigo;
  const n = [3, 2, 1].find((k) => existsSync(archivoTarea(root, dir, `sello-r${k}.json`)));
  if (!n) return { codigo: 1, motivo: 'sin sello de código', ronda: null };
  const mal = (motivo) => ({ codigo: 2, motivo, ronda: n });
  // A git read that fails is an operational error (RSC_ROLES_GIT), never a valid or a tampered seal.
  const sinGit = (motivo) => ({ codigo: 2, motivo, ronda: n, error: 'RSC_ROLES_GIT' });
  // Every bound file is resolved before its try: a link is RSC_ROLES_PATH_ESCAPE, never "altered".
  const selloF = archivoTarea(root, dir, `sello-r${n}.json`);
  const revF = archivoTarea(root, dir, `revision-r${n}.json`);
  const preF = archivoTarea(root, dir, `precheck-r${n}.json`);
  let raw;
  let sello;
  try { raw = readFileSync(selloF, 'utf8'); sello = JSON.parse(raw); } catch { return mal(`sello-r${n}.json ilegible`); }
  if (!G.verificarFirma(sello)) return mal(`la firma de sello-r${n}.json no coincide`);
  if (sello.id !== estado.id || sello.ronda !== n || sello.modo !== 'codigo') return mal(`sello-r${n}.json no corresponde a esta tarea y ronda`);
  if (G.sha256(raw) !== rondas[n]?.sello_sha256) return mal(`sello-r${n}.json no coincide con estado.json`);
  let rev;
  try { rev = readFileSync(revF, 'utf8'); } catch { rev = null; }
  if (rev === null || G.sha256(rev) !== sello.revision_sha256) return mal(`revision-r${n}.json fue alterada o falta`);
  let preRaw;
  try { preRaw = readFileSync(preF, 'utf8'); } catch { preRaw = null; }
  if (preRaw === null || G.sha256(preRaw) !== sello.precheck_sha256) return mal(`precheck-r${n}.json fue alterado o falta`);
  try { if (!G.verificarFirma(JSON.parse(preRaw), 'sha256')) return mal(`la firma interna de precheck-r${n}.json no coincide`); } catch { return mal(`precheck-r${n}.json ilegible`); }
  const head = P.headDe(root);
  if (!head) return sinGit('no se pudo leer HEAD');
  if (head !== sello.head) return mal(`HEAD cambió desde el sello (${String(sello.head).slice(0, 12)} → ${String(head).slice(0, 12)})`);
  const er = P.estadoRama(root);
  if (er.estado === 'error') return sinGit('no se pudo leer la rama activa');
  // Seals from before the branch was signed are checked against estado.json.
  const registro = Object.hasOwn(sello, 'rama') ? sello : estado;
  const asignada = G.ramaAsignada(registro);
  if (!asignada.ok) return mal('rama sellada sin confirmar (rama null sin HEAD separado confirmado)');
  const activa = er.estado === 'rama' ? er.nombre : null;
  if (activa !== asignada.nombre) return mal(`rama activa ${activa ?? '(detached)'}, sellada ${asignada.nombre ?? '(detached)'}`);
  const amb = ramaAmbigua(root, registro, asignada.nombre);
  if (amb) return { codigo: 2, motivo: amb.mensaje, ronda: n, error: amb.error };
  const sucios = P.cambiosArbol(root);
  if (sucios === null) return sinGit('git status falló');
  if (sucios.length) return mal('el árbol tiene cambios sin commit');
  if (!(sello.veredicto_efectivo in SALIDA)) return mal('veredicto desconocido en el sello');
  return { codigo: SALIDA[sello.veredicto_efectivo], motivo: `sello-r${n}.json íntegro: ${sello.veredicto_efectivo}`, ronda: n, veredicto: sello.veredicto_efectivo };
}

function verificarSello(root, pos) {
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const v = evaluarSello(root, t.dir, t.estado);
  if (v.codigo === 2) return fallo(v.error || 'RSC_ROLES_SEAL_INVALID', v.motivo);
  decir(`RSC_ROLES_SEAL ${v.motivo}`);
  return v.codigo;
}

function estadoCmd(root, pos, fl) {
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const { dir, estado } = t;
  const rc = estado.rondas.codigo;
  const revisadas = Object.keys(rc).map(Number).filter((k) => rc[k]?.revisada).sort((a, b) => a - b);
  const ultima = revisadas.length ? rc[revisadas[revisadas.length - 1]] : null;
  const sello = evaluarSello(root, dir, estado);
  const resumen = {
    id: estado.id,
    riesgo: estado.riesgo,
    riesgoFuente: estado.riesgoFuente,
    rama: estado.rama,
    base: estado.base,
    ronda: estado.rondaCodigo || 0,
    rondas_maximas: G.MAX_ROUNDS,
    veredicto: ultima?.veredicto_efectivo ?? null,
    hallazgos_abiertos: ultima?.abiertos ?? [],
    freno: G.frenoConvergencia(estado, (revisadas[revisadas.length - 1] || 0) + 1),
    plan_aprobado: estado.planAprobado,
    sello: { codigo: sello.codigo, motivo: sello.motivo, ronda: sello.ronda },
    puede_publicar: sello.codigo === 0,
  };
  if (fl.json) { decir(JSON.stringify(resumen, null, 2)); return 0; }
  decir(`Tarea ${resumen.id} · riesgo ${resumen.riesgo} · ronda ${resumen.ronda}/${G.MAX_ROUNDS} · rama ${resumen.rama || '(detached)'}`);
  decir(`  veredicto vigente: ${resumen.veredicto ?? '(sin revisión de código)'}`);
  decir(`  hallazgos abiertos: ${resumen.hallazgos_abiertos.join(', ') || 'ninguno'}`);
  decir(`  freno de convergencia: ${resumen.freno.activo ? `ACTIVO (${resumen.freno.motivo})` : 'inactivo'}`);
  if (estado.riesgo === 'alto') decir(`  plan aprobado: ${resumen.plan_aprobado ? `${resumen.plan_aprobado.archivo} ${resumen.plan_aprobado.sha256}` : 'ninguno'}`);
  decir(`  sello: ${resumen.sello.motivo} (código ${resumen.sello.codigo})`);
  decir(`  puede publicar: ${resumen.puede_publicar ? 'sí' : 'no'}`);
  return 0;
}

export async function runRoles(args, { cwd = process.cwd() } = {}) {
  const parsed = leerArgs(args);
  if (parsed.error) { process.stderr.write(`RSC_ROLES_USAGE ${parsed.error}\n${AYUDA}\n`); return 2; }
  const [sub, ...pos] = parsed.pos;
  const { fl } = parsed;
  if (!sub) { decir(AYUDA); return 0; }
  const COMANDOS = { nueva, plan, ejecutar, precheck: precheckCmd, revisar, estado: estadoCmd, 'verificar-sello': verificarSello };
  if (!Object.hasOwn(COMANDOS, sub)) { process.stderr.write(`RSC_ROLES_USAGE subcomando desconocido: ${sub}\n${AYUDA}\n`); return 2; }
  // From the real working directory when it is the process's own: Node turns bytes that are not UTF-8
  // into U+FFFD, and `-C` with that string could reach a sibling with that exact name. The root is read
  // as bytes: only Git's terminator is removed (a trailing space or CR belongs to the name), and a root
  // that is not valid UTF-8 is refused before anything is written.
  let propio = false;
  try { propio = cwd === process.cwd(); } catch { /* working directory gone: `-C` reports it */ }
  const top = P.git(propio ? null : cwd, ['rev-parse', '--show-toplevel'], { bytes: true });
  if (!top.ok) return fallo('RSC_ROLES_NOT_A_REPO', 'ejecuta rsc-sw roles dentro de un repositorio git');
  const root = P.lineaGit(top.out);
  if (root === null) return fallo('RSC_ROLES_NOT_A_REPO', 'la raíz del repositorio no es UTF-8 válido; no se opera sobre una ruta con pérdida');
  if (!root) return fallo('RSC_ROLES_NOT_A_REPO', 'git no devolvió la raíz del repositorio');
  try {
    return await COMANDOS[sub](root, pos, fl, { cwd });
  } catch (e) {
    if (typeof e?.code === 'string' && e.code.startsWith('RSC_ROLES_')) return fallo(e.code, String(e.message).split('\n')[0]);
    return fallo('RSC_ROLES_ERROR', String(e?.message || e).split('\n')[0]);
  }
}
