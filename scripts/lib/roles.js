// roles.js — `rsc-sw roles …`: Gemini orchestrates, Claude executes, Codex reviews read-only.
// The hard rules live here, not in a prompt: 3 rounds, the convergence brake, an approved plan with
// its SHA-256 in high risk (R19), one writer, a model-free precheck, a read-only reviewer and a
// verdict computed by this script (finding-verifier). Errors go to stderr as `RSC_ROLES_<CODE> …`.
// Exit codes: 0 APTO/ok, 1 NO_APTO or precheck blockers, 3 INCONCLUSO, 2 operational/integrity error.
// Spec: roles/README.md.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const escribirJson = (p, v) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const archivoRonda = (base, modo, n, ext) => `${base}-${modo === 'plan' ? 'plan-' : ''}r${n}.${ext}`;

function cargar(root, id) {
  if (!G.validarId(id)) return { code: fallo('RSC_ROLES_BAD_ID', `id de tarea inválido: ${JSON.stringify(id ?? '')} (usa [a-z0-9][a-z0-9._-]*)`) };
  const dir = tareaDir(root, id);
  let estado;
  try { estado = leerJson(join(dir, 'estado.json')); } catch {
    return { code: fallo('RSC_ROLES_NO_TASK', `no existe la tarea ${id} (rsc-sw roles nueva ${id})`) };
  }
  estado.rondas ||= { plan: {}, codigo: {} };
  estado.rondas.plan ||= {};
  estado.rondas.codigo ||= {};
  return { dir, estado };
}

function rondaDe(fl, { requerida = false, porDefecto } = {}) {
  if (fl.ronda === undefined) {
    if (requerida) return { code: fallo('RSC_ROLES_USAGE', 'falta --ronda N') };
    fl.ronda = String(porDefecto);
  }
  const v = G.validarRonda(fl.ronda);
  if (!v.ok) {
    return { code: fallo(v.code, v.code === 'RSC_ROLES_MAX_ROUNDS'
      ? `ronda ${fl.ronda}: el máximo es ${G.MAX_ROUNDS}; devuelve el caso al propietario`
      : `ronda inválida: ${fl.ronda}`) };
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
  const lock = G.adquirirLock(join(rolesDir(root), '.writer.lock'), info);
  if (!lock.ok) {
    const o = lock.owner || {};
    return fallo('RSC_ROLES_WRITER_BUSY', `otro escritor tiene el lock (pid ${o.pid ?? '?'}, tarea ${o.tarea ?? '?'}, ronda ${o.ronda ?? '?'}, desde ${o.desde ?? '?'})`);
  }
  try { return fn(); } finally { lock.release(); }
}

async function calcularRiesgo(root, base, rutas) {
  try {
    const K = await import('./risk.js');
    const S = await import('../../targets/sello.mjs');
    const cfg = S.readEffectiveConfig(root);
    let paths;
    let texts;
    if (rutas.length) {
      paths = rutas;
      texts = S.changeText(root, null, paths);
    } else {
      const c = K.changedPaths(root, base, cfg);
      if (!c.ok) throw new Error(c.message);
      paths = c.paths;
      texts = S.changeText(root, c.from, paths);
    }
    const a = K.assess(paths, cfg, texts);
    return { riesgo: a.tier >= 2 ? 'alto' : 'normal', fuente: `rsc-sw risk: nivel ${a.tier} (${rutas.length ? 'rutas previstas' : 'diff desde la base'})` };
  } catch (e) {
    return { riesgo: 'alto', fuente: `rsc-sw risk falló (${String(e.message || e).split('\n')[0]}); se elige alto` };
  }
}

async function nueva(root, pos, fl) {
  const id = pos[0];
  if (!G.validarId(id)) return fallo('RSC_ROLES_BAD_ID', `id de tarea inválido: ${JSON.stringify(id ?? '')} (usa [a-z0-9][a-z0-9._-]*)`);
  if (fl.riesgo !== undefined && !['normal', 'alto'].includes(fl.riesgo)) return fallo('RSC_ROLES_USAGE', '--riesgo debe ser normal o alto');
  const ref = fl.base ?? 'HEAD';
  if (!ref || ref.startsWith('-')) return fallo('RSC_ROLES_BAD_BASE', `base inválida: ${ref}`);
  const b = P.git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!b.ok) return fallo('RSC_ROLES_BAD_BASE', `no existe el commit ${ref}`);
  const base = b.out.trim();
  const dir = tareaDir(root, id);
  mkdirSync(join(rolesDir(root), 'tareas'), { recursive: true });
  // `*` makes .rsc/roles ignore itself: task files never dirty the project tree.
  const gi = join(rolesDir(root), '.gitignore');
  if (!existsSync(gi)) writeFileSync(gi, '*\n');
  try { mkdirSync(dir); } catch (e) {
    if (e.code === 'EEXIST') return fallo('RSC_ROLES_EXISTS', `la tarea ${id} ya existe`);
    throw e;
  }
  const rutas = typeof fl.rutas === 'string' ? fl.rutas.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const r = fl.riesgo ? { riesgo: fl.riesgo, fuente: '--riesgo' } : await calcularRiesgo(root, base, rutas);
  const objetivo = typeof fl.objetivo === 'string' ? fl.objetivo : '';
  const estado = {
    version: 1,
    id,
    objetivo,
    rama: P.ramaDe(root),
    base,
    riesgo: r.riesgo,
    riesgoFuente: r.fuente,
    rondaCodigo: 0,
    rondas: { plan: {}, codigo: {} },
    planAprobado: null,
    creada: new Date().toISOString(),
  };
  writeFileSync(join(dir, 'plan.md'), [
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
  escribirJson(join(dir, 'estado.json'), estado);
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
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const { dir, estado } = t;
  const r = rondaDe(fl, { porDefecto: siguienteRonda(estado.rondas.plan) });
  if (r.code) return r.code;
  const n = r.n;
  const orden = compuertaOrden(estado.rondas.plan, n, 'plan');
  if (orden) return orden;
  const p = perfil(fl, 'ejecutor');
  if (!p) return fallo('RSC_ROLES_USAGE', '--modelo o --esfuerzo inválidos');
  const encargoPlan = join(dir, `encargo-plan-r${n}.md`);
  const encargo = readFileSync(existsSync(encargoPlan) ? encargoPlan : join(dir, 'plan.md'), 'utf8');
  return conLock(root, { tarea: estado.id, ronda: n, fase: 'plan' }, () => {
    const antes = P.fotoArbol(root);
    const input = `# rsc-sw roles · tarea ${estado.id} · FASE DE PLAN (solo lectura) · ronda ${n}/${G.MAX_ROUNDS} · riesgo ${estado.riesgo}\n\n---\n\n${encargo}`;
    const res = lanzarEjecutor(root, { tools: 'Read,Grep,Glob', ...p, input });
    if (typeof res.error === 'string') return fallo('RSC_ROLES_USAGE', res.error);
    const despues = P.fotoArbol(root);
    if (!P.mismaFoto(antes, despues)) return fallo('RSC_ROLES_PLAN_MUTATED', 'el árbol o HEAD cambió durante la fase de plan (debe ser solo lectura); plan descartado');
    if (res.error || res.status !== 0) return fallo('RSC_ROLES_EXECUTOR_FAILED', `el Ejecutor terminó con ${res.error ? res.error.code || res.error.message : `salida ${res.status}`}`);
    const texto = res.stdout || '';
    if (!texto.trim()) return fallo('RSC_ROLES_EXECUTOR_FAILED', 'el Ejecutor no devolvió ningún plan');
    const archivo = `plan-r${n}.md`;
    writeFileSync(join(dir, archivo), texto);
    const sha = G.sha256(texto);
    estado.rondas.plan[n] = { plan_sha256: sha, generado: new Date().toISOString() };
    // A new plan replaces the approved one: it has to be reviewed again.
    estado.planAprobado = null;
    escribirJson(join(dir, 'estado.json'), estado);
    decir(`RSC_ROLES_PLAN ${archivo} sha256 ${sha}`);
    return 0;
  });
}

function compuertaPlan(dir, estado) {
  const ap = estado.planAprobado;
  if (!ap || !ap.archivo || !ap.sha256 || !Number.isInteger(ap.ronda)) {
    return fallo('RSC_ROLES_PLAN_REQUIRED', 'riesgo alto: falta un plan con revisión APTO (rsc-sw roles plan + revisar --modo plan)');
  }
  let sello;
  try { sello = leerJson(join(dir, archivoRonda('sello', 'plan', ap.ronda, 'json'))); } catch { sello = null; }
  if (!sello || !G.verificarFirma(sello) || sello.modo !== 'plan' || sello.veredicto_efectivo !== 'APTO' || sello.plan_sha256 !== ap.sha256) {
    return fallo('RSC_ROLES_PLAN_REQUIRED', `riesgo alto: no hay un sello APTO íntegro para ${ap.archivo}`);
  }
  let actual;
  try { actual = G.sha256(readFileSync(join(dir, ap.archivo), 'utf8')); } catch { actual = null; }
  if (actual !== ap.sha256) return fallo('RSC_ROLES_PLAN_HASH_MISMATCH', `${ap.archivo} cambió desde su aprobación (aprobado ${ap.sha256}, actual ${actual ?? 'ausente'})`);
  return 0;
}

function ejecutar(root, pos, fl) {
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const { dir, estado } = t;
  const r = rondaDe(fl, { requerida: true });
  if (r.code) return r.code;
  const n = r.n;
  const orden = compuertaOrden(estado.rondas.codigo, n, 'código');
  if (orden) return orden;
  const encargoF = join(dir, `encargo-r${n}.md`);
  if (!existsSync(encargoF)) return fallo('RSC_ROLES_NO_BRIEF', `falta ${encargoF}`);
  if (!fl['forzar-convergencia']) {
    const freno = G.frenoConvergencia(estado, n);
    if (freno.activo) return fallo('RSC_ROLES_CONVERGENCE_BRAKE', `${freno.motivo}; consulta al propietario (--forzar-convergencia solo con su autorización)`);
  }
  if (estado.riesgo === 'alto') {
    const c = compuertaPlan(dir, estado);
    if (c) return c;
  }
  const p = perfil(fl, 'ejecutor');
  if (!p) return fallo('RSC_ROLES_USAGE', '--modelo o --esfuerzo inválidos');
  const encargo = readFileSync(encargoF, 'utf8');
  return conLock(root, { tarea: estado.id, ronda: n, fase: 'ejecutar' }, () => {
    const cabecera = [
      `# rsc-sw roles · tarea ${estado.id} · ronda ${n}/${G.MAX_ROUNDS} · riesgo ${estado.riesgo}`,
      `Rama asignada: ${estado.rama || '(detached)'} · Base: ${estado.base}`,
      ...(estado.riesgo === 'alto' ? [
        `Plan aprobado: ${join(dir, estado.planAprobado.archivo)}`,
        `SHA-256 del plan aprobado: ${estado.planAprobado.sha256}`,
      ] : []),
    ].join('\n');
    const inicio = new Date().toISOString();
    const headAntes = P.headDe(root);
    const res = lanzarEjecutor(root, { tools: 'Read,Write,Edit,Bash,Grep,Glob', ...p, input: `${cabecera}\n\n---\n\n${encargo}` });
    if (typeof res.error === 'string') return fallo('RSC_ROLES_USAGE', res.error);
    writeFileSync(join(dir, `entrega-r${n}.md`), res.stdout || '');
    const ejecucion = { ronda: n, head_antes: headAntes, head: P.headDe(root), codigo: res.status, inicio, fin: new Date().toISOString() };
    escribirJson(join(dir, `ejecucion-r${n}.json`), ejecucion);
    estado.rondaCodigo = Math.max(estado.rondaCodigo || 0, n);
    estado.rondas.codigo[n] = { ...(estado.rondas.codigo[n] || {}), ejecutada: true };
    escribirJson(join(dir, 'estado.json'), estado);
    if (res.error || res.status !== 0) return fallo('RSC_ROLES_EXECUTOR_FAILED', `el Ejecutor terminó con ${res.error ? res.error.code || res.error.message : `salida ${res.status}`}`);
    decir(`RSC_ROLES_EXECUTED ronda ${n} · HEAD ${ejecucion.head_antes?.slice(0, 12)} → ${ejecucion.head?.slice(0, 12)} · entrega-r${n}.md`);
    return 0;
  });
}

function precheckCmd(root, pos, fl) {
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const { dir, estado } = t;
  const r = rondaDe(fl, { porDefecto: Math.max(estado.rondaCodigo || 0, 1) });
  if (r.code) return r.code;
  const n = r.n;
  if (estado.rondas.codigo[n]?.revisada) return fallo('RSC_ROLES_ROUND_DONE', `la ronda ${n} ya fue revisada; su precheck sellado no se reescribe`);
  const res = P.precheck(root, estado, { ronda: n, testCmd: fl['test-cmd'], skipTests: !!fl['skip-tests'] });
  if (res.error) return fallo(res.error, res.mensaje);
  const inf = res.informe;
  escribirJson(join(dir, `precheck-r${n}.json`), inf);
  for (const b of inf.bloqueantes) decir(`  BLOQUEA ${b.regla}${b.tipo ? ` (${b.tipo})` : ''}${b.ubicacion ? ` ${b.ubicacion}` : ''}${b.commit ? ` commit ${b.commit}` : ''}${b.mensaje ? `: ${b.mensaje}` : ''}`);
  for (const a of inf.avisos) decir(`  aviso ${a.regla}: ${a.mensaje}`);
  const pr = inf.pruebas;
  if (pr.ejecutadas) decir(`  pruebas: ${pr.comando} → salida ${pr.codigo} · total ${pr.total ?? '?'} · pasadas ${pr.pasadas ?? '?'} · fallidas ${pr.fallidas ?? '?'} · omitidas ${pr.omitidas ?? '?'}`);
  decir(`RSC_ROLES_PRECHECK ronda ${n} · ${inf.listo_para_revisor ? 'listo para el revisor' : `${inf.bloqueantes.length} bloqueante(s)`} · precheck-r${n}.json`);
  return inf.listo_para_revisor ? 0 : 1;
}

function promptRevisor(dir, estado, { modo, n, head, hechos, planTexto }) {
  const toml = TOML.parse(readFileSync(join(ROLES, 'contratos', 'revisor.toml'), 'utf8'));
  const encargoF = join(dir, archivoRonda('encargo-revisor', modo, n, 'md'));
  const encargo = existsSync(encargoF) ? readFileSync(encargoF, 'utf8') : '(sin encargo-revisor: juzga contra plan.md y los criterios de la tarea)';
  const plan = readFileSync(join(dir, 'plan.md'), 'utf8');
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
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const { dir, estado } = t;
  const modo = fl.modo ?? 'codigo';
  if (!['codigo', 'plan'].includes(modo)) return fallo('RSC_ROLES_USAGE', '--modo debe ser codigo o plan');
  const rondas = estado.rondas[modo];
  const porDefecto = modo === 'plan'
    ? Math.max(1, ...Object.keys(rondas).map(Number))
    : Math.max(estado.rondaCodigo || 0, 1);
  const r = rondaDe(fl, { porDefecto });
  if (r.code) return r.code;
  const n = r.n;
  const orden = compuertaOrden(rondas, n, modo === 'plan' ? 'plan' : 'código');
  if (orden) return orden;
  const p = perfil(fl, 'revisor');
  if (!p) return fallo('RSC_ROLES_USAGE', '--modelo o --esfuerzo inválidos');
  const head = P.headDe(root);
  if (!head) return fallo('RSC_ROLES_GIT', 'el repositorio no tiene HEAD');
  const previos = rondas[n - 1]?.abiertos || [];
  const hechos = [];
  let preRaw = null;
  let planF = null;
  let planSha = null;
  let planTexto;
  if (modo === 'codigo') {
    const preF = join(dir, `precheck-r${n}.json`);
    let pre = null;
    try { preRaw = readFileSync(preF, 'utf8'); pre = JSON.parse(preRaw); } catch { pre = null; }
    if (!pre) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `falta precheck-r${n}.json (rsc-sw roles precheck ${estado.id} --ronda ${n}); el Revisor no se llama`);
    if (!G.verificarFirma(pre, 'sha256')) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `precheck-r${n}.json fue alterado; repite el precheck`);
    if (pre.listo_para_revisor !== true) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `precheck-r${n}.json tiene bloqueantes; corrige y repite el precheck`);
    if (pre.head !== head) return fallo('RSC_ROLES_PRECHECK_REQUIRED', `HEAD cambió desde el precheck (${String(pre.head).slice(0, 12)} → ${head.slice(0, 12)}); repite el precheck`);
    const sucios = P.cambiosArbol(root);
    if (!sucios || sucios.length) return fallo('RSC_ROLES_PRECHECK_REQUIRED', 'el árbol tiene cambios sin commit desde el precheck');
    hechos.push(
      `- Precheck ronda ${n}: listo para revisor · merge-base ${pre.merge_base} · ${pre.commits} commit(s)`,
      `- Archivos cambiados: ${(pre.archivos_cambiados || []).join(', ') || '(ninguno)'}`,
      `- Pruebas: ${pre.pruebas?.ejecutadas ? `${pre.pruebas.comando} → salida ${pre.pruebas.codigo}, total ${pre.pruebas.total ?? '?'}, fallidas ${pre.pruebas.fallidas ?? '?'}, omitidas ${pre.pruebas.omitidas ?? '?'}` : `no ejecutadas (${pre.pruebas?.motivo})`}`,
      `- Avisos del precheck: ${(pre.avisos || []).map((a) => `${a.regla}: ${a.mensaje}`).join(' · ') || 'ninguno'}`,
    );
  } else {
    planF = join(dir, `plan-r${n}.md`);
    if (!existsSync(planF)) return fallo('RSC_ROLES_NO_PLAN', `falta plan-r${n}.md (rsc-sw roles plan ${estado.id} --ronda ${n})`);
    planTexto = readFileSync(planF, 'utf8');
    planSha = G.sha256(planTexto);
    hechos.push(`- Plan a revisar: ${planF} · SHA-256 ${planSha}`);
  }
  hechos.push(`- IDs P1/P2 abiertos en la ronda anterior: ${previos.join(', ') || 'ninguno'}${previos.length ? ' (ciérralos uno a uno en `cierres`)' : ''}`);
  const input = promptRevisor(dir, estado, { modo, n, head, hechos, planTexto });
  const bin = binario('RSC_ROLES_REVIEWER_CMD', 'codex');
  if (bin.error) return fallo('RSC_ROLES_USAGE', bin.error);
  const revF = join(dir, archivoRonda('revision', modo, n, 'json'));
  const selloF = join(dir, archivoRonda('sello', modo, n, 'json'));
  return conLock(root, { tarea: estado.id, ronda: n, fase: `revisar-${modo}` }, () => {
    rmSync(revF, { force: true });
    const antes = P.fotoArbol(root);
    // Never `codex exec resume`: a fresh ephemeral session per round, read-only, schema-bound.
    const res = lanzar(bin.argv, [
      'exec', '--ephemeral', '-m', p.modelo,
      '-c', `model_reasoning_effort="${p.esfuerzo}"`, '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
      '-s', 'read-only', '-C', root, '--output-schema', ESQUEMA, '-o', revF, '-',
    ], { cwd: root, input });
    const despues = P.fotoArbol(root);
    const cambios = [];
    if (!P.mismaFoto(antes, despues)) cambios.push('árbol o HEAD');
    if (planF && (!existsSync(planF) || G.sha256(readFileSync(planF, 'utf8')) !== planSha)) cambios.push(`plan-r${n}.md`);
    if (preRaw !== null) {
      let ahora = null;
      try { ahora = readFileSync(join(dir, `precheck-r${n}.json`), 'utf8'); } catch { /* gone */ }
      if (ahora !== preRaw) cambios.push(`precheck-r${n}.json`);
    }
    if (cambios.length) return fallo('RSC_ROLES_REVIEWER_MUTATED', `cambió durante la revisión: ${cambios.join(', ')}; revisión descartada, sin sello`);
    if (res.error || res.status !== 0) return fallo('RSC_ROLES_REVIEWER_FAILED', `el Revisor terminó con ${res.error ? res.error.code || res.error.message : `salida ${res.status}`}; sin sello`);
    let revRaw;
    let revision;
    try { revRaw = readFileSync(revF, 'utf8'); revision = JSON.parse(revRaw); } catch {
      return fallo('RSC_ROLES_SCHEMA_INVALID', `${revF} no existe o no es JSON; sin sello`);
    }
    const ajv = new Ajv({ allErrors: true });
    const validar = ajv.compile(leerJson(ESQUEMA));
    if (!validar(revision)) return fallo('RSC_ROLES_SCHEMA_INVALID', `la revisión no cumple el esquema: ${ajv.errorsText(validar.errors)}; sin sello`);

    const ef = G.veredictoEfectivo(revision, previos);
    const vistos = new Set();
    for (const k of Object.keys(rondas).map(Number).filter((k) => k < n)) (rondas[k].hallazgos || []).forEach((h) => vistos.add(h.id));
    const hallazgos = revision.hallazgos.map((h) => ({ id: h.id, prioridad: h.prioridad, verificado: h.verificado, archivo: G.archivoDe(h.ubicacion) }));
    let archivosTocados = [];
    if (modo === 'codigo') {
      const desde = rondas[n - 1]?.head || estado.base;
      archivosTocados = P.git(root, ['diff', '--name-only', '-z', '--no-renames', desde, head]).out.split('\0').filter(Boolean);
    }
    const sello = {
      version: 1,
      id: estado.id,
      ronda: n,
      modo,
      head,
      base: estado.base,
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
    writeFileSync(selloF, selloRaw);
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
    escribirJson(join(dir, 'estado.json'), estado);
    if (ef.hallazgos_sin_verificar.length) decir(`  sin verificar (P1/P2): ${ef.hallazgos_sin_verificar.join(', ')}`);
    decir(`RSC_ROLES_VERDICT ${ef.veredicto} · revisor ${revision.veredicto} · ${ef.motivo} · ${archivoRonda('sello', modo, n, 'json')}`);
    return SALIDA[ef.veredicto];
  });
}

// The last code seal, checked against every file it binds, estado.json, HEAD and the tree.
function evaluarSello(root, dir, estado) {
  const rondas = estado.rondas.codigo;
  const n = [3, 2, 1].find((k) => existsSync(join(dir, `sello-r${k}.json`)));
  if (!n) return { codigo: 1, motivo: 'sin sello de código', ronda: null };
  const mal = (motivo) => ({ codigo: 2, motivo, ronda: n });
  let raw;
  let sello;
  try { raw = readFileSync(join(dir, `sello-r${n}.json`), 'utf8'); sello = JSON.parse(raw); } catch { return mal(`sello-r${n}.json ilegible`); }
  if (!G.verificarFirma(sello)) return mal(`la firma de sello-r${n}.json no coincide`);
  if (sello.id !== estado.id || sello.ronda !== n || sello.modo !== 'codigo') return mal(`sello-r${n}.json no corresponde a esta tarea y ronda`);
  if (G.sha256(raw) !== rondas[n]?.sello_sha256) return mal(`sello-r${n}.json no coincide con estado.json`);
  let rev;
  try { rev = readFileSync(join(dir, `revision-r${n}.json`), 'utf8'); } catch { rev = null; }
  if (rev === null || G.sha256(rev) !== sello.revision_sha256) return mal(`revision-r${n}.json fue alterada o falta`);
  let preRaw;
  try { preRaw = readFileSync(join(dir, `precheck-r${n}.json`), 'utf8'); } catch { preRaw = null; }
  if (preRaw === null || G.sha256(preRaw) !== sello.precheck_sha256) return mal(`precheck-r${n}.json fue alterado o falta`);
  try { if (!G.verificarFirma(JSON.parse(preRaw), 'sha256')) return mal(`la firma interna de precheck-r${n}.json no coincide`); } catch { return mal(`precheck-r${n}.json ilegible`); }
  const head = P.headDe(root);
  if (head !== sello.head) return mal(`HEAD cambió desde el sello (${String(sello.head).slice(0, 12)} → ${String(head).slice(0, 12)})`);
  const sucios = P.cambiosArbol(root);
  if (!sucios || sucios.length) return mal('el árbol tiene cambios sin commit');
  if (!(sello.veredicto_efectivo in SALIDA)) return mal('veredicto desconocido en el sello');
  return { codigo: SALIDA[sello.veredicto_efectivo], motivo: `sello-r${n}.json íntegro: ${sello.veredicto_efectivo}`, ronda: n, veredicto: sello.veredicto_efectivo };
}

function verificarSello(root, pos) {
  const t = cargar(root, pos[0]);
  if (t.code) return t.code;
  const v = evaluarSello(root, t.dir, t.estado);
  if (v.codigo === 2) return fallo('RSC_ROLES_SEAL_INVALID', v.motivo);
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
  const top = P.git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return fallo('RSC_ROLES_NOT_A_REPO', 'ejecuta rsc-sw roles dentro de un repositorio git');
  const root = top.out.trim();
  try {
    return await COMANDOS[sub](root, pos, fl);
  } catch (e) {
    return fallo('RSC_ROLES_ERROR', String(e?.message || e).split('\n')[0]);
  }
}
