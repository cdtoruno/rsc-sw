// `rsc-sw roles` — the three-role layer's hard gates, end to end through the real CLI, with fake
// `claude`/`codex` binaries (RSC_ROLES_EXECUTOR_CMD / RSC_ROLES_REVIEWER_CMD) so no quota is spent.
// Every repo and every fake lives under a path with spaces. Spec: roles/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from './helpers/scratch.js';
import * as G from '../scripts/lib/roles-gates.js';
import * as P from '../scripts/lib/roles-precheck.js';
const { contarPruebas, lineasAnadidas } = P;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSC = join(ROOT, 'scripts', 'rsc.js');
const FAKES = mkdtempSync(join(tmpdir(), 'roles fakes '));

const FAKE_CLAUDE = join(FAKES, 'fake claude.mjs');
writeFileSync(FAKE_CLAUDE, `
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
const args = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
const spf = args[args.indexOf('--system-prompt-file') + 1];
const info = spf && existsSync(spf)
  ? { spfMode: (statSync(spf).mode & 0o777).toString(8), spfHead: readFileSync(spf, 'utf8').split('\\n')[0] } : {};
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ rol: 'ejecutor', args, input, spf, ...info }) + '\\n');
const accion = process.env.FAKE_EXEC || 'commit';
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
if (accion === 'commit') {
  const f = process.env.FAKE_FILE || 'src/feature.js';
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, 'module.exports = ' + Date.now() + ';\\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'fake executor');
}
if (accion === 'mutate') writeFileSync('README.md', 'mutated by a read-only planner\\n');
if (accion === 'rama') git('checkout', '-q', '-b', 'otra-modelo');
process.stdout.write(process.env.FAKE_OUT || 'Estado: listo para revisión\\n');
`);

const FAKE_CODEX = join(FAKES, 'fake codex.mjs');
writeFileSync(FAKE_CODEX, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const args = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ rol: 'revisor', args, input }) + '\\n');
if (process.env.FAKE_REV_MUTATE) writeFileSync(join(args[args.indexOf('-C') + 1], 'README.md'), 'edited by the reviewer\\n');
if (process.env.FAKE_REV_RAMA) execFileSync('git', ['-C', args[args.indexOf('-C') + 1], 'checkout', '-q', '-b', 'otra-rev'], { stdio: 'pipe' });
writeFileSync(args[args.indexOf('-o') + 1], process.env.FAKE_REVIEW || '');
`);

// Instrumented CLI for the cases a real repo cannot produce on demand (a race on the writer lock, a
// git read that fails). CommonJS and no ESM loader flag, so it also runs on Node 18.0: it patches `fs` and
// `child_process`, syncs the ESM named exports and only then imports rsc.js. It lives only in the
// process under test: the fake models never inherit it.
const LANZADOR = join(FAKES, 'lanzador.cjs');
writeFileSync(LANZADOR, `'use strict';
const fs = require('node:fs');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { pathToFileURL } = require('node:url');
const rsc = process.argv[2];
process.argv.splice(1, 1);
const real = { read: fs.readFileSync, link: fs.linkSync, unlink: fs.unlinkSync, write: fs.writeFileSync, rm: fs.rmSync, spawn: cp.spawnSync, open: fs.openSync, close: fs.closeSync };
const E = process.env;
// JSON files are written through a descriptor opened with O_EXCL: the fakes below see its path.
const abiertos = new Map();
fs.openSync = function (p, ...r) { const fd = real.open.call(this, p, ...r); abiertos.set(fd, String(p)); return fd; };
fs.closeSync = function (fd, ...r) { abiertos.delete(fd); return real.close.call(this, fd, ...r); };
const ruta = (p) => (typeof p === 'number' ? abiertos.get(p) || '' : String(p));
// The first N random 6-byte temp-name suffixes are fixed (abababababab): a deterministic collision.
if (E.FAKE_TMP_FIJO) {
  const crypto = require('node:crypto');
  const rb = crypto.randomBytes;
  let fijos = 0;
  crypto.randomBytes = function (n, ...r) {
    if (n === 6 && !r.length && ++fijos <= Number(E.FAKE_TMP_FIJO)) return Buffer.alloc(6, 0xab);
    return rb.call(this, n, ...r);
  };
}
// A copy of the writer lock as published (what a contender would read), for the file given.
if (E.FAKE_LOCK_COPIA) {
  const previo = fs.linkSync;
  fs.linkSync = function (a, b) {
    const r = previo.call(this, a, b);
    if (esLock(b)) real.write(E.FAKE_LOCK_COPIA, real.read(b, 'utf8'));
    return r;
  };
}
let G = null;
const esLock = (p) => String(p).endsWith('.writer.lock');
let lecturas = 0;
const anotarB = (p, b, extra) => real.write(E.FAKE_LOCK_OUT, JSON.stringify(Object.assign({ ok: b.ok, token: b.ok ? JSON.parse(real.read(p, 'utf8')).token : null }, extra || {})));
if (E.FAKE_LOCK) fs.readFileSync = function (p, ...r) {
  if (!esLock(p)) return real.read.call(this, p, ...r);
  lecturas++;
  const eio = () => Object.assign(new Error('EIO simulado'), { code: 'EIO' });
  if (E.FAKE_LOCK === 'eio1' && lecturas === 1) throw eio();
  if (E.FAKE_LOCK === 'eio2' && lecturas === 2) throw eio();
  if (E.FAKE_LOCK === 'carrera' && lecturas === 1) {
    const raw = real.read(p, ...r); anotarB(p, G.adquirirLock(String(p), { tarea: 'b' })); return raw;
  }
  if ((E.FAKE_LOCK === 'ausente' && lecturas === 1) || (E.FAKE_LOCK === 'ausente2' && lecturas === 2)) {
    const mutex = fs.existsSync(String(p) + '.recover');
    real.unlink(p); let err; try { real.read(p, ...r); } catch (e) { err = e; }
    anotarB(p, G.adquirirLock(String(p), { tarea: 'b' }), { mutex }); throw err;
  }
  return real.read.call(this, p, ...r);
};
if (E.FAKE_BRANCH_ON_LOCK) fs.linkSync = function (a, b) {
  const r = real.link.call(this, a, b);
  if (esLock(b)) real.spawn('git', ['checkout', '-q', '-b', E.FAKE_BRANCH_ON_LOCK], { stdio: 'ignore' });
  return r;
};
const SEL = {
  check: (a) => a.includes('--check'), show: (a) => a.includes('show'), revlist: (a) => a.includes('rev-list'),
  filtro: (a) => a.includes('--diff-filter=d'), u0: (a) => a.includes('-U0') && !a.includes('show'),
  nombres: (a) => a.includes('--name-only') && !a.includes('--diff-filter=d'),
  symref: (a) => a.includes('symbolic-ref') && a[a.length - 1] === 'HEAD',
  head: (a) => a.includes('rev-parse') && a[a.length - 1] === 'HEAD^{commit}',
  status: (a) => a.includes('status'),
};
const FALSO = {
  128: { status: 128, signal: null, stdout: '', stderr: 'fatal: simulado\\n' },
  signal: { status: null, signal: 'SIGKILL', stdout: '', stderr: '' },
  error: { status: null, signal: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync git EAGAIN'), { code: 'EAGAIN' }) },
  '2vacio': { status: 2, signal: null, stdout: '', stderr: '' },
};
let coincidencias = 0;
if (E.FAKE_GIT_FAIL) cp.spawnSync = function (cmd, args, ...r) {
  const [op, modo] = E.FAKE_GIT_FAIL.split(':');
  if (cmd === 'git' && Array.isArray(args) && SEL[op] && SEL[op](args) && ++coincidencias >= Number(E.FAKE_GIT_FAIL_DESDE || 1)) {
    // error0: the real read (status 0, plausible stdout) plus a process error, as spawnSync can return.
    if (modo === 'error0') return Object.assign(real.spawn.call(this, cmd, args, ...r), { error: Object.assign(new Error('spawnSync git EPERM'), { code: 'EPERM' }) });
    // Like spawnSync: Buffers unless the caller asked for an encoding (byte reads of a root or branch).
    const texto = r.some((o) => o && typeof o === 'object' && o.encoding);
    const f = FALSO[modo];
    return Object.assign({ pid: 0, output: [] }, f, texto ? {} : { stdout: Buffer.from(f.stdout), stderr: Buffer.from(f.stderr) });
  }
  return real.spawn.call(this, cmd, args, ...r);
};
// A write that fails before truncating the file (EACCES), for the file whose path ends as given.
if (E.FAKE_WRITE_FAIL) fs.writeFileSync = function (p, ...r) {
  if (ruta(p).endsWith(E.FAKE_WRITE_FAIL)) throw Object.assign(new Error('EACCES simulado'), { code: 'EACCES' });
  return real.write.call(this, p, ...r);
};
// A write that fails (EIO) AFTER writing half of its data, on the Nth write (FAKE_WRITE_PARTIAL_DESDE,
// default 1) whose path ends as given: what an interrupted write leaves behind.
let parciales = 0;
if (E.FAKE_WRITE_PARTIAL) {
  const previa = fs.writeFileSync;
  fs.writeFileSync = function (p, data, ...r) {
    if (ruta(p).endsWith(E.FAKE_WRITE_PARTIAL) && ++parciales === Number(E.FAKE_WRITE_PARTIAL_DESDE || 1)) {
      const t = String(data);
      previa.call(this, p, t.slice(0, Math.floor(t.length / 2)), ...r);
      throw Object.assign(new Error('EIO simulado tras una escritura parcial'), { code: 'EIO' });
    }
    return previa.call(this, p, data, ...r);
  };
}
// A removal that fails (EACCES) for the file whose path ends as given: rmSync and unlinkSync.
if (E.FAKE_RM_FAIL) {
  const denegar = (orig) => function (p, ...r) {
    if (String(p).endsWith(E.FAKE_RM_FAIL)) throw Object.assign(new Error('EACCES simulado al borrar'), { code: 'EACCES' });
    return orig.call(this, p, ...r);
  };
  fs.rmSync = denegar(real.rm);
  fs.unlinkSync = denegar(real.unlink);
}
syncBuiltinESMExports();
const url = pathToFileURL(rsc);
import(new URL('./lib/roles-gates.js', url).href)
  .then((m) => { G = m; return import(url.href); })
  .catch((e) => { process.stderr.write('LANZADOR ' + (e && e.message) + '\\n'); process.exitCode = 99; });
`);

const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const logOf = (dir) => `${dir}.log`;
const tarea = (dir, id) => join(dir, '.rsc', 'roles', 'tareas', id);
const estadoDe = (dir, id) => JSON.parse(readFileSync(join(tarea(dir, id), 'estado.json'), 'utf8'));
const leer = (dir, id, f) => readFileSync(join(tarea(dir, id), f), 'utf8');
const escribir = (dir, id, f, c) => writeFileSync(join(tarea(dir, id), f), c);
const llamadas = (dir, rol) => (existsSync(logOf(dir)) ? readFileSync(logOf(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  .filter((e) => !rol || e.rol === rol);

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'roles repo '));
  g(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  writeFileSync(join(dir, 'src', 'app.js'), 'module.exports = 1;\n');
  writeFileSync(join(dir, 'test', 'app.test.js'), "const test = require('node:test');\nconst assert = require('node:assert');\ntest('suma', () => assert.equal(1 + 1, 2));\n");
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

function commit(dir, files, msg = 'cambio') {
  for (const [f, c] of Object.entries(files)) {
    if (c === null) { rmSync(join(dir, f), { force: true }); continue; }
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}

function roles(dir, args, env = {}, { cwd = dir, hook = false } = {}) {
  const e = {
    ...process.env,
    RSC_ROLES_EXECUTOR_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]),
    RSC_ROLES_REVIEWER_CMD: JSON.stringify([process.execPath, FAKE_CODEX]),
    FAKE_LOG: logOf(dir),
    ...env,
  };
  // The runner marks its children; a nested `node --test` (the project's tests) must not inherit it.
  delete e.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [...(hook ? [LANZADOR] : []), RSC, 'roles', ...args], { cwd, env: e, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}\n${r.stderr}` };
}

function risk(dir, args, { cwd = dir } = {}) {
  const r = spawnSync(process.execPath, [RSC, 'risk', ...args], { cwd, encoding: 'utf8', env: { ...process.env, RSC_NO_UPDATE_CHECK: '1' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const H = (id, prioridad = 'P1', verificado = true, ubicacion = 'src/app.js:1') => ({
  id, prioridad, origen: 'nuevo', ubicacion, causa: 'c', demostracion: 'd', correccion: 'f', prueba_regresion: 'p', verificado,
});
const informe = (over = {}) => JSON.stringify({
  veredicto: 'APTO', resumen: 'ok', cierres: [], hallazgos: [], comprobado_ok: ['criterio 1'], pendientes_propietario: [], ...over,
});

// A task whose round-1 precheck passed: one committed change over the base.
function listo(id = 't1', riesgo = 'normal') {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', id, '--riesgo', riesgo]).code, 0);
  commit(dir, { 'src/app.js': 'module.exports = 2;\n' });
  const p = roles(dir, ['precheck', id, '--ronda', '1', '--skip-tests']);
  assert.equal(p.code, 0, p.all);
  return dir;
}

test('1 · ciclo feliz: nueva → ejecutar → precheck → revisar (APTO) → estado → verificar-sello', () => {
  const dir = repo();
  const n = roles(dir, ['nueva', 't1', '--objetivo', 'añadir feature', '--riesgo', 'normal']);
  assert.equal(n.code, 0, n.all);
  assert.equal(readFileSync(join(dir, '.rsc', 'roles', '.gitignore'), 'utf8'), '*\n');
  escribir(dir, 't1', 'encargo-r1.md', 'ENCARGO-UNO: implementa la feature\n');

  const e = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(e.code, 0, e.all);
  assert.match(leer(dir, 't1', 'entrega-r1.md'), /listo para revisión/);
  const ej = JSON.parse(leer(dir, 't1', 'ejecucion-r1.json'));
  assert.notEqual(ej.head, ej.head_antes, 'the fake executor committed');
  assert.equal(ej.codigo, 0);

  const p = roles(dir, ['precheck', 't1', '--ronda', '1', '--test-cmd', 'node --test']);
  assert.equal(p.code, 0, p.all);
  const pre = JSON.parse(leer(dir, 't1', 'precheck-r1.json'));
  assert.equal(pre.listo_para_revisor, true);
  assert.equal(pre.pruebas.codigo, 0);
  assert.ok(pre.pruebas.total >= 1 && pre.pruebas.fallidas === 0, JSON.stringify(pre.pruebas));
  assert.deepEqual(pre.archivos_cambiados, ['src/feature.js']);

  const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(r.code, 0, r.all);
  assert.ok(existsSync(join(tarea(dir, 't1'), 'sello-r1.json')));

  const s = roles(dir, ['estado', 't1', '--json']);
  assert.equal(s.code, 0, s.all);
  const est = JSON.parse(s.out);
  assert.equal(est.veredicto, 'APTO');
  assert.equal(est.puede_publicar, true);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 0);
  assert.equal(g(dir, 'status', '--porcelain'), '', 'task files never dirty the project tree');

  const [claude] = llamadas(dir, 'ejecutor');
  for (const a of ['-p', '--model', 'claude-opus-5-5', '--effort', 'high', '--no-session-persistence', '--system-prompt-file']) assert.ok(claude.args.includes(a), a);
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], 'Read,Write,Edit,Bash,Grep,Glob');
  assert.equal(claude.spfMode, '600');
  assert.equal(claude.spfHead, '# Ejecutor: contrato operativo');
  assert.equal(existsSync(claude.spf), false, 'the contract file is removed after the call');
  assert.match(claude.input, /ENCARGO-UNO/);

  const codex = llamadas(dir, 'revisor');
  assert.equal(codex.length, 1);
  const a = codex[0].args;
  assert.equal(a[0], 'exec');
  for (const x of ['--ephemeral', '--output-schema', '-o', '-']) assert.ok(a.includes(x), x);
  assert.equal(a[a.indexOf('-s') + 1], 'read-only');
  assert.equal(a[a.indexOf('-C') + 1], realpathSync(dir));
  assert.equal(a[a.indexOf('--output-schema') + 1], join(ROOT, 'roles', 'esquema-revisor.json'));
  assert.ok(a.includes('web_search="disabled"') && a.includes('project_doc_max_bytes=0') && a.includes('model_reasoning_effort="high"'));
  assert.ok(!a.includes('resume'), 'never codex exec resume');
  assert.match(codex[0].input, /finding-verifier/);
});

test('2a/2b · el veredicto lo calcula el script: P1 verificado bloquea, P1 sin verificar no pasa', () => {
  const casos = [
    ['NO_APTO con P1 verificado', { veredicto: 'NO_APTO', hallazgos: [H('H1')] }, 1],
    ['APTO con P1 verificado', { veredicto: 'APTO', hallazgos: [H('H1')] }, 1],
    ['INCONCLUSO', { veredicto: 'INCONCLUSO' }, 3],
    ['APTO con P2 sin verificar', { veredicto: 'APTO', hallazgos: [H('H9', 'P2', false)] }, 3],
    ['NO_APTO sin P1/P2 verificado', { veredicto: 'NO_APTO', hallazgos: [H('H5', 'P3')] }, 3],
    ['APTO con solo P3', { veredicto: 'APTO', hallazgos: [H('H6', 'P3')] }, 0],
  ];
  const dir = repo();
  casos.forEach((_, i) => assert.equal(roles(dir, ['nueva', `v${i}`, '--riesgo', 'normal']).code, 0));
  commit(dir, { 'src/app.js': 'module.exports = 3;\n' });
  casos.forEach(([nombre, over, esperado], i) => {
    assert.equal(roles(dir, ['precheck', `v${i}`, '--skip-tests']).code, 0, nombre);
    const r = roles(dir, ['revisar', `v${i}`, '--ronda', '1'], { FAKE_REVIEW: informe(over) });
    assert.equal(r.code, esperado, `${nombre}: ${r.all}`);
    const sello = JSON.parse(leer(dir, `v${i}`, 'sello-r1.json'));
    assert.equal(sello.veredicto_revisor, over.veredicto);
    assert.equal(roles(dir, ['verificar-sello', `v${i}`]).code, esperado, nombre);
  });
  assert.deepEqual(JSON.parse(leer(dir, 'v3', 'sello-r1.json')).hallazgos_sin_verificar, ['H9']);
});

test('2c · integridad: sin precheck, precheck bloqueado o HEAD movido → 2 sin llamar al revisor', () => {
  const dir = repo();
  for (const id of ['sin', 'bloq', 'head']) assert.equal(roles(dir, ['nueva', id, '--riesgo', 'normal']).code, 0);
  commit(dir, { 'src/app.js': 'module.exports = 4;\n', 'scripts/fail.js': 'process.exit(1);\n' });

  const sin = roles(dir, ['revisar', 'sin', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(sin.code, 2, sin.all);
  assert.match(sin.err, /RSC_ROLES_PRECHECK_REQUIRED/);

  assert.equal(roles(dir, ['precheck', 'bloq', '--test-cmd', 'node scripts/fail.js']).code, 1);
  const bloq = roles(dir, ['revisar', 'bloq', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(bloq.code, 2, bloq.all);
  assert.match(bloq.err, /RSC_ROLES_PRECHECK_REQUIRED/);

  assert.equal(roles(dir, ['precheck', 'head', '--skip-tests']).code, 0);
  commit(dir, { 'src/app.js': 'module.exports = 5;\n' });
  const head = roles(dir, ['revisar', 'head', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(head.code, 2, head.all);
  assert.match(head.err, /HEAD cambió/);

  assert.equal(llamadas(dir, 'revisor').length, 0, 'the reviewer was never called');
  for (const id of ['sin', 'bloq', 'head']) assert.equal(existsSync(join(tarea(dir, id), 'sello-r1.json')), false);
});

test('2c · integridad: JSON fuera del esquema → 2 y sin sello', () => {
  const dir = listo();
  const extra = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe({ inventado: true }) });
  assert.equal(extra.code, 2, extra.all);
  assert.match(extra.err, /RSC_ROLES_SCHEMA_INVALID/);
  const sinVerificado = JSON.parse(informe({ veredicto: 'NO_APTO', hallazgos: [H('H1')] }));
  delete sinVerificado.hallazgos[0].verificado;
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: JSON.stringify(sinVerificado) }).code, 2);
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: 'esto no es json' }).code, 2);
  assert.equal(llamadas(dir, 'revisor').length, 3);
  assert.equal(existsSync(join(tarea(dir, 't1'), 'sello-r1.json')), false);
  assert.equal(estadoDe(dir, 't1').rondas.codigo[1]?.revisada, undefined);
});

test('2c · integridad: sello, revisión o precheck editados a mano, o HEAD nuevo → verificar-sello 2', () => {
  const dir = listo();
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe({ veredicto: 'NO_APTO', hallazgos: [H('H1')] }) }).code, 1);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 1);
  for (const f of ['sello-r1.json', 'revision-r1.json', 'precheck-r1.json']) {
    const original = leer(dir, 't1', f);
    escribir(dir, 't1', f, original.replace('NO_APTO', 'APTO').replace('"listo_para_revisor": true', '"listo_para_revisor": true ').replace(/\n$/, ' \n'));
    const v = roles(dir, ['verificar-sello', 't1']);
    assert.equal(v.code, 2, `${f}: ${v.all}`);
    assert.match(v.err, /RSC_ROLES_SEAL_INVALID/);
    escribir(dir, 't1', f, original);
    assert.equal(roles(dir, ['verificar-sello', 't1']).code, 1, `${f} restored`);
  }
  // Each barrier on its own: a re-signed seal still disagrees with estado.json, and a seal whose new
  // hash was copied into estado.json still fails its own signature.
  const selloRaw = leer(dir, 't1', 'sello-r1.json');
  const estadoRaw = leer(dir, 't1', 'estado.json');
  const falso = { ...JSON.parse(selloRaw), veredicto_efectivo: 'APTO' };
  falso.firma = G.firmar(falso);
  escribir(dir, 't1', 'sello-r1.json', `${JSON.stringify(falso, null, 2)}\n`);
  assert.match(roles(dir, ['verificar-sello', 't1']).err, /no coincide con estado\.json/);
  const sinFirma = `${JSON.stringify({ ...JSON.parse(selloRaw), veredicto_efectivo: 'APTO' }, null, 2)}\n`;
  escribir(dir, 't1', 'sello-r1.json', sinFirma);
  const est = JSON.parse(estadoRaw);
  est.rondas.codigo[1].sello_sha256 = G.sha256(sinFirma);
  escribir(dir, 't1', 'estado.json', JSON.stringify(est));
  assert.match(roles(dir, ['verificar-sello', 't1']).err, /la firma de sello-r1\.json no coincide/);
  escribir(dir, 't1', 'sello-r1.json', selloRaw);
  escribir(dir, 't1', 'estado.json', estadoRaw);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 1);

  commit(dir, { 'src/app.js': 'module.exports = 6;\n' });
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 2, 'HEAD moved after the seal');
  assert.equal(JSON.parse(roles(dir, ['estado', 't1', '--json']).out).puede_publicar, false);
});

test('3a · máximo 3 rondas, sin saltar ni repetir rondas', () => {
  const dir = listo();
  escribir(dir, 't1', 'encargo-r4.md', 'x');
  const r4 = roles(dir, ['ejecutar', 't1', '--ronda', '4']);
  assert.equal(r4.code, 2);
  assert.match(r4.err, /RSC_ROLES_MAX_ROUNDS/);
  assert.match(roles(dir, ['revisar', 't1', '--ronda', '4']).err, /RSC_ROLES_MAX_ROUNDS/);
  escribir(dir, 't1', 'encargo-r2.md', 'x');
  assert.match(roles(dir, ['ejecutar', 't1', '--ronda', '2']).err, /RSC_ROLES_ROUND_SKIP/);
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  escribir(dir, 't1', 'encargo-r1.md', 'x');
  assert.match(roles(dir, ['ejecutar', 't1', '--ronda', '1']).err, /RSC_ROLES_ROUND_DONE/);
  assert.match(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).err, /RSC_ROLES_ROUND_DONE/);
  assert.equal(llamadas(dir, 'ejecutor').length, 0);
});

test('3b · freno de convergencia: el mismo P1 abierto en r1 y r2 detiene la r3', () => {
  const dir = listo();
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe({ veredicto: 'NO_APTO', hallazgos: [H('H1')] }) }).code, 1);
  escribir(dir, 't1', 'encargo-r2.md', 'corrige H1');
  assert.equal(roles(dir, ['ejecutar', 't1', '--ronda', '2']).code, 0);
  assert.equal(roles(dir, ['precheck', 't1', '--ronda', '2', '--skip-tests']).code, 0);
  const r2 = roles(dir, ['revisar', 't1', '--ronda', '2'], {
    FAKE_REVIEW: informe({ veredicto: 'NO_APTO', cierres: [{ id: 'H1', estado: 'abierto', evidencia: 'sigue en src/app.js:1' }] }),
  });
  assert.equal(r2.code, 1, r2.all);
  assert.match(llamadas(dir, 'revisor')[1].input, /abiertos en la ronda anterior: H1/);
  escribir(dir, 't1', 'encargo-r3.md', 'otra vez');
  const est = JSON.parse(roles(dir, ['estado', 't1', '--json']).out);
  assert.equal(est.freno.activo, true);
  const r3 = roles(dir, ['ejecutar', 't1', '--ronda', '3']);
  assert.equal(r3.code, 2, r3.all);
  assert.match(r3.err, /RSC_ROLES_CONVERGENCE_BRAKE .*H1/);
  assert.equal(llamadas(dir, 'ejecutor').length, 1);
  assert.equal(roles(dir, ['ejecutar', 't1', '--ronda', '3', '--forzar-convergencia']).code, 0);
});

test('3c · freno de convergencia: la mitad de los hallazgos nuevos de r2 en archivos que tocó r2', () => {
  const dir = listo();
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe({ veredicto: 'NO_APTO', hallazgos: [H('H1')] }) }).code, 1);
  escribir(dir, 't1', 'encargo-r2.md', 'corrige H1');
  assert.equal(roles(dir, ['ejecutar', 't1', '--ronda', '2'], { FAKE_FILE: 'src/b.js' }).code, 0);
  assert.equal(roles(dir, ['precheck', 't1', '--ronda', '2', '--skip-tests']).code, 0);
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '2'], {
    FAKE_REVIEW: informe({
      veredicto: 'NO_APTO',
      cierres: [{ id: 'H1', estado: 'cerrado', evidencia: 'src/app.js:1' }],
      hallazgos: [H('H2', 'P2', true, 'src/b.js:1'), H('H3', 'P2', true, 'src/c.js:4')],
    }),
  }).code, 1);
  assert.deepEqual(estadoDe(dir, 't1').rondas.codigo[2].archivosTocados, ['src/b.js']);
  escribir(dir, 't1', 'encargo-r3.md', 'x');
  const r3 = roles(dir, ['ejecutar', 't1', '--ronda', '3']);
  assert.equal(r3.code, 2, r3.all);
  assert.match(r3.err, /RSC_ROLES_CONVERGENCE_BRAKE 1 de 2 hallazgos nuevos/);
});

test('4 · riesgo alto (R19): sin plan APTO no se ejecuta, un plan editado tampoco, y el SHA llega al Ejecutor', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'alto']).code, 0);
  escribir(dir, 't1', 'encargo-r1.md', 'implementa');
  const sinPlan = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(sinPlan.code, 2);
  assert.match(sinPlan.err, /RSC_ROLES_PLAN_REQUIRED/);

  escribir(dir, 't1', 'encargo-plan-r1.md', 'planifica');
  const p = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none', FAKE_OUT: '# Plan r1\n- cambiar src/app.js:1\n' });
  assert.equal(p.code, 0, p.all);
  const plan = leer(dir, 't1', 'plan-r1.md');
  const sha = G.sha256(plan);
  assert.equal(estadoDe(dir, 't1').rondas.plan[1].plan_sha256, sha);
  const planCall = llamadas(dir, 'ejecutor')[0];
  assert.equal(planCall.args[planCall.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.match(planCall.input, /planifica/);
  assert.match(roles(dir, ['ejecutar', 't1', '--ronda', '1']).err, /RSC_ROLES_PLAN_REQUIRED/, 'a plan without review is not approved');

  const rp = roles(dir, ['revisar', 't1', '--modo', 'plan', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(rp.code, 0, rp.all);
  assert.ok(existsSync(join(tarea(dir, 't1'), 'sello-plan-r1.json')));
  assert.equal(existsSync(join(tarea(dir, 't1'), 'sello-r1.json')), false, 'plan and code rounds do not share files');
  assert.deepEqual(estadoDe(dir, 't1').planAprobado, { archivo: 'plan-r1.md', sha256: sha, ronda: 1 });

  escribir(dir, 't1', 'plan-r1.md', `${plan}- y algo más\n`);
  const editado = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(editado.code, 2);
  assert.match(editado.err, /RSC_ROLES_PLAN_HASH_MISMATCH/);
  assert.equal(llamadas(dir, 'ejecutor').length, 1);

  escribir(dir, 't1', 'plan-r1.md', plan);
  const ok = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(ok.code, 0, ok.all);
  const exec = llamadas(dir, 'ejecutor')[1];
  assert.match(exec.input, new RegExp(`SHA-256 del plan aprobado: ${sha}`));
  assert.match(exec.input, /plan-r1\.md/);
});

test('4 · riesgo alto: una fase de plan que modifica el árbol se descarta (PLAN_MUTATED)', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'alto']).code, 0);
  const p = roles(dir, ['plan', 't1'], { FAKE_EXEC: 'mutate' });
  assert.equal(p.code, 2, p.all);
  assert.match(p.err, /RSC_ROLES_PLAN_MUTATED/);
  assert.equal(existsSync(join(tarea(dir, 't1'), 'plan-r1.md')), false);
});

test('4 · sin --riesgo, nueva usa rsc risk: rutas de nivel 2 → alto', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 'a', '--rutas', 'src/auth/login.js']).code, 0);
  assert.equal(estadoDe(dir, 'a').riesgo, 'alto');
  assert.equal(roles(dir, ['nueva', 'b', '--rutas', 'README.md']).code, 0);
  assert.equal(estadoDe(dir, 'b').riesgo, 'normal');
  assert.equal(roles(dir, ['nueva', 'a']).code, 2, 'an existing task is refused');
  assert.match(roles(dir, ['nueva', '../fuera']).err, /RSC_ROLES_BAD_ID/);
});

test('5 · único escritor: lock con PID vivo → WRITER_BUSY; lock con PID muerto se limpia', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  escribir(dir, 't1', 'encargo-r1.md', 'x');
  const lock = join(dir, '.rsc', 'roles', '.writer.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, tarea: 'otra', ronda: 1 }));
  const busy = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(busy.code, 2);
  assert.match(busy.err, /RSC_ROLES_WRITER_BUSY .*tarea otra/);
  assert.equal(llamadas(dir, 'ejecutor').length, 0);
  assert.ok(existsSync(lock), 'a live owner keeps its lock');

  const muerto = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lock, JSON.stringify({ pid: muerto, tarea: 'otra', ronda: 1 }));
  const ok = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(ok.code, 0, ok.all);
  assert.equal(existsSync(lock), false, 'released after the run');
});

test('6 · precheck sin modelo: cada bloqueante devuelve 1 por sí solo', () => {
  const salto = ['test', 'skip'].join('.');
  const casos = [
    ['ARBOL_SUCIO', (dir) => { commit(dir, { 'src/app.js': 'module.exports = 7;\n' }); writeFileSync(join(dir, 'src', 'app.js'), 'sucio\n'); }],
    ['DIFF_VACIO', () => {}],
    ['SINTAXIS', (dir) => commit(dir, { 'src/bad.js': 'function (\n' })],
    ['SINTAXIS', (dir) => commit(dir, { 'data/config.json': '{"a": \n' })],
    ['DIFF_CHECK', (dir) => commit(dir, { 'src/ws.js': 'const a = 1; \n' })],
    ['SKIP_ANADIDO', (dir) => commit(dir, { 'test/extra.test.js': `const test = require('node:test');\n${salto}('luego', () => {});\n` })],
    ['RAMA', (dir) => { g(dir, 'checkout', '-q', '-b', 'otra'); commit(dir, { 'src/app.js': 'module.exports = 8;\n' }); }],
    ['PRUEBAS_FALLIDAS', (dir) => commit(dir, { 'scripts/t.js': 'process.exit(1);\n' }), 'node scripts/t.js'],
    ['PRUEBAS_VACIAS', (dir) => commit(dir, { 'scripts/t.js': "console.log('# tests 0\\n# pass 0\\n# fail 0');\n" }), 'node scripts/t.js'],
  ];
  for (const [regla, preparar, testCmd] of casos) {
    const dir = repo();
    assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
    preparar(dir);
    const r = roles(dir, ['precheck', 't1', ...(testCmd ? ['--test-cmd', testCmd] : ['--skip-tests'])]);
    assert.equal(r.code, 1, `${regla}: ${r.all}`);
    const pre = JSON.parse(leer(dir, 't1', 'precheck-r1.json'));
    assert.equal(pre.listo_para_revisor, false);
    assert.ok(pre.bloqueantes.some((b) => b.regla === regla), `${regla}: ${JSON.stringify(pre.bloqueantes)}`);
    assert.equal(G.verificarFirma(pre, 'sha256'), true);
  }
});

test('6 · precheck: un secreto añadido y borrado en commits anteriores bloquea sin imprimir el valor', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  const secreto = ['sk', 'Q7x'.repeat(9)].join('-');
  const con = commit(dir, { 'src/config.js': `module.exports = { token: "${secreto}" };\n` }, 'añade config');
  commit(dir, { 'src/config.js': null, 'src/ok.js': 'module.exports = 0;\n' }, 'quita config');
  const r = roles(dir, ['precheck', 't1', '--skip-tests']);
  assert.equal(r.code, 1, r.all);
  const raw = leer(dir, 't1', 'precheck-r1.json');
  const sec = JSON.parse(raw).bloqueantes.filter((b) => b.regla === 'SECRETO');
  assert.deepEqual(sec, [{ regla: 'SECRETO', tipo: 'token_sk', ubicacion: 'src/config.js:1', commit: con.slice(0, 10) }]);
  assert.ok(r.out.includes(con.slice(0, 10)) && r.out.includes('token_sk'));
  for (const texto of [r.out, r.err, raw]) assert.equal(texto.includes(secreto), false, 'the secret value is never written');
});

test('7 · el revisor no puede escribir: si cambia el árbol → REVIEWER_MUTATED y sin sello', () => {
  const dir = listo();
  const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe(), FAKE_REV_MUTATE: '1' });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_REVIEWER_MUTATED/);
  assert.equal(existsSync(join(tarea(dir, 't1'), 'sello-r1.json')), false);
  assert.equal(estadoDe(dir, 't1').rondas.codigo[1]?.revisada, undefined);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 1, 'no seal, nothing to publish');
});

test('gates · reglas puras: rondas, veredicto efectivo, freno y JSON canónico', () => {
  assert.deepEqual(G.validarRonda('3'), { ok: true, n: 3 });
  assert.equal(G.validarRonda('4').code, 'RSC_ROLES_MAX_ROUNDS');
  assert.equal(G.validarRonda('0').code, 'RSC_ROLES_USAGE');
  assert.equal(G.validarRonda('1.5').code, 'RSC_ROLES_USAGE');
  for (const bad of ['..', '../x', '.x', 'A', 'a/b', '']) assert.equal(G.validarId(bad), false, bad);
  const base = { resumen: '', comprobado_ok: [], pendientes_propietario: [] };
  assert.equal(G.veredictoEfectivo({ ...base, veredicto: 'APTO', cierres: [], hallazgos: [] }, ['H1']).veredicto, 'INCONCLUSO', 'a previous id not mentioned');
  assert.equal(G.veredictoEfectivo({ ...base, veredicto: 'APTO', cierres: [{ id: 'H1', estado: 'cerrado', evidencia: '' }], hallazgos: [] }, ['H1']).veredicto, 'APTO');
  assert.equal(G.veredictoEfectivo({ ...base, veredicto: 'APTO', cierres: [{ id: 'H1', estado: 'abierto', evidencia: '' }], hallazgos: [] }, ['H1']).veredicto, 'NO_APTO');
  const estado = (nuevos, tocados) => ({ rondas: { codigo: {
    1: { revisada: true, abiertos: ['H1'] },
    2: { revisada: true, abiertos: ['H2'], nuevos: nuevos.map((h) => h.id), hallazgos: nuevos, archivosTocados: tocados },
  } } });
  const hs = [{ id: 'H2', archivo: 'a.js' }, { id: 'H3', archivo: 'b.js' }, { id: 'H4', archivo: 'c.js' }];
  assert.equal(G.frenoConvergencia(estado(hs, ['a.js']), 3).activo, false, '1 of 3 is below half');
  assert.equal(G.frenoConvergencia(estado(hs, ['a.js', 'b.js']), 3).activo, true, '2 of 3');
  assert.equal(G.frenoConvergencia(estado(hs, ['a.js']), 2).activo, false, 'the brake looks only at earlier rounds');
  assert.equal(G.jsonCanonico({ b: 1, a: [{ d: 1, c: 2 }] }), G.jsonCanonico({ a: [{ c: 2, d: 1 }], b: 1 }));
  assert.deepEqual(contarPruebas('ℹ tests 5\nℹ pass 4\nℹ fail 0\nℹ skipped 1\n'), { formato: 'node', total: 5, pasadas: 4, fallidas: 0, omitidas: 1 });
  assert.equal(contarPruebas('==== 3 passed, 1 skipped in 0.12s ====').total, 4);
  assert.deepEqual(lineasAnadidas('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,0 +3,2 @@\n+uno\n+dos\n'), [
    { archivo: 'x', linea: 3, texto: 'uno' }, { archivo: 'x', linea: 4, texto: 'dos' },
  ]);
});

test('4b · el riesgo de nueva sale de rsc-sw risk con la política del tronco, no la local', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roles riesgo '));
  g(dir, 'init', '-q', '-b', 'main');
  const politica = { version: 1, rules: [
    { class: 'pedidos', tier: 2, path: '^src/orders\\.js$' },
    { class: 'limites', tier: 2, path: '^src/limits\\.js$', removed: 'checkLimit' },
  ] };
  const limits = 'function checkLimit(o) { return o; }\ncheckLimit(order);\n';
  commit(dir, { '.rsc-risk.json': JSON.stringify(politica), 'src/orders.js': 'module.exports = 1;\n', 'src/limits.js': limits }, 'base');
  // The task branch commits a contradictory policy: neither HEAD nor the tree may lower the trunk's.
  g(dir, 'checkout', '-q', '-b', 'tarea');
  commit(dir, { '.rsc-risk.json': JSON.stringify({ version: 1, rules: [] }) }, 'política vacía');
  const local = JSON.parse(risk(dir, ['src/orders.js', '--json', '--policy-preview']).out);
  assert.ok(local.tier < 2, `the local policy does not raise: ${local.tier}`);
  assert.match(local.policySource, /working-tree/);
  const cli = JSON.parse(risk(dir, ['src/orders.js', '--json']).out);
  assert.equal(cli.tier, 2);
  assert.equal(cli.policySource, 'main');

  assert.equal(roles(dir, ['nueva', 't1', '--rutas', 'src/orders.js']).code, 0);
  const sub = roles(dir, ['nueva', 't2', '--rutas', 'orders.js'], {}, { cwd: join(dir, 'src') });
  assert.equal(sub.code, 0, sub.all);
  writeFileSync(join(dir, 'src', 'limits.js'), 'function checkLimit(o) { return o; }\n');
  assert.equal(roles(dir, ['nueva', 't3']).code, 0);
  writeFileSync(join(dir, 'src', 'limits.js'), `${limits}module.exports.extra = 1;\n`);
  assert.equal(roles(dir, ['nueva', 't4']).code, 0);
  writeFileSync(join(dir, 'src', 'limits.js'), limits);
  for (const id of ['t1', 't2', 't3']) {
    const e = estadoDe(dir, id);
    assert.equal(e.riesgo, 'alto', `${id}: ${e.riesgoFuente}`);
    assert.match(e.riesgoFuente, /nivel 2 .*política main/, id);
  }
  const t4 = estadoDe(dir, 't4');
  assert.equal(t4.riesgo, 'normal', t4.riesgoFuente);
  assert.match(t4.riesgoFuente, /nivel 1 .*política main/);
  escribir(dir, 't1', 'encargo-r1.md', 'x');
  const e = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(e.code, 2, e.all);
  assert.match(e.err, /RSC_ROLES_PLAN_REQUIRED/);
  assert.equal(llamadas(dir).length, 0);
});

test('2d · contención: un symlink bajo .rsc/roles da RSC_ROLES_PATH_ESCAPE y no escribe fuera', () => {
  if (process.platform === 'win32') return;
  const fuera = mkdtempSync(join(tmpdir(), 'roles fuera '));
  // (a) .rsc/roles itself points outside the repository.
  const a = repo();
  const destino = join(fuera, 'roles');
  mkdirSync(destino);
  mkdirSync(join(a, '.rsc'));
  symlinkSync(destino, join(a, '.rsc', 'roles'));
  const na = roles(a, ['nueva', 't1', '--riesgo', 'normal']);
  assert.equal(na.code, 2, na.all);
  assert.match(na.err, /RSC_ROLES_PATH_ESCAPE/);
  assert.deepEqual(readdirSync(destino), []);
  // (b) precheck-r1.json is a symlink to a victim.
  const b = repo();
  assert.equal(roles(b, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  commit(b, { 'src/app.js': 'module.exports = 2;\n' });
  const victima = join(fuera, 'victima.txt');
  writeFileSync(victima, 'intacta\n');
  symlinkSync(victima, join(tarea(b, 't1'), 'precheck-r1.json'));
  const pb = roles(b, ['precheck', 't1', '--ronda', '1', '--skip-tests']);
  assert.equal(pb.code, 2, pb.all);
  assert.match(pb.err, /RSC_ROLES_PATH_ESCAPE/);
  assert.equal(readFileSync(victima, 'utf8'), 'intacta\n');
  // (c) estado.json is a symlink: to a copy outside, and dangling.
  const c = repo();
  assert.equal(roles(c, ['nueva', 'tc', '--riesgo', 'alto']).code, 0);
  const copia = join(fuera, 'estado.json');
  writeFileSync(copia, leer(c, 'tc', 'estado.json'));
  const original = readFileSync(copia, 'utf8');
  rmSync(join(tarea(c, 'tc'), 'estado.json'));
  symlinkSync(copia, join(tarea(c, 'tc'), 'estado.json'));
  const pc = roles(c, ['plan', 'tc', '--ronda', '1'], { FAKE_EXEC: 'none', FAKE_OUT: '# plan\n' });
  assert.equal(pc.code, 2, pc.all);
  assert.match(pc.err, /RSC_ROLES_PATH_ESCAPE/);
  assert.equal(readFileSync(copia, 'utf8'), original);
  rmSync(join(tarea(c, 'tc'), 'estado.json'));
  const colgante = join(fuera, 'no-existe.json');
  symlinkSync(colgante, join(tarea(c, 'tc'), 'estado.json'));
  const pd = roles(c, ['plan', 'tc', '--ronda', '1'], { FAKE_EXEC: 'none', FAKE_OUT: '# plan\n' });
  assert.equal(pd.code, 2, pd.all);
  assert.match(pd.err, /RSC_ROLES_PATH_ESCAPE/);
  assert.equal(existsSync(colgante), false);
  assert.equal(existsSync(join(tarea(c, 'tc'), 'plan-r1.md')), false);
  assert.equal(llamadas(c).length, 0);
});

test('2e · contención de lecturas: encargos, planes, prechecks, revisiones y sellos enlazados dan PATH_ESCAPE sin modelo', () => {
  if (process.platform === 'win32') return;
  const fuera = mkdtempSync(join(tmpdir(), 'roles fuera lecturas '));
  let k = 0;
  // Swaps a task file for a link (to an identical copy outside, then dangling), runs the command and
  // restores the file. The copy is what an unchecked read would consume as if it were the task's.
  const conEnlace = (dir, id, f, args, env = {}) => {
    const p = join(tarea(dir, id), f);
    const original = existsSync(p) ? readFileSync(p) : null;
    for (const kind of ['copia', 'colgante']) {
      const destino = join(fuera, `${k++} ${f}`);
      const caso = `${args.join(' ')} · ${f} (${kind})`;
      const datos = original ?? Buffer.from(`encargo de fuera ${f}\n`);
      if (kind === 'copia') writeFileSync(destino, datos);
      rmSync(p, { force: true });
      symlinkSync(destino, p);
      const antes = llamadas(dir).length;
      const r = roles(dir, args, env);
      assert.equal(r.code, 2, `${caso}: ${r.all}`);
      assert.match(r.err, /RSC_ROLES_PATH_ESCAPE/, caso);
      assert.equal(llamadas(dir).length, antes, `${caso}: no model call`);
      assert.ok(lstatSync(p).isSymbolicLink(), `${caso}: the link is kept`);
      if (kind === 'copia') assert.deepEqual(readFileSync(destino), datos, caso);
      else assert.equal(existsSync(destino), false, caso);
      rmSync(p);
      if (original !== null) writeFileSync(p, original);
    }
  };
  // High risk: plan phase, plan review and the approved-plan gate of ejecutar.
  const a = repo();
  assert.equal(roles(a, ['nueva', 'ta', '--riesgo', 'alto']).code, 0);
  const planArgs = ['plan', 'ta', '--ronda', '1'];
  const planEnv = { FAKE_EXEC: 'none', FAKE_OUT: '# Plan r1\n' };
  escribir(a, 'ta', 'encargo-plan-r1.md', 'planifica\n');
  conEnlace(a, 'ta', 'encargo-plan-r1.md', planArgs, planEnv);
  rmSync(join(tarea(a, 'ta'), 'encargo-plan-r1.md'));
  conEnlace(a, 'ta', 'plan.md', planArgs, planEnv);
  assert.equal(roles(a, planArgs, planEnv).code, 0);
  const revPlan = ['revisar', 'ta', '--modo', 'plan', '--ronda', '1'];
  for (const f of ['plan-r1.md', 'encargo-revisor-plan-r1.md', 'plan.md']) conEnlace(a, 'ta', f, revPlan, { FAKE_REVIEW: informe() });
  assert.equal(roles(a, revPlan, { FAKE_REVIEW: informe() }).code, 0);
  escribir(a, 'ta', 'encargo-r1.md', 'implementa\n');
  const ejec = ['ejecutar', 'ta', '--ronda', '1'];
  for (const f of ['encargo-r1.md', 'plan-r1.md', 'sello-plan-r1.json']) conEnlace(a, 'ta', f, ejec);
  // The approved plan's name is derived from its round: a rewritten `archivo` is no plan at all.
  const est = estadoDe(a, 'ta');
  const estRaw = leer(a, 'ta', 'estado.json');
  writeFileSync(join(fuera, 'plan fuera.md'), leer(a, 'ta', 'plan-r1.md'));
  escribir(a, 'ta', 'estado.json', JSON.stringify({ ...est, planAprobado: { ...est.planAprobado, archivo: '../../../../plan fuera.md' } }));
  const antes = llamadas(a).length;
  const mal = roles(a, ejec);
  assert.equal(mal.code, 2, mal.all);
  assert.match(mal.err, /RSC_ROLES_PLAN_REQUIRED/);
  assert.equal(llamadas(a).length, antes);
  escribir(a, 'ta', 'estado.json', estRaw);
  const ok = roles(a, ejec);
  assert.equal(ok.code, 0, ok.all);
  assert.equal(llamadas(a).length, antes + 1);
  // Code round: precheck, code review, seal checks and estado.
  const b = listo('tb');
  conEnlace(b, 'tb', 'precheck-r1.json', ['precheck', 'tb', '--ronda', '1', '--skip-tests']);
  const rev = ['revisar', 'tb', '--ronda', '1'];
  for (const f of ['precheck-r1.json', 'encargo-revisor-r1.md', 'plan.md']) conEnlace(b, 'tb', f, rev, { FAKE_REVIEW: informe() });
  assert.equal(roles(b, rev, { FAKE_REVIEW: informe() }).code, 0);
  for (const f of ['sello-r1.json', 'revision-r1.json', 'precheck-r1.json']) {
    conEnlace(b, 'tb', f, ['verificar-sello', 'tb']);
    conEnlace(b, 'tb', f, ['estado', 'tb', '--json']);
  }
  assert.equal(roles(b, ['verificar-sello', 'tb']).code, 0);
});

const LOCK = (dir) => join(dir, '.rsc', 'roles', '.writer.lock');
const lockMuerto = (token = 'viejo') => JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid, token, tarea: 'otra', ronda: 1 });
function conLockPrevio(contenido) {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  escribir(dir, 't1', 'encargo-r1.md', 'x');
  writeFileSync(LOCK(dir), contenido);
  return dir;
}

test('5b · lock huérfano: si B lo adquiere entre la lectura de A y su recuperación, A no lo borra', () => {
  const dir = conLockPrevio(lockMuerto());
  const out = `${dir}.lock-b.json`;
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1'], { FAKE_LOCK: 'carrera', FAKE_LOCK_OUT: out }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*tarea b/);
  assert.equal(llamadas(dir).length, 0);
  const b = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(b.ok, true);
  assert.equal(JSON.parse(readFileSync(LOCK(dir), 'utf8')).token, b.token, "B's lock survives");
});

test('5c · lock huérfano: un lock que desaparece en la primera lectura no se borra si B ya lo tiene', () => {
  const dir = conLockPrevio(lockMuerto());
  const out = `${dir}.lock-b.json`;
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1'], { FAKE_LOCK: 'ausente', FAKE_LOCK_OUT: out }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*tarea b/);
  assert.equal(llamadas(dir).length, 0);
  const b = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(b.ok, true);
  assert.equal(b.mutex, false);
  assert.equal(JSON.parse(readFileSync(LOCK(dir), 'utf8')).token, b.token);
});

test('5h · lock huérfano: ENOENT en la relectura bajo el mutex no borra el lock que B acaba de tomar', () => {
  const dir = conLockPrevio(lockMuerto());
  const out = `${dir}.lock-b.json`;
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1'], { FAKE_LOCK: 'ausente2', FAKE_LOCK_OUT: out }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*tarea b/);
  assert.equal(llamadas(dir).length, 0);
  const b = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(b.ok, true);
  assert.equal(b.mutex, true, 'A already held .writer.lock.recover');
  assert.equal(JSON.parse(readFileSync(LOCK(dir), 'utf8')).token, b.token);
  assert.equal(existsSync(`${LOCK(dir)}.recover`), false);
});

test('5d · lock vivo ilegible (E/S): WRITER_BUSY no verificable y el lock se conserva', () => {
  const vivo = JSON.stringify({ pid: process.pid, token: 'vivo', tarea: 'otra', ronda: 1 });
  const dir = conLockPrevio(vivo);
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1'], { FAKE_LOCK: 'eio1' }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*no verificable/);
  assert.equal(readFileSync(LOCK(dir), 'utf8'), vivo);
  assert.equal(llamadas(dir).length, 0);
});

test('5e · lock muerto ilegible en la relectura: WRITER_BUSY, lock intacto y sin .recover', () => {
  const muerto = lockMuerto();
  const dir = conLockPrevio(muerto);
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1'], { FAKE_LOCK: 'eio2' }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY/);
  assert.equal(readFileSync(LOCK(dir), 'utf8'), muerto);
  assert.equal(existsSync(`${LOCK(dir)}.recover`), false);
  assert.equal(llamadas(dir).length, 0);
});

test('5f · lock con JSON roto: WRITER_BUSY y el contenido se conserva', () => {
  const dir = conLockPrevio('{roto');
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*no verificable/);
  assert.equal(readFileSync(LOCK(dir), 'utf8'), '{roto');
  assert.equal(llamadas(dir).length, 0);
});

test('5g · una recuperación en curso (.writer.lock.recover) da WRITER_BUSY y no toca nada', () => {
  const muerto = lockMuerto();
  const dir = conLockPrevio(muerto);
  writeFileSync(`${LOCK(dir)}.recover`, '1\n');
  const r = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*\.writer\.lock\.recover/);
  assert.equal(readFileSync(LOCK(dir), 'utf8'), muerto);
  assert.equal(readFileSync(`${LOCK(dir)}.recover`, 'utf8'), '1\n');
  assert.equal(llamadas(dir).length, 0);
});

test('6b · formato de parche fijado: diff.noprefix no oculta un secreto histórico ni un skip', () => {
  const dir = repo();
  g(dir, 'config', 'diff.noprefix', 'true');
  g(dir, 'config', 'diff.mnemonicPrefix', 'true');
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  const secreto = ['sk', 'Q7x'.repeat(9)].join('-');
  const salto = ['test', 'skip'].join('.');
  const con = commit(dir, { 'src/config.js': `module.exports = { token: "${secreto}" };\n` }, 'añade config');
  commit(dir, { 'src/config.js': null, 'test/extra.test.js': `const test = require('node:test');\n${salto}('luego', () => {});\n` }, 'quita config');
  const r = roles(dir, ['precheck', 't1', '--skip-tests']);
  assert.equal(r.code, 1, r.all);
  const raw = leer(dir, 't1', 'precheck-r1.json');
  const bl = JSON.parse(raw).bloqueantes;
  // Only `git show` of the commit that added it can see the secret: the final diff no longer has it.
  assert.deepEqual(bl.filter((b) => b.regla === 'SECRETO'), [{ regla: 'SECRETO', tipo: 'token_sk', ubicacion: 'src/config.js:1', commit: con.slice(0, 10) }]);
  assert.deepEqual(bl.filter((b) => b.regla === 'SKIP_ANADIDO'), [{ regla: 'SKIP_ANADIDO', ubicacion: 'test/extra.test.js:2' }]);
  for (const texto of [r.out, r.err, raw]) assert.equal(texto.includes(secreto), false);
});

test('6c · precheck y revisar: una lectura Git que falla da 2 RSC_ROLES_GIT sin informe ni sello', () => {
  const dir = repo();
  const modos = ['check:128', 'check:signal', 'check:error', 'check:2vacio', 'show:128', 'revlist:128', 'filtro:128', 'u0:128'];
  modos.forEach((_, i) => assert.equal(roles(dir, ['nueva', `c${i}`, '--riesgo', 'normal']).code, 0));
  commit(dir, { 'src/app.js': 'module.exports = 9;\n' });
  modos.forEach((modo, i) => {
    const r = roles(dir, ['precheck', `c${i}`, '--skip-tests'], { FAKE_GIT_FAIL: modo }, { hook: true });
    assert.equal(r.code, 2, `${modo}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_GIT/, modo);
    assert.equal(existsSync(join(tarea(dir, `c${i}`), 'precheck-r1.json')), false, modo);
  });
  const v = listo('rv');
  const r = roles(v, ['revisar', 'rv', '--ronda', '1'], { FAKE_REVIEW: informe(), FAKE_GIT_FAIL: 'nombres:128' }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_GIT/);
  assert.equal(llamadas(v, 'revisor').length, 0);
  assert.equal(existsSync(join(tarea(v, 'rv'), 'sello-r1.json')), false);
});

test('6d · --test-cmd no se filtra: se guarda como custom con prefijo SHA-256', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  commit(dir, { 'scripts/t.js': "console.log('# tests 1\\n# pass 1\\n# fail 0');\n" });
  const marca = `MARCADOR_${randomBytes(6).toString('hex')}`;
  const cmd = `node scripts/t.js ${marca}`;
  const p = roles(dir, ['precheck', 't1', '--ronda', '1', '--test-cmd', cmd]);
  assert.equal(p.code, 0, p.all);
  const raw = leer(dir, 't1', 'precheck-r1.json');
  const pre = JSON.parse(raw);
  assert.equal(pre.pruebas.comando, 'custom');
  assert.equal(pre.pruebas.comando_sha256, G.sha256(cmd).slice(0, 12));
  const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(r.code, 0, r.all);
  const [rev] = llamadas(dir, 'revisor');
  assert.match(rev.input, new RegExp(`- Pruebas: custom \\(sha256 ${pre.pruebas.comando_sha256}\\) → salida 0`));
  for (const texto of [p.out, p.err, r.out, r.err, raw, rev.input]) assert.equal(texto.includes(marca), false);
});

test('6e · un precheck antiguo con el comando literal no lo pasa al revisor', () => {
  const variantes = [['MARCADOR2', { comando: 'node scripts/t.js MARCADOR2' }], ['MARCADOR3', { comando: 'node x', comando_sha256: 'MARCADOR3' }]];
  for (const [marca, campos] of variantes) {
    const dir = listo();
    const pre = JSON.parse(leer(dir, 't1', 'precheck-r1.json'));
    delete pre.sha256;
    pre.pruebas = { ejecutadas: true, ...campos, codigo: 0, formato: 'node', total: 1, pasadas: 1, fallidas: 0, omitidas: 0 };
    pre.sha256 = G.firmar(pre, 'sha256');
    escribir(dir, 't1', 'precheck-r1.json', `${JSON.stringify(pre, null, 2)}\n`);
    const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
    assert.equal(r.code, 0, r.all);
    const [rev] = llamadas(dir, 'revisor');
    assert.match(rev.input, /- Pruebas: custom → salida 0/, marca);
    assert.equal(rev.input.includes(marca), false, marca);
  }
});

test('6f · DIFF_CHECK reconoce nombres que empiezan por -, + o espacio y salta la línea de contenido', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  commit(dir, { '-normal.js': 'const a = 1; \n', '+mas.js': 'const a = 1; \n', ' espacio.js': 'const a = 1; \n', 'src/trampa.txt': ' \tx.js:9: tab in indent.\n' });
  const r = roles(dir, ['precheck', 't1', '--skip-tests']);
  assert.equal(r.code, 1, r.all);
  const dc = JSON.parse(leer(dir, 't1', 'precheck-r1.json')).bloqueantes.filter((b) => b.regla === 'DIFF_CHECK');
  assert.equal(dc.length, 1);
  assert.deepEqual([...dc[0].ubicaciones].sort(), [
    '-normal.js:1: trailing whitespace.', '+mas.js:1: trailing whitespace.', ' espacio.js:1: trailing whitespace.',
    'src/trampa.txt:1: space before tab in indent.',
  ].sort());
});

test('6g · un precheck con fallo operativo invalida el informe verde anterior de la ronda abierta', () => {
  // error0: status 0 and the real stdout, but spawnSync also reports a process error (EPERM).
  for (const modo of ['nombres:128', 'symref:128', 'nombres:error0']) {
    const dir = listo();
    const f = join(tarea(dir, 't1'), 'precheck-r1.json');
    const p = roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests'], { FAKE_GIT_FAIL: modo }, { hook: true });
    assert.equal(p.code, 2, `${modo}: ${p.all}`);
    assert.match(p.err, /RSC_ROLES_GIT/, modo);
    assert.equal(existsSync(f), false, `${modo}: the previous green report is gone`);
    const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
    assert.equal(r.code, 2, r.all);
    assert.match(r.err, /RSC_ROLES_PRECHECK_REQUIRED/);
    assert.equal(llamadas(dir, 'revisor').length, 0, modo);
    assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
    const ok = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
    assert.equal(ok.code, 0, ok.all);
    assert.equal(llamadas(dir, 'revisor').length, 1);
    if (modo !== 'nombres:128') continue;
    const sellado = readFileSync(f, 'utf8');
    const s = roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests'], { FAKE_GIT_FAIL: modo }, { hook: true });
    assert.equal(s.code, 2, s.all);
    assert.match(s.err, /RSC_ROLES_ROUND_DONE/);
    assert.equal(readFileSync(f, 'utf8'), sellado, 'a sealed round keeps its report byte for byte');
    assert.equal(roles(dir, ['verificar-sello', 't1']).code, 0);
  }
});

test('6h · si el informe nuevo no se puede escribir, el verde anterior de la ronda abierta se invalida', () => {
  const dir = listo();
  const f = join(tarea(dir, 't1'), 'precheck-r1.json');
  // Same HEAD, failing tests, and the new report cannot be written (EACCES before truncating).
  const falla = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`;
  const p = roles(dir, ['precheck', 't1', '--ronda', '1', '--test-cmd', falla], { FAKE_WRITE_FAIL: 'precheck-r1.json' }, { hook: true });
  assert.equal(p.code, 2, p.all);
  assert.match(p.err, /EACCES/);
  assert.equal(existsSync(f), false, 'the previous green report is gone');
  const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_PRECHECK_REQUIRED/);
  assert.equal(llamadas(dir, 'revisor').length, 0);
});

test('6i · una ruta con espacio y tabulador (cabecera citada con tabulador final) se lee en el diff y en git show', () => {
  if (process.platform === 'win32') return;
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  const ruta = 'test/a b\tc.test.js';
  const secreto = ['sk', 'T4b'.repeat(9)].join('-');
  const salto = ['test', 'skip'].join('.');
  const c = commit(dir, { [ruta]: `const test = require('node:test');\n${salto}('x', () => {});\nconst k = "${secreto}";\n` });
  const r = roles(dir, ['precheck', 't1', '--skip-tests']);
  assert.equal(r.code, 1, r.all);
  const raw = leer(dir, 't1', 'precheck-r1.json');
  const bl = JSON.parse(raw).bloqueantes;
  assert.deepEqual(bl.filter((b) => b.regla === 'SKIP_ANADIDO'), [{ regla: 'SKIP_ANADIDO', ubicacion: `${ruta}:2` }]);
  // From the aggregated diff (commit null) and from `git show` of the commit that added it.
  assert.deepEqual(bl.filter((b) => b.regla === 'SECRETO'), [
    { regla: 'SECRETO', tipo: 'token_sk', ubicacion: `${ruta}:3`, commit: null },
    { regla: 'SECRETO', tipo: 'token_sk', ubicacion: `${ruta}:3`, commit: c.slice(0, 10) },
  ]);
  for (const texto of [r.out, r.err, raw]) assert.equal(texto.includes(secreto), false);
});

test('7b · rama asignada: plan, ejecutar y revisar la comprueban bajo el lock', () => {
  const desvio = { FAKE_BRANCH_ON_LOCK: 'desvio' };
  const p = repo();
  assert.equal(roles(p, ['nueva', 'tp', '--riesgo', 'alto']).code, 0);
  const rp = roles(p, ['plan', 'tp', '--ronda', '1'], { ...desvio, FAKE_EXEC: 'none' }, { hook: true });
  assert.equal(rp.code, 2, rp.all);
  assert.match(rp.err, /RSC_ROLES_BRANCH .*rama activa desvio, asignada main/);
  assert.equal(existsSync(join(tarea(p, 'tp'), 'plan-r1.md')), false);
  assert.equal(llamadas(p).length, 0);

  const e = repo();
  assert.equal(roles(e, ['nueva', 'te', '--riesgo', 'normal']).code, 0);
  escribir(e, 'te', 'encargo-r1.md', 'x');
  const re = roles(e, ['ejecutar', 'te', '--ronda', '1'], desvio, { hook: true });
  assert.equal(re.code, 2, re.all);
  assert.match(re.err, /RSC_ROLES_BRANCH/);
  assert.equal(existsSync(join(tarea(e, 'te'), 'entrega-r1.md')), false);
  assert.equal(llamadas(e).length, 0);

  const r = listo('tr');
  const rr = roles(r, ['revisar', 'tr', '--ronda', '1'], { ...desvio, FAKE_REVIEW: informe() }, { hook: true });
  assert.equal(rr.code, 2, rr.all);
  assert.match(rr.err, /RSC_ROLES_BRANCH/);
  assert.equal(existsSync(join(tarea(r, 'tr'), 'sello-r1.json')), false);
  assert.equal(llamadas(r).length, 0);
});

test('7c · un cambio de rama durante el modelo descarta el plan o la revisión', () => {
  const a = repo();
  assert.equal(roles(a, ['nueva', 'tp', '--riesgo', 'alto']).code, 0);
  const p = roles(a, ['plan', 'tp', '--ronda', '1'], { FAKE_EXEC: 'rama' });
  assert.equal(p.code, 2, p.all);
  assert.match(p.err, /RSC_ROLES_PLAN_MUTATED/);
  assert.equal(existsSync(join(tarea(a, 'tp'), 'plan-r1.md')), false);
  const b = listo('tr');
  const r = roles(b, ['revisar', 'tr', '--ronda', '1'], { FAKE_REVIEW: informe(), FAKE_REV_RAMA: '1' });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_REVIEWER_MUTATED/);
  assert.equal(existsSync(join(tarea(b, 'tr'), 'sello-r1.json')), false);
});

test('7d · el sello firma la rama: en otra rama verificar-sello da 2 y no se puede publicar', () => {
  const dir = listo();
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  assert.equal(JSON.parse(leer(dir, 't1', 'sello-r1.json')).rama, 'main');
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 0);
  g(dir, 'checkout', '-q', '-b', 'otra');
  const v = roles(dir, ['verificar-sello', 't1']);
  assert.equal(v.code, 2, v.all);
  assert.match(v.err, /RSC_ROLES_SEAL_INVALID .*rama activa otra, sellada main/);
  assert.equal(JSON.parse(roles(dir, ['estado', 't1', '--json']).out).puede_publicar, false);
});

test('7e(a-c) · HEAD separado: un error de Git nunca pasa por HEAD separado; uno confirmado sí y sella', () => {
  const dir = repo();
  g(dir, 'checkout', '-q', '--detach');
  assert.equal(roles(dir, ['nueva', 'td', '--riesgo', 'normal']).code, 0);
  const est = estadoDe(dir, 'td');
  assert.equal(est.rama, null);
  assert.equal(est.ramaEstado, 'detached');
  escribir(dir, 'td', 'encargo-r1.md', 'x');
  g(dir, 'checkout', '-q', 'main');
  for (const modo of ['symref:128', 'symref:error']) {
    const r = roles(dir, ['ejecutar', 'td', '--ronda', '1'], { FAKE_GIT_FAIL: modo }, { hook: true });
    assert.equal(r.code, 2, `${modo}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_GIT/, modo);
  }
  const b = roles(dir, ['ejecutar', 'td', '--ronda', '1']);
  assert.equal(b.code, 2, b.all);
  assert.match(b.err, /RSC_ROLES_BRANCH .*rama activa main, asignada \(detached\)/);
  assert.equal(llamadas(dir).length, 0);
  g(dir, 'checkout', '-q', '--detach');
  const c = roles(dir, ['ejecutar', 'td', '--ronda', '1']);
  assert.equal(c.code, 0, c.all);
  assert.equal(llamadas(dir, 'ejecutor').length, 1);
  assert.equal(roles(dir, ['precheck', 'td', '--ronda', '1', '--skip-tests']).code, 0);
  assert.equal(roles(dir, ['revisar', 'td', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  const sello = JSON.parse(leer(dir, 'td', 'sello-r1.json'));
  assert.equal(sello.rama, null);
  assert.equal(sello.ramaEstado, 'detached');
  assert.equal(roles(dir, ['verificar-sello', 'td']).code, 0);
  assert.equal(JSON.parse(roles(dir, ['estado', 'td', '--json']).out).puede_publicar, true);
});

test('7e(h) · una tarea histórica con rama null sin confirmar no llama al modelo ni puede publicar', () => {
  const dir = repo();
  g(dir, 'checkout', '-q', '--detach');
  assert.equal(roles(dir, ['nueva', 'th', '--riesgo', 'normal']).code, 0);
  escribir(dir, 'th', 'encargo-r1.md', 'x');
  assert.equal(roles(dir, ['ejecutar', 'th', '--ronda', '1']).code, 0);
  assert.equal(roles(dir, ['precheck', 'th', '--ronda', '1', '--skip-tests']).code, 0);
  assert.equal(roles(dir, ['revisar', 'th', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  // What the previous version wrote, both for a detached HEAD and for a git error: `rama: null`, no
  // confirmation, and a seal that does not sign the branch.
  const est = estadoDe(dir, 'th');
  delete est.ramaEstado;
  const sello = JSON.parse(leer(dir, 'th', 'sello-r1.json'));
  delete sello.rama;
  delete sello.ramaEstado;
  delete sello.firma;
  sello.firma = G.firmar(sello);
  const selloRaw = `${JSON.stringify(sello, null, 2)}\n`;
  escribir(dir, 'th', 'sello-r1.json', selloRaw);
  est.rondas.codigo[1].sello_sha256 = G.sha256(selloRaw);
  escribir(dir, 'th', 'estado.json', `${JSON.stringify(est, null, 2)}\n`);
  const v = roles(dir, ['verificar-sello', 'th']);
  assert.equal(v.code, 2, v.all);
  assert.match(v.err, /RSC_ROLES_SEAL_INVALID/);
  assert.equal(JSON.parse(roles(dir, ['estado', 'th', '--json']).out).puede_publicar, false);
  // precheck of the open round 2: operational error before scanning or testing, and no report left.
  escribir(dir, 'th', 'precheck-r2.json', leer(dir, 'th', 'precheck-r1.json'));
  const marca = `${dir} pruebas ejecutadas`;
  const cmd = `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync(process.argv[1], 'x')" ${JSON.stringify(marca)}`;
  const pc = roles(dir, ['precheck', 'th', '--ronda', '2', '--test-cmd', cmd]);
  assert.equal(pc.code, 2, pc.all);
  assert.match(pc.err, /RSC_ROLES_BRANCH .*sin confirmar/);
  assert.equal(existsSync(join(tarea(dir, 'th'), 'precheck-r2.json')), false);
  assert.equal(existsSync(marca), false, 'the test command never ran');
  escribir(dir, 'th', 'encargo-r2.md', 'x');
  const llamadasAntes = llamadas(dir).length;
  const e = roles(dir, ['ejecutar', 'th', '--ronda', '2']);
  assert.equal(e.code, 2, e.all);
  assert.match(e.err, /RSC_ROLES_BRANCH .*sin confirmar/);
  assert.equal(llamadas(dir).length, llamadasAntes, 'no model call');
});

test('7e(d) · nueva no crea la tarea si no puede leer la rama', () => {
  const dir = repo();
  const r = roles(dir, ['nueva', 'tx', '--riesgo', 'normal'], { FAKE_GIT_FAIL: 'symref:128' }, { hook: true });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_GIT/);
  assert.equal(existsSync(tarea(dir, 'tx')), false);
});

test('7e(e) · plan: un fallo de rama o de HEAD en la foto previa corta sin modelo; en la posterior descarta', () => {
  const casos = [
    ['symref:128', '2', 0],
    ['head:128', '1', 0],
    ['head:128', '2', 1],
  ];
  for (const [modo, desde, esperadas] of casos) {
    const dir = repo();
    assert.equal(roles(dir, ['nueva', 'pd', '--riesgo', 'alto']).code, 0);
    const r = roles(dir, ['plan', 'pd', '--ronda', '1'], { FAKE_EXEC: 'none', FAKE_GIT_FAIL: modo, FAKE_GIT_FAIL_DESDE: desde }, { hook: true });
    const caso = `${modo} desde ${desde}`;
    assert.equal(r.code, 2, `${caso}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_GIT/, caso);
    assert.equal(llamadas(dir).length, esperadas, caso);
    assert.equal(existsSync(join(tarea(dir, 'pd'), 'plan-r1.md')), false, caso);
  }
});

test('7e(f) · revisar: un fallo de rama o de HEAD en la foto previa corta sin modelo; en la posterior no sella', () => {
  const casos = [
    ['symref:128', '3', 1],
    ['head:128', '2', 0],
    ['head:128', '3', 1],
  ];
  for (const [modo, desde, esperadas] of casos) {
    const dir = listo('rv');
    const r = roles(dir, ['revisar', 'rv', '--ronda', '1'], { FAKE_REVIEW: informe(), FAKE_GIT_FAIL: modo, FAKE_GIT_FAIL_DESDE: desde }, { hook: true });
    const caso = `${modo} desde ${desde}`;
    assert.equal(r.code, 2, `${caso}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_GIT/, caso);
    assert.equal(llamadas(dir, 'revisor').length, esperadas, caso);
    assert.equal(existsSync(join(tarea(dir, 'rv'), 'sello-r1.json')), false, caso);
    assert.equal(estadoDe(dir, 'rv').rondas.codigo[1]?.revisada, undefined, caso);
  }
});

test('7e(g) · verificar-sello: no poder leer la rama es RSC_ROLES_GIT, nunca un sello válido', () => {
  const dir = listo('tg');
  assert.equal(roles(dir, ['revisar', 'tg', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  assert.equal(roles(dir, ['verificar-sello', 'tg']).code, 0);
  const v = roles(dir, ['verificar-sello', 'tg'], { FAKE_GIT_FAIL: 'symref:128' }, { hook: true });
  assert.equal(v.code, 2, v.all);
  assert.match(v.err, /^RSC_ROLES_GIT /m);
  assert.doesNotMatch(v.err, /RSC_ROLES_SEAL_INVALID/);
  const s = roles(dir, ['estado', 'tg', '--json'], { FAKE_GIT_FAIL: 'symref:128' }, { hook: true });
  assert.equal(s.code, 0, s.all);
  assert.equal(JSON.parse(s.out).puede_publicar, false);
});

test('7e(i) · ejecutar exige HEAD antes y después del Ejecutor; revisar y verificar-sello no confunden un fallo de Git', () => {
  for (const [desde, esperadas] of [['1', 0], ['2', 1]]) {
    const dir = repo();
    assert.equal(roles(dir, ['nueva', 'te', '--riesgo', 'normal']).code, 0);
    escribir(dir, 'te', 'encargo-r1.md', 'x');
    const r = roles(dir, ['ejecutar', 'te', '--ronda', '1'], { FAKE_GIT_FAIL: 'head:128', FAKE_GIT_FAIL_DESDE: desde }, { hook: true });
    const caso = `head:128 desde ${desde}`;
    assert.equal(r.code, 2, `${caso}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_GIT/, caso);
    assert.equal(llamadas(dir, 'ejecutor').length, esperadas, caso);
    assert.equal(existsSync(join(tarea(dir, 'te'), 'ejecucion-r1.json')), false, caso);
    const est = estadoDe(dir, 'te');
    assert.equal(est.rondas.codigo[1], undefined, caso);
    assert.equal(est.rondaCodigo, 0, caso);
  }
  const v = listo('rs');
  const s = roles(v, ['revisar', 'rs', '--ronda', '1'], { FAKE_REVIEW: informe(), FAKE_GIT_FAIL: 'status:128' }, { hook: true });
  assert.equal(s.code, 2, s.all);
  assert.match(s.err, /RSC_ROLES_GIT/);
  assert.doesNotMatch(s.err, /RSC_ROLES_PRECHECK_REQUIRED/);
  assert.equal(llamadas(v, 'revisor').length, 0);
  assert.equal(existsSync(join(tarea(v, 'rs'), 'sello-r1.json')), false);
  assert.equal(roles(v, ['revisar', 'rs', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  for (const modo of ['status:128', 'head:128', 'head:error0']) {
    const x = roles(v, ['verificar-sello', 'rs'], { FAKE_GIT_FAIL: modo }, { hook: true });
    assert.equal(x.code, 2, `${modo}: ${x.all}`);
    assert.match(x.err, /^RSC_ROLES_GIT /m, modo);
    assert.doesNotMatch(x.err, /RSC_ROLES_SEAL_INVALID/, modo);
  }
  assert.equal(roles(v, ['verificar-sello', 'rs']).code, 0);
});

test('6j · si fallan la escritura del informe nuevo y el borrado del anterior, revisar sigue bloqueado hasta un precheck nuevo', () => {
  const falla = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`;
  const casos = [
    ['escritura', ['--test-cmd', falla], { FAKE_WRITE_FAIL: 'precheck-r1.json' }, /EACCES simulado/],
    ['operativo', ['--skip-tests'], { FAKE_GIT_FAIL: 'nombres:128' }, /RSC_ROLES_GIT/],
  ];
  for (const [caso, extra, env, error] of casos) {
    const dir = listo();
    const f = join(tarea(dir, 't1'), 'precheck-r1.json');
    const verde = readFileSync(f, 'utf8');
    const p = roles(dir, ['precheck', 't1', '--ronda', '1', ...extra], { ...env, FAKE_RM_FAIL: 'precheck-r1.json' }, { hook: true });
    assert.equal(p.code, 2, `${caso}: ${p.all}`);
    assert.match(p.err, error, caso);
    assert.doesNotMatch(p.err, /al borrar/, `${caso}: the removal error does not hide the original one`);
    // Same HEAD and the earlier green report is still on disk byte for byte: it must not be accepted.
    assert.equal(readFileSync(f, 'utf8'), verde, caso);
    assert.equal(estadoDe(dir, 't1').rondas.codigo[1].precheck.pendiente, true, caso);
    const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
    assert.equal(r.code, 2, `${caso}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_PRECHECK_REQUIRED/, caso);
    assert.equal(llamadas(dir, 'revisor').length, 0, caso);
    assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0, caso);
    const ok = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
    assert.equal(ok.code, 0, `${caso}: ${ok.all}`);
    assert.equal(llamadas(dir, 'revisor').length, 1, caso);
  }
  // A report from an earlier finished attempt (restored after a newer one) is not the linked one.
  const dir = listo();
  const f = join(tarea(dir, 't1'), 'precheck-r1.json');
  const viejo = readFileSync(f, 'utf8');
  assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
  writeFileSync(f, viejo);
  const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_PRECHECK_REQUIRED/);
  assert.equal(llamadas(dir, 'revisor').length, 0);
});

test('6k · un commit raíz importado se inspecciona aunque log.showRoot=false', () => {
  const dir = repo();
  g(dir, 'config', 'log.showRoot', 'false');
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  const otro = mkdtempSync(join(tmpdir(), 'roles importado '));
  g(otro, 'init', '-q', '-b', 'main');
  const secreto = ['sk', 'R0t'.repeat(9)].join('-');
  const raiz = commit(otro, { 'vendor/cfg.js': `module.exports = { token: "${secreto}" };\n` }, 'raíz importada');
  commit(otro, { 'vendor/cfg.js': null, 'vendor/ok.js': 'module.exports = 0;\n' }, 'quita cfg');
  g(dir, 'fetch', '-q', otro, 'main:importada');
  g(dir, 'merge', '-q', '--allow-unrelated-histories', '--no-edit', 'importada');
  assert.equal(g(dir, 'rev-list', '--max-parents=0', 'HEAD').split('\n').includes(raiz), true);
  const r = roles(dir, ['precheck', 't1', '--skip-tests']);
  assert.equal(r.code, 1, r.all);
  const raw = leer(dir, 't1', 'precheck-r1.json');
  assert.deepEqual(JSON.parse(raw).bloqueantes.filter((b) => b.regla === 'SECRETO'), [
    { regla: 'SECRETO', tipo: 'token_sk', ubicacion: 'vendor/cfg.js:1', commit: raiz.slice(0, 10) },
  ]);
  for (const texto of [r.out, r.err, raw]) assert.equal(texto.includes(secreto), false);
});

test('6l · rutas con U+2028 y U+2029: diff agregado, git show y DIFF_CHECK conservan ruta y línea exactas', () => {
  for (const sep of [' ', ' ']) {
    const dir = repo();
    assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
    const ruta = `test/a${sep}b.test.js`;
    const ws = `src/w${sep}s.js`;
    const secreto = ['sk', 'U2u'.repeat(9)].join('-');
    const salto = ['test', 'skip'].join('.');
    const c = commit(dir, { [ruta]: `const test = require('node:test');\n${salto}('x', () => {});\nconst k = "${secreto}";\n`, [ws]: 'const a = 1; \n' });
    const r = roles(dir, ['precheck', 't1', '--skip-tests']);
    const etiqueta = `U+${sep.codePointAt(0).toString(16)}`;
    assert.equal(r.code, 1, `${etiqueta}: ${r.all}`);
    const raw = leer(dir, 't1', 'precheck-r1.json');
    const bl = JSON.parse(raw).bloqueantes;
    assert.deepEqual(bl.filter((b) => b.regla === 'SKIP_ANADIDO'), [{ regla: 'SKIP_ANADIDO', ubicacion: `${ruta}:2` }], etiqueta);
    assert.deepEqual(bl.filter((b) => b.regla === 'SECRETO'), [
      { regla: 'SECRETO', tipo: 'token_sk', ubicacion: `${ruta}:3`, commit: null },
      { regla: 'SECRETO', tipo: 'token_sk', ubicacion: `${ruta}:3`, commit: c.slice(0, 10) },
    ], etiqueta);
    const dc = bl.filter((b) => b.regla === 'DIFF_CHECK');
    assert.equal(dc.length, 1, etiqueta);
    assert.deepEqual(dc[0].ubicaciones, [`${ws}:1: trailing whitespace.`], etiqueta);
    for (const texto of [r.out, r.err, raw]) assert.equal(texto.includes(secreto), false);
    // The parsers alone, unquoted and quoted headers included.
    assert.deepEqual(lineasAnadidas(`diff --git a/x b/x\n+++ b/d${sep}e.js\n@@ -0,0 +1 @@\n+uno\n`), [{ archivo: `d${sep}e.js`, linea: 1, texto: 'uno' }], etiqueta);
    assert.deepEqual(lineasAnadidas(`diff --git a/x b/x\n+++ "b/d${sep}e\\tf.js"\t\n@@ -0,0 +1 @@\n+uno\n`), [{ archivo: `d${sep}e\tf.js`, linea: 1, texto: 'uno' }], etiqueta);
    assert.deepEqual(P.diagnosticosCheck(`w${sep}s.js:7: trailing whitespace.\n+x \n`), [`w${sep}s.js:7: trailing whitespace.`], etiqueta);
  }
});

test('2f · la raíz conserva su nombre exacto (espacio o CR final, bytes no UTF-8): nueva no escribe en el repositorio hermano', () => {
  if (process.platform === 'win32') return; // Windows does not allow a directory name ending in a space or CR.
  const crear = (d) => {
    mkdirSync(d);
    g(d, 'init', '-q', '-b', 'main');
    writeFileSync(join(d, 'README.md'), '# demo\n');
    g(d, 'add', '-A');
    g(d, 'commit', '-q', '-m', 'base');
    return d;
  };
  for (const [nombre, etiqueta] of [['repo ', 'espacio'], ['repo\r', 'CR']]) {
    const padre = mkdtempSync(join(tmpdir(), 'roles hermanos '));
    const hermano = crear(join(padre, 'repo'));
    const propio = crear(join(padre, nombre));
    const r = roles(propio, ['nueva', 't1', '--riesgo', 'normal']);
    assert.equal(r.code, 0, `${etiqueta}: ${r.all}`);
    assert.equal(existsSync(join(tarea(propio, 't1'), 'estado.json')), true, etiqueta);
    assert.equal(existsSync(join(hermano, '.rsc', 'roles')), false, etiqueta);
  }
  if (process.platform === 'darwin') return; // APFS only stores UTF-8 names.
  // A root ending in byte 0xff: Node shows the working directory as `repo�`, the exact name of a
  // sibling repository. Created and entered from sh, since an argv string cannot carry that byte.
  const padre = mkdtempSync(join(tmpdir(), 'roles hermanos '));
  const hermano = crear(join(padre, 'repo�'));
  const propio = Buffer.concat([Buffer.from(join(padre, 'repo')), Buffer.from([0xff])]);
  const env = { ...process.env, PADRE: padre, NODO: process.execPath, RSC };
  delete env.NODE_TEST_CONTEXT;
  const guion = [
    'set -e',
    'd="$(printf "%s/repo\\377" "$PADRE")"',
    'mkdir "$d" && cd "$d"',
    'git init -q -b main && printf "# demo\\n" > README.md && git add -A && git -c user.name=t -c user.email=t@t commit -q -m base',
    'exec "$NODO" "$RSC" roles nueva t1 --riesgo normal',
  ].join('\n');
  const r = spawnSync('/bin/sh', ['-c', guion], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /^RSC_ROLES_NOT_A_REPO .*UTF-8/m);
  assert.equal(existsSync(join(hermano, '.rsc', 'roles')), false, 'the sibling stays intact');
  assert.equal(existsSync(Buffer.concat([propio, Buffer.from('/.rsc/roles')])), false, 'nothing is written in the lossy root either');
  assert.equal(existsSync(Buffer.concat([propio, Buffer.from('/README.md')])), true, 'the non-UTF-8 repository was really created');
});

test('gates · parche: una cabecera +++ sin prefijo b/ se rechaza; /dev/null no', () => {
  assert.throws(() => lineasAnadidas('diff --git a/x b/x\n--- a/x\n+++ src/x.js\n@@ -0,0 +1 @@\n+uno\n'), (e) => e.code === 'RSC_ROLES_PATCH_FORMAT');
  assert.deepEqual(lineasAnadidas('diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-uno\n'), []);
  // Quoted header ended by git's delimiting tab (a path with a space and a tab), and octal escapes.
  const citada = 'diff --git "a/d e/a b\\tc.js" "b/d e/a b\\tc.js"\nnew file mode 100644\n--- /dev/null\n+++ "b/d e/a b\\tc.js"\t\n@@ -0,0 +1,2 @@\n+uno\n+dos\n';
  assert.deepEqual(lineasAnadidas(citada), [{ archivo: 'd e/a b\tc.js', linea: 1, texto: 'uno' }, { archivo: 'd e/a b\tc.js', linea: 2, texto: 'dos' }]);
  assert.deepEqual(lineasAnadidas('diff --git a/x b/x\n+++ "b/x\\001y \\"z\\".js"\n@@ -0,0 +1 @@\n+uno\n'), [{ archivo: 'x\u0001y "z".js', linea: 1, texto: 'uno' }]);
  assert.throws(() => lineasAnadidas('diff --git a/x b/x\n--- a/x\n+++ "src/x b.js"\t\n@@ -0,0 +1 @@\n+uno\n'), (e) => e.code === 'RSC_ROLES_PATCH_FORMAT');
});

test('5i · precheck toma el lock de escritor: un plan u otro precheck solapados dan WRITER_BUSY y no pisan nada', async (t) => {
  const { spawn } = await import('node:child_process');
  // Barrier: the precheck's test command announces it is running, then waits until released.
  const espera = join(FAKES, 'barrera.cjs');
  writeFileSync(espera, `const fs = require('node:fs');
const [dentro, suelta] = process.argv.slice(2);
fs.writeFileSync(dentro, '');
const fin = Date.now() + 60000;
while (!fs.existsSync(suelta)) { if (Date.now() > fin) process.exit(1); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
`);
  for (const rival of ['plan', 'precheck']) {
    await t.test(rival, async () => {
      const dir = listo();
      const T = tarea(dir, 't1');
      const [dentro, suelta] = [`${dir}.dentro`, `${dir}.suelta`];
      const cmd = [process.execPath, espera, dentro, suelta].map((x) => JSON.stringify(x)).join(' ');
      const env = { ...process.env, RSC_ROLES_EXECUTOR_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]), FAKE_LOG: logOf(dir), FAKE_EXEC: 'none' };
      delete env.NODE_TEST_CONTEXT;
      const a = spawn(process.execPath, [RSC, 'roles', 'precheck', 't1', '--ronda', '1', '--test-cmd', cmd], { cwd: dir, env });
      let salida = '';
      a.stdout.on('data', (d) => { salida += d; });
      a.stderr.on('data', (d) => { salida += d; });
      const fin = new Promise((res) => a.on('close', res));
      try {
        for (let i = 0; !existsSync(dentro); i++) {
          assert.ok(i < 3000, `the first precheck never reached its tests: ${salida}`);
          await new Promise((res) => setTimeout(res, 20));
        }
        const estadoA = readFileSync(join(T, 'estado.json'), 'utf8');
        const informeA = readFileSync(join(T, 'precheck-r1.json'), 'utf8');
        const intento = JSON.parse(estadoA).rondas.codigo[1].precheck.intento;
        assert.equal(JSON.parse(estadoA).rondas.codigo[1].precheck.pendiente, true);
        const r = rival === 'plan'
          ? roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none' })
          : roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']);
        assert.equal(r.code, 2, r.all);
        assert.match(r.err, /RSC_ROLES_WRITER_BUSY .*tarea t1/);
        assert.equal(llamadas(dir).length, 0);
        assert.equal(existsSync(join(T, 'plan-r1.md')), false);
        assert.equal(readFileSync(join(T, 'estado.json'), 'utf8'), estadoA, 'the contender wrote nothing');
        assert.equal(readFileSync(join(T, 'precheck-r1.json'), 'utf8'), informeA);
        writeFileSync(suelta, '');
        assert.equal(await fin, 0, salida);
        // One finished attempt, linked to its own report.
        const est = estadoDe(dir, 't1');
        assert.deepEqual(est.rondas.codigo[1].precheck, { intento });
        assert.equal(JSON.parse(leer(dir, 't1', 'precheck-r1.json')).intento, intento);
      } finally {
        writeFileSync(suelta, '');
        await fin;
      }
      // Once released, the contender runs: the plan is kept whole and the precheck link stays coherent.
      if (rival === 'plan') {
        const p = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none', FAKE_OUT: 'PLAN-5I\n' });
        assert.equal(p.code, 0, p.all);
        const est = estadoDe(dir, 't1');
        assert.equal(est.rondas.plan[1].plan_sha256, G.sha256(leer(dir, 't1', 'plan-r1.md')));
        assert.equal(est.rondas.codigo[1].precheck.intento, JSON.parse(leer(dir, 't1', 'precheck-r1.json')).intento);
      } else {
        assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
        const est = estadoDe(dir, 't1');
        assert.equal(est.rondas.codigo[1].precheck.pendiente, undefined);
        assert.equal(est.rondas.codigo[1].precheck.intento, JSON.parse(leer(dir, 't1', 'precheck-r1.json')).intento);
      }
      const rv = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
      assert.equal(rv.code, 0, rv.all);
    });
  }
});

test('5j · un .writer.lock.recover enlazado (a un archivo o colgante) da PATH_ESCAPE y conserva el enlace', () => {
  if (process.platform === 'win32') return; // creating symlinks needs privileges on Windows
  for (const colgante of [false, true]) {
    const caso = colgante ? 'colgante' : 'a un archivo';
    const muerto = lockMuerto();
    const dir = conLockPrevio(muerto);
    const victima = `${dir}.victima`;
    if (!colgante) writeFileSync(victima, 'intacta\n');
    const mutex = `${LOCK(dir)}.recover`;
    symlinkSync(victima, mutex);
    const r = roles(dir, ['ejecutar', 't1', '--ronda', '1']);
    assert.equal(r.code, 2, `${caso}: ${r.all}`);
    assert.match(r.err, /^RSC_ROLES_PATH_ESCAPE /m, caso);
    assert.doesNotMatch(r.err, /RSC_ROLES_WRITER_BUSY/, caso);
    assert.equal(llamadas(dir).length, 0, caso);
    assert.equal(lstatSync(mutex).isSymbolicLink(), true, `${caso}: the link is kept`);
    assert.equal(existsSync(victima), !colgante, caso);
    if (!colgante) assert.equal(readFileSync(victima, 'utf8'), 'intacta\n', caso);
    assert.equal(readFileSync(LOCK(dir), 'utf8'), muerto, caso);
    // Called directly (without conLock's check), adquirirLock refuses the link as well, leaving no temp file.
    assert.throws(() => G.adquirirLock(LOCK(dir), { tarea: 'directa' }), (e) => e.code === 'RSC_ROLES_PATH_ESCAPE', caso);
    assert.equal(lstatSync(mutex).isSymbolicLink(), true, caso);
    assert.equal(readFileSync(LOCK(dir), 'utf8'), muerto, caso);
    assert.deepEqual(readdirSync(join(dir, '.rsc', 'roles')).filter((n) => n.startsWith('.writer.lock.') && n !== '.writer.lock.recover'), [], caso);
  }
});

test('6m · un fallo tras una escritura parcial de estado.json en el precheck conserva la versión íntegra anterior', () => {
  for (const [transicion, desde] of [['inicial', '1'], ['final', '2']]) {
    const dir = listo();
    assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
    commit(dir, { 'src/app.js': 'module.exports = 3;\n' });
    const T = tarea(dir, 't1');
    const antes = readFileSync(join(T, 'estado.json'), 'utf8');
    const r1 = JSON.parse(antes).rondas.codigo[1];
    // In the final transition the report's removal also fails: only the pending attempt protects it.
    const env = { FAKE_WRITE_PARTIAL: 'estado.json', FAKE_WRITE_PARTIAL_DESDE: desde, ...(transicion === 'final' ? { FAKE_RM_FAIL: 'precheck-r2.json' } : {}) };
    const p = roles(dir, ['precheck', 't1', '--ronda', '2', '--skip-tests'], env, { hook: true });
    assert.equal(p.code, 2, `${transicion}: ${p.all}`);
    assert.match(p.err, /EIO simulado/, transicion);
    const ahora = readFileSync(join(T, 'estado.json'), 'utf8');
    const est = JSON.parse(ahora);
    assert.deepEqual(est.rondas.codigo[1], r1, `${transicion}: earlier rounds intact`);
    assert.deepEqual(readdirSync(T).filter((n) => n.startsWith('.')), [], `${transicion}: no temp file left`);
    if (transicion === 'inicial') {
      assert.equal(ahora, antes, 'the previous estado.json, byte for byte');
      assert.equal(existsSync(join(T, 'precheck-r2.json')), false);
    } else {
      assert.equal(est.rondas.codigo[2].precheck.pendiente, true);
      assert.equal(JSON.parse(leer(dir, 't1', 'precheck-r2.json')).intento, est.rondas.codigo[2].precheck.intento);
    }
    const r = roles(dir, ['revisar', 't1', '--ronda', '2'], { FAKE_REVIEW: informe() });
    assert.equal(r.code, 2, `${transicion}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_PRECHECK_REQUIRED/, transicion);
    assert.equal(llamadas(dir, 'revisor').length, 1, transicion);
    assert.equal(roles(dir, ['precheck', 't1', '--ronda', '2', '--skip-tests']).code, 0, transicion);
    const ok = roles(dir, ['revisar', 't1', '--ronda', '2'], { FAKE_REVIEW: informe() });
    assert.equal(ok.code, 0, `${transicion}: ${ok.all}`);
    assert.deepEqual(estadoDe(dir, 't1').rondas.codigo[1], r1, transicion);
  }
});

test('7f · la rama es el nombre exacto de Git: U+00A0 final distingue ramas y bytes no UTF-8 son RSC_ROLES_GIT', () => {
  const dir = repo();
  const rama = 'rama';
  const otra = 'rama ';
  g(dir, 'checkout', '-q', '-b', rama);
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  assert.equal(estadoDe(dir, 't1').rama, rama);
  commit(dir, { 'src/app.js': 'module.exports = 2;\n' });
  assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
  g(dir, 'branch', otra);
  g(dir, 'checkout', '-q', otra);
  assert.deepEqual(P.estadoRama(dir), { estado: 'rama', nombre: otra });
  const rv = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(rv.code, 2, rv.all);
  assert.match(rv.err, /RSC_ROLES_BRANCH/);
  assert.equal(llamadas(dir).length, 0);
  g(dir, 'checkout', '-q', rama);
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 0);
  g(dir, 'checkout', '-q', otra);
  assert.equal(g(dir, 'rev-parse', 'HEAD'), g(dir, 'rev-parse', rama), 'same HEAD, only the name differs');
  const v = roles(dir, ['verificar-sello', 't1']);
  assert.equal(v.code, 2, v.all);
  assert.match(v.err, /RSC_ROLES_SEAL_INVALID .*rama activa/);
  assert.equal(JSON.parse(roles(dir, ['estado', 't1', '--json']).out).puede_publicar, false);
  escribir(dir, 't1', 'encargo-r2.md', 'x');
  for (const args of [['plan', 't1', '--ronda', '1'], ['ejecutar', 't1', '--ronda', '2']]) {
    const r = roles(dir, args, { FAKE_EXEC: 'none' });
    assert.equal(r.code, 2, `${args[0]}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_BRANCH/, args[0]);
  }
  assert.equal(llamadas(dir).length, 1, 'only the review made on the assigned branch');
  if (process.platform !== 'linux') return; // a ref name with byte 0xff needs a byte-preserving filesystem
  // A branch whose name is not valid UTF-8 (created from sh: an argv string cannot carry the byte).
  const s = spawnSync('/bin/sh', ['-c', 'git checkout -q -b "$(printf "rama\\377")"'], { cwd: dir, encoding: 'utf8' });
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(P.estadoRama(dir), { estado: 'error' });
  const r = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none' });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_GIT/);
  assert.equal(llamadas(dir).length, 1);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 2);
});

test('2g · R1-RAIZ-RIESGO-AUTOMATICO: sin --riesgo, una raíz con espacio o CR final no lee la política del hermano y da alto', () => {
  if (process.platform === 'win32') return; // Windows does not allow a directory name ending in a space or CR.
  const crear = (d, rules) => {
    mkdirSync(d);
    g(d, 'init', '-q', '-b', 'main');
    commit(d, { '.rsc-risk.json': JSON.stringify({ version: 1, rules }), 'src/orders.js': 'module.exports = 1;\n' }, 'base');
    return d;
  };
  for (const [nombre, etiqueta] of [['repo ', 'espacio'], ['repo\r', 'CR']]) {
    const padre = mkdtempSync(join(tmpdir(), 'roles hermanos '));
    const hermano = crear(join(padre, 'repo'), []);
    const propio = crear(join(padre, nombre), [{ class: 'pedidos', tier: 2, path: '^src/orders\\.js$' }]);
    assert.ok(JSON.parse(risk(hermano, ['src/orders.js', '--json']).out).tier < 2, `${etiqueta}: the sibling's policy alone is not tier 2`);
    const n = roles(propio, ['nueva', 't1', '--rutas', 'src/orders.js']);
    assert.equal(n.code, 0, `${etiqueta}: ${n.all}`);
    const e = estadoDe(propio, 't1');
    assert.equal(e.riesgo, 'alto', `${etiqueta}: ${e.riesgoFuente}`);
    escribir(propio, 't1', 'encargo-r1.md', 'x');
    const x = roles(propio, ['ejecutar', 't1', '--ronda', '1']);
    assert.equal(x.code, 2, `${etiqueta}: ${x.all}`);
    assert.match(x.err, /RSC_ROLES_PLAN_REQUIRED/, etiqueta);
    assert.equal(llamadas(propio).length, 0, etiqueta);
    assert.equal(existsSync(join(hermano, '.rsc', 'roles')), false, etiqueta);
  }
  // R2-RIESGO-SUPERPROYECTO: a submodule with a clean name whose superproject `repo ` / `repo\r` (the
  // only policy with tier 2 for src/orders.js) has a sibling `repo` that trim() would pick instead.
  const submodulo = (sup) => {
    const mod = crear(join(sup, 'mod'), []);
    g(sup, 'update-index', '--add', '--cacheinfo', `160000,${g(mod, 'rev-parse', 'HEAD')},mod`);
    g(sup, 'commit', '-q', '-m', 'submódulo');
    return mod;
  };
  for (const [nombre, etiqueta] of [['repo ', 'espacio'], ['repo\r', 'CR']]) {
    const padre = mkdtempSync(join(tmpdir(), 'roles hermanos '));
    const hermano = crear(join(padre, 'repo'), []);
    const propio = crear(join(padre, nombre), [{ class: 'pedidos', tier: 2, path: '^src/orders\\.js$' }]);
    const mod = submodulo(propio);
    const sup = execFileSync('git', ['-C', mod, 'rev-parse', '--show-superproject-working-tree'], { encoding: 'utf8' });
    assert.ok(sup.endsWith(`${nombre}\n`), `${etiqueta}: Git names the exact superproject (${JSON.stringify(sup)})`);
    const n = roles(mod, ['nueva', 't1', '--rutas', 'src/orders.js']);
    assert.equal(n.code, 0, `${etiqueta}: ${n.all}`);
    const e = estadoDe(mod, 't1');
    assert.equal(e.riesgo, 'alto', `${etiqueta} (submódulo): ${e.riesgoFuente}`);
    assert.match(e.riesgoFuente, /superproyecto/, etiqueta);
    escribir(mod, 't1', 'encargo-r1.md', 'x');
    const x = roles(mod, ['ejecutar', 't1', '--ronda', '1']);
    assert.equal(x.code, 2, `${etiqueta} (submódulo): ${x.all}`);
    assert.match(x.err, /RSC_ROLES_PLAN_REQUIRED/, etiqueta);
    assert.equal(llamadas(mod).length, 0, etiqueta);
    assert.equal(existsSync(join(hermano, '.rsc', 'roles')), false, etiqueta);
    // A superproject whose name survives trim() still decides with its own policy.
    const limpio = roles(submodulo(hermano), ['nueva', 't1', '--rutas', 'src/orders.js']);
    assert.equal(limpio.code, 0, limpio.all);
    assert.match(limpio.out, /riesgo normal \(rsc-sw risk: nivel/, etiqueta);
  }
});

test('2h · R2-RIESGO-CWD-NO-UTF8: --rutas desde un subdirectorio no UTF-8 da RSC_ROLES_GIT sin crear la tarea', () => {
  if (process.platform === 'win32' || process.platform === 'darwin') return; // a directory name with byte 0xff needs a byte-preserving filesystem
  // Node shows the subdirectory `d\xff` as `d\ufffd`, the exact name of a sibling with another app.js.
  const dir = repo();
  const hermano = join(dir, 'd\ufffd');
  mkdirSync(hermano);
  writeFileSync(join(hermano, 'app.js'), 'module.exports = 1;\n');
  const env = {
    ...process.env, DIR: dir, NODO: process.execPath, RSC, FAKE_LOG: logOf(dir),
    RSC_ROLES_EXECUTOR_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]), RSC_ROLES_REVIEWER_CMD: JSON.stringify([process.execPath, FAKE_CODEX]),
  };
  delete env.NODE_TEST_CONTEXT;
  const guion = [
    'set -e',
    'd="$(printf "%s/d\\377" "$DIR")"',
    'mkdir "$d" && printf "module.exports = 2;\\n" > "$d/app.js" && cd "$d"',
    'exec "$NODO" "$RSC" roles nueva t1 --rutas app.js',
  ].join('\n');
  const r = spawnSync('/bin/sh', ['-c', guion], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /^RSC_ROLES_GIT .*--show-prefix/m);
  assert.equal(existsSync(Buffer.concat([Buffer.from(join(dir, 'd')), Buffer.from([0xff]), Buffer.from('/app.js')])), true, 'the non-UTF-8 directory was really created');
  assert.equal(existsSync(tarea(dir, 't1')), false, 'no task is created');
  assert.equal(readFileSync(join(hermano, 'app.js'), 'utf8'), 'module.exports = 1;\n');
  // From the representable sibling the same paths resolve from its validated prefix.
  const ok = roles(dir, ['nueva', 't2', '--rutas', 'app.js'], {}, { cwd: hermano });
  assert.equal(ok.code, 0, ok.all);
  assert.match(ok.out, /riesgo (normal|alto) \(rsc-sw risk: nivel \d \(rutas previstas/);
});

// Rewrites a task and its round-1 code seal as 0cef050 wrote them: the branch name trimmed and no
// `ramaExacta` (the seal re-signed and re-bound, as that version would have produced them).
function historica(dir, id, rama) {
  const T = tarea(dir, id);
  const est = estadoDe(dir, id);
  delete est.ramaExacta;
  est.rama = rama;
  const s = JSON.parse(leer(dir, id, 'sello-r1.json'));
  delete s.ramaExacta;
  delete s.firma;
  s.rama = rama;
  s.firma = G.firmar(s);
  const raw = `${JSON.stringify(s, null, 2)}\n`;
  writeFileSync(join(T, 'sello-r1.json'), raw);
  est.rondas.codigo[1].sello_sha256 = G.sha256(raw);
  writeFileSync(join(T, 'estado.json'), `${JSON.stringify(est, null, 2)}\n`);
}

test('7g · R1-RAMA-REGISTROS-HISTORICOS: una tarea y un sello sin ramaExacta creados en rama+U+00A0 no valen en la homónima', () => {
  const dir = repo();
  const nbsp = 'rama ';
  g(dir, 'checkout', '-q', '-b', nbsp);
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  commit(dir, { 'src/app.js': 'module.exports = 2;\n' });
  assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  historica(dir, 't1', 'rama');
  g(dir, 'branch', 'rama');
  g(dir, 'checkout', '-q', 'rama');
  assert.equal(g(dir, 'rev-parse', 'HEAD'), g(dir, 'rev-parse', nbsp), 'same HEAD, only the name differs');
  const v = roles(dir, ['verificar-sello', 't1']);
  assert.equal(v.code, 2, v.all);
  assert.match(v.err, /RSC_ROLES_BRANCH .*ambigua/);
  assert.equal(JSON.parse(roles(dir, ['estado', 't1', '--json']).out).puede_publicar, false);
  escribir(dir, 't1', 'encargo-r2.md', 'x');
  for (const args of [['plan', 't1', '--ronda', '1'], ['ejecutar', 't1', '--ronda', '2'], ['revisar', 't1', '--ronda', '2']]) {
    const r = roles(dir, args, { FAKE_EXEC: 'none', FAKE_REVIEW: informe() });
    assert.equal(r.code, 2, `${args[0]}: ${r.all}`);
    assert.match(r.err, /RSC_ROLES_BRANCH/, args[0]);
  }
  assert.equal(llamadas(dir).length, 1, 'only the review made before the homonym existed');
  // The same historical record without a homonym keeps working (like this repository's own tasks).
  g(dir, 'branch', '-D', nbsp);
  assert.equal(roles(dir, ['verificar-sello', 't1']).code, 0);
  assert.equal(JSON.parse(roles(dir, ['estado', 't1', '--json']).out).puede_publicar, true);
  const p = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none' });
  assert.equal(p.code, 0, p.all);
  assert.equal(llamadas(dir).length, 2);
  if (process.platform === 'linux') {
    // A local branch that is not valid UTF-8 could hide a homonym: RSC_ROLES_GIT, never accepted.
    const s = spawnSync('/bin/sh', ['-c', 'git branch "$(printf "x\\377")"'], { cwd: dir, encoding: 'utf8' });
    assert.equal(s.status, 0, s.stderr);
    const vs = roles(dir, ['verificar-sello', 't1']);
    assert.equal(vs.code, 2, vs.all);
    assert.match(vs.err, /RSC_ROLES_GIT/);
    const pl = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none' });
    assert.equal(pl.code, 2, pl.all);
    assert.match(pl.err, /RSC_ROLES_GIT/);
    assert.equal(llamadas(dir).length, 2);
    assert.equal(spawnSync('/bin/sh', ['-c', 'git branch -D "$(printf "x\\377")"'], { cwd: dir }).status, 0);
  }
  // A historical name that trim() would still change cannot come from the trimming reader.
  g(dir, 'checkout', '-q', '-b', nbsp);
  const est = estadoDe(dir, 't1');
  est.rama = nbsp;
  writeFileSync(join(tarea(dir, 't1'), 'estado.json'), JSON.stringify(est));
  const r = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none' });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_BRANCH .*recortables/);
  assert.equal(llamadas(dir).length, 2);
  // New tasks and seals carry the mark of the exact reader.
  assert.equal(roles(dir, ['nueva', 't2', '--riesgo', 'normal']).code, 0);
  assert.equal(estadoDe(dir, 't2').ramaExacta, true);
  assert.equal(JSON.parse(leer(listo(), 't1', 'estado.json')).ramaExacta, true);
  // Git's effective short names, never a synthetic `heads/` form: with no tag `x`, the branch `x\u00a0`
  // is short-named `x\u00a0`, so a historical record on the branch `heads/x` has no homonym.
  const hx = repo();
  g(hx, 'checkout', '-q', '-b', 'heads/x');
  assert.equal(roles(hx, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  commit(hx, { 'src/app.js': 'module.exports = 2;\n' });
  assert.equal(roles(hx, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
  assert.equal(roles(hx, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 0);
  historica(hx, 't1', 'heads/x');
  g(hx, 'branch', 'x\u00a0');
  assert.equal(g(hx, 'tag', '-l', 'x'), '', 'no tag x');
  const vx = roles(hx, ['verificar-sello', 't1']);
  assert.equal(vx.code, 0, vx.all);
  assert.equal(JSON.parse(roles(hx, ['estado', 't1', '--json']).out).puede_publicar, true);
  const px = roles(hx, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none' });
  assert.equal(px.code, 0, px.all);
  assert.equal(llamadas(hx, 'ejecutor').length, 1, 'plan reaches the Executor');
});

test('6n · R1-TEMPORAL-PROPIEDAD: un temporal ajeno con el mismo nombre nunca se borra; un fallo propio solo retira el suyo', () => {
  const ajeno = `.tmp-${'ab'.repeat(6)}-estado.json`;
  const casos = [
    ['reintento', { FAKE_TMP_FIJO: '1' }, 0, null],
    ['colisiones', { FAKE_TMP_FIJO: '99' }, 2, /EEXIST/],
    ['parcial', { FAKE_TMP_FIJO: '1', FAKE_WRITE_PARTIAL: 'estado.json' }, 2, /EIO simulado/],
  ];
  for (const [caso, env, codigo, error] of casos) {
    const dir = listo();
    const T = tarea(dir, 't1');
    writeFileSync(join(T, ajeno), 'CENTINELA ajeno\n');
    const antes = readFileSync(join(T, 'estado.json'), 'utf8');
    const p = roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests'], env, { hook: true });
    assert.equal(p.code, codigo, `${caso}: ${p.all}`);
    if (error) assert.match(p.err, error, caso);
    assert.equal(readFileSync(join(T, ajeno), 'utf8'), 'CENTINELA ajeno\n', `${caso}: the colliding file keeps its bytes`);
    assert.deepEqual(readdirSync(T).filter((n) => n.startsWith('.')), [ajeno], `${caso}: no temp file of its own left`);
    if (codigo === 0) {
      assert.equal(estadoDe(dir, 't1').rondas.codigo[1].precheck.intento, JSON.parse(leer(dir, 't1', 'precheck-r1.json')).intento, caso);
    } else {
      assert.equal(readFileSync(join(T, 'estado.json'), 'utf8'), antes, `${caso}: the previous estado.json, byte for byte`);
    }
  }
});

test('6o · R1-PRECHECK-FALLO-INICIAL: si fallan el estado.json inicial y el borrado del verde anterior, revisar sigue bloqueado', () => {
  const dir = listo();
  const T = tarea(dir, 't1');
  const f = join(T, 'precheck-r1.json');
  const marca = join(T, 'precheck-r1.pendiente');
  const verde = readFileSync(f, 'utf8');
  const antes = readFileSync(join(T, 'estado.json'), 'utf8');
  const p = roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests'], { FAKE_WRITE_FAIL: 'estado.json', FAKE_RM_FAIL: 'precheck-r1.json' }, { hook: true });
  assert.equal(p.code, 2, p.all);
  assert.match(p.err, /EACCES simulado/);
  assert.equal(readFileSync(join(T, 'estado.json'), 'utf8'), antes, 'estado.json readable, with its earlier history');
  assert.equal(readFileSync(f, 'utf8'), verde, 'the earlier green report could not be removed');
  const r = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /RSC_ROLES_PRECHECK_REQUIRED/);
  assert.equal(llamadas(dir, 'revisor').length, 0);
  assert.equal(existsSync(marca), true);
  // A linked mark is refused, never followed nor removed.
  const victima = join(mkdtempSync(join(tmpdir(), 'roles victima ')), 'victima');
  writeFileSync(victima, 'intacta\n');
  rmSync(marca);
  // Windows without the right to create links (EPERM/EACCES) skips only this sub-block; elsewhere a
  // failure to link is an error.
  let enlazada = true;
  try { symlinkSync(victima, marca); } catch (e) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(e.code)) throw e;
    enlazada = false;
  }
  if (enlazada) {
    for (const args of [['revisar', 't1', '--ronda', '1'], ['precheck', 't1', '--ronda', '1', '--skip-tests']]) {
      const x = roles(dir, args, { FAKE_REVIEW: informe() });
      assert.equal(x.code, 2, `${args[0]}: ${x.all}`);
      assert.match(x.err, /RSC_ROLES_PATH_ESCAPE/, args[0]);
      assert.equal(lstatSync(marca).isSymbolicLink(), true, args[0]);
    }
    assert.equal(readFileSync(victima, 'utf8'), 'intacta\n');
    assert.equal(llamadas(dir, 'revisor').length, 0);
    rmSync(marca);
  }
  writeFileSync(marca, 'x\n');
  assert.equal(roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() }).code, 2);
  assert.equal(roles(dir, ['precheck', 't1', '--ronda', '1', '--skip-tests']).code, 0);
  assert.equal(existsSync(marca), false, 'a finished precheck removes the mark');
  const ok = roles(dir, ['revisar', 't1', '--ronda', '1'], { FAKE_REVIEW: informe() });
  assert.equal(ok.code, 0, ok.all);
  assert.equal(llamadas(dir, 'revisor').length, 1);
});

test('5k · R1-LOCK-RONDA-INFORMADA: sin --ronda el lock no anuncia la ronda provisional; con --ronda, la indicada', () => {
  const dir = repo();
  assert.equal(roles(dir, ['nueva', 't1', '--riesgo', 'normal']).code, 0);
  const copia = join(mkdtempSync(join(tmpdir(), 'roles lock ')), 'lock.json');
  const sin = roles(dir, ['plan', 't1'], { FAKE_EXEC: 'none', FAKE_LOCK_COPIA: copia }, { hook: true });
  assert.equal(sin.code, 0, sin.all);
  const l1 = JSON.parse(readFileSync(copia, 'utf8'));
  assert.equal(l1.fase, 'plan');
  assert.equal(l1.tarea, 't1');
  assert.equal(Object.hasOwn(l1, 'ronda'), false, JSON.stringify(l1));
  const con = roles(dir, ['plan', 't1', '--ronda', '1'], { FAKE_EXEC: 'none', FAKE_LOCK_COPIA: copia }, { hook: true });
  assert.equal(con.code, 0, con.all);
  assert.equal(JSON.parse(readFileSync(copia, 'utf8')).ronda, 1);
});
