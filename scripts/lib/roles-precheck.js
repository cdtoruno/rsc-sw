// roles-precheck.js — the deterministic gate before the reviewer: no model, no tokens.
// Blocks on a dirty tree, wrong branch, `git diff --check`, an empty diff, broken syntax, literal
// secrets (in the diff AND commit by commit: deleting one later does not remove it from history),
// failing or empty tests and skips added by the diff. Secret VALUES are never stored or printed:
// only type, file:line and commit. Spec: roles/README.md.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { firmar, sha256 } from './roles-gates.js';

const EXCLUDE_ROLES = ':(exclude).rsc/roles';
const BUF = 256 * 1024 * 1024;

export function git(root, args, { input } = {}) {
  const r = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8', maxBuffer: BUF, windowsHide: true, input,
  });
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '', code: r.status };
}

export const headDe = (root) => {
  const r = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  return r.ok ? r.out.trim() : null;
};

export const ramaDe = (root) => {
  const r = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.ok ? r.out.trim() : null;
};

// Tracked and untracked changes outside .rsc/roles (one name per entry).
export function cambiosArbol(root) {
  const r = git(root, ['status', '--porcelain=v1', '-z', '-uall', '--', '.', EXCLUDE_ROLES]);
  if (!r.ok) return null;
  const out = [];
  const parts = r.out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    out.push(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') i++; // the rename's source path follows
  }
  return out;
}

// What the reviewer or a read-only planner must not change: HEAD, the status list and the full
// tracked diff (content, not just names). Untracked files that already existed are seen only by name.
export function fotoArbol(root) {
  const status = git(root, ['status', '--porcelain=v1', '-z', '-uall', '--', '.', EXCLUDE_ROLES]);
  const diff = git(root, ['diff', '--binary', 'HEAD', '--', '.', EXCLUDE_ROLES]);
  return { head: headDe(root), status: sha256(status.out), diff: sha256(diff.out), ok: status.ok && diff.ok };
}

export const mismaFoto = (a, b) => a.ok && b.ok && a.head === b.head && a.status === b.status && a.diff === b.diff;

// Added lines of a unified diff, with their path and line number in the new file.
export function lineasAnadidas(diff) {
  const out = [];
  let cur = null;
  let n = 0;
  let header = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { header = true; cur = null; continue; }
    if (header) {
      if (line.startsWith('+++ ')) {
        const q = /^\+\+\+ "b\/((?:[^"\\]|\\.)*)"$/.exec(line);
        const m = q ? [null, q[1].replace(/\\([tn"\\])/g, (_, c) => ({ t: '\t', n: '\n', '"': '"', '\\': '\\' })[c])]
          : /^\+\+\+ b\/(.+?)\t?$/.exec(line);
        cur = m ? m[1] : null;
      }
      if (!line.startsWith('@@')) continue;
      header = false;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) { n = Number(h[1]); continue; }
    if (!cur) continue;
    if (line.startsWith('+')) { out.push({ archivo: cur, linea: n, texto: line.slice(1) }); n++; }
    else if (line.startsWith(' ')) n++;
  }
  return out;
}

// SEG-01 of the prototype precheck, split by type so the type can be reported without the value.
const SECRETOS = [
  ['asignacion_literal', /(?:api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|password|passwd)\s*[:=]\s*["'][^"']{8,}["']/i],
  ['clave_privada', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['token_sk', /\bsk-[A-Za-z0-9]{20,}\b/],
  ['token_github', /\bghp_[A-Za-z0-9]{30,}\b/],
  ['clave_google', /\bAIza[0-9A-Za-z_-]{35}\b/],
];

export function buscarSecretos(lineas, commit = null) {
  const out = [];
  for (const l of lineas) {
    for (const [tipo, rx] of SECRETOS) {
      if (rx.test(l.texto)) out.push({ regla: 'SECRETO', tipo, ubicacion: `${l.archivo}:${l.linea}`, commit });
    }
  }
  return out;
}

const ES_PRUEBA = /(^|\/)(tests?|__tests__|spec|specs)\/|[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;
const SKIPS = [/\.skip\s*\(/, /\{\s*skip\s*:/, /\bx(?:it|describe)\s*\(/, /@pytest\.mark\.skip/];

export function skipsAnadidos(lineas) {
  return lineas.filter((l) => ES_PRUEBA.test(l.archivo) && SKIPS.some((rx) => rx.test(l.texto)))
    .map((l) => ({ regla: 'SKIP_ANADIDO', ubicacion: `${l.archivo}:${l.linea}` }));
}

// Counts from the runner's summary; the raw output is never stored. null = not recognised.
export function contarPruebas(salida) {
  const node = {};
  for (const m of salida.matchAll(/^\s*(?:#|ℹ)\s*(tests|pass|fail|skipped|todo|cancelled)\s+(\d+)\s*$/gm)) node[m[1]] = Number(m[2]);
  if ('tests' in node) {
    const omitidas = (node.skipped || 0) + (node.todo || 0);
    return { formato: 'node', total: node.tests, pasadas: node.pass ?? null, fallidas: (node.fail || 0) + (node.cancelled || 0), omitidas };
  }
  const py = /^=+ (.*?) in [\d.]+s(?: \([^)]*\))? =+\s*$/m.exec(salida);
  if (py && /\b(passed|failed|skipped|errors?|no tests ran)\b/.test(py[1])) {
    const num = (k) => Number((new RegExp(`(\\d+) ${k}\\b`).exec(py[1]) || [])[1] || 0);
    const pasadas = num('passed') + num('xfailed') + num('xpassed');
    const fallidas = num('failed') + num('errors?');
    const omitidas = num('skipped') + num('deselected');
    return { formato: 'pytest', total: pasadas + fallidas + omitidas, pasadas, fallidas, omitidas };
  }
  const jest = /^Tests:\s+(.*?)(\d+) total\s*$/m.exec(salida);
  if (jest) {
    const num = (k) => Number((new RegExp(`(\\d+) ${k}\\b`).exec(jest[1]) || [])[1] || 0);
    return { formato: 'jest', total: Number(jest[2]), pasadas: num('passed'), fallidas: num('failed'), omitidas: num('skipped') + num('todo') };
  }
  const vitest = /^\s*Tests\s+(.+?)\((\d+)\)\s*$/m.exec(salida);
  if (vitest) {
    const num = (k) => Number((new RegExp(`(\\d+) ${k}\\b`).exec(vitest[1]) || [])[1] || 0);
    return { formato: 'vitest', total: Number(vitest[2]), pasadas: num('passed'), fallidas: num('failed'), omitidas: num('skipped') + num('todo') };
  }
  return null;
}

function npmTestDeclarado(root) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const t = pkg?.scripts?.test;
    if (typeof t !== 'string' || !t.trim() || /no test specified/.test(t)) return false;
    return true;
  } catch { return false; }
}

function correrPruebas(root, { testCmd, skipTests }, avisos, bloqueantes) {
  if (skipTests) {
    avisos.push({ regla: 'PRUEBAS_NO_EJECUTADAS', mensaje: 'se pidió --skip-tests' });
    return { ejecutadas: false, motivo: '--skip-tests' };
  }
  let r;
  let comando;
  if (typeof testCmd === 'string' && testCmd.trim()) {
    comando = testCmd;
    // An explicit command from the Orchestrator, run as written (shell), never built from repo data.
    r = spawnSync(testCmd, { cwd: root, shell: true, encoding: 'utf8', maxBuffer: BUF, windowsHide: true });
  } else if (npmTestDeclarado(root)) {
    comando = 'npm test';
    r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['test'], {
      cwd: root, shell: process.platform === 'win32', encoding: 'utf8', maxBuffer: BUF, windowsHide: true,
    });
  } else {
    avisos.push({ regla: 'PRUEBAS_NO_DETECTADAS', mensaje: 'sin --test-cmd y sin scripts.test en package.json' });
    return { ejecutadas: false, motivo: 'sin comando de pruebas' };
  }
  const conteo = contarPruebas(`${r.stdout || ''}\n${r.stderr || ''}`);
  const codigo = r.status;
  const res = { ejecutadas: true, comando, codigo, ...(conteo || { formato: null, total: null, pasadas: null, fallidas: null, omitidas: null }) };
  if (r.error || codigo !== 0) {
    bloqueantes.push({ regla: 'PRUEBAS_FALLIDAS', mensaje: r.error ? `no se pudo ejecutar: ${r.error.code || r.error.message}` : `salida ${codigo}${conteo ? `, ${conteo.fallidas} fallidas` : ''}` });
  } else if (conteo && conteo.total - conteo.omitidas <= 0) {
    bloqueantes.push({ regla: 'PRUEBAS_VACIAS', mensaje: '0 pruebas ejecutadas' });
  } else if (!conteo) {
    avisos.push({ regla: 'CONTEO_NO_DETECTADO', mensaje: 'salida 0, pero no se reconoció el resumen de pruebas' });
  }
  if (conteo && conteo.omitidas > 0) avisos.push({ regla: 'PRUEBAS_OMITIDAS', mensaje: `${conteo.omitidas} pruebas omitidas o pendientes` });
  return res;
}

function sintaxis(root, archivos, avisos) {
  const out = [];
  let sinPython = false;
  for (const f of archivos) {
    const abs = join(root, f);
    let st;
    try { st = lstatSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    const ext = extname(f).toLowerCase();
    if (ext === '.json') {
      try { JSON.parse(readFileSync(abs, 'utf8')); } catch (e) {
        // Never the parser's message: it quotes the offending text, which may be a secret.
        const pos = /position (\d+)/.exec(e.message);
        out.push({ regla: 'SINTAXIS', ubicacion: f, mensaje: `JSON inválido${pos ? ` (posición ${pos[1]})` : ''}` });
      }
    } else if (['.js', '.mjs', '.cjs'].includes(ext)) {
      const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', windowsHide: true });
      if (r.status !== 0) {
        const linea = (new RegExp(`:(\\d+)\\s*$`, 'm').exec((r.stderr || '').split('\n')[0] || '') || [])[1];
        out.push({ regla: 'SINTAXIS', ubicacion: linea ? `${f}:${linea}` : f, mensaje: 'JavaScript inválido (node --check)' });
      }
    } else if (ext === '.py' && !sinPython) {
      const r = spawnSync('python3', ['-I', '-B', '-c', 'import ast,sys; ast.parse(open(sys.argv[1],"rb").read(), sys.argv[1])', abs], { encoding: 'utf8', windowsHide: true });
      if (r.error) { sinPython = true; avisos.push({ regla: 'SINTAXIS_PY_NO_COMPROBADA', mensaje: 'python3 no disponible' }); continue; }
      if (r.status !== 0) {
        const linea = (/line (\d+)/.exec(r.stderr || '') || [])[1];
        out.push({ regla: 'SINTAXIS', ubicacion: linea ? `${f}:${linea}` : f, mensaje: 'Python inválido (ast.parse)' });
      }
    }
  }
  return out;
}

function unicos(lista) {
  const seen = new Set();
  return lista.filter((b) => { const k = JSON.stringify(b); if (seen.has(k)) return false; seen.add(k); return true; });
}

// → { informe } or { error, mensaje } (operational: exit 2).
export function precheck(root, estado, { ronda, testCmd, skipTests } = {}) {
  const head = headDe(root);
  if (!head) return { error: 'RSC_ROLES_GIT', mensaje: 'el repositorio no tiene HEAD' };
  if (!estado.base) return { error: 'RSC_ROLES_GIT', mensaje: 'la tarea no tiene base' };
  const mbR = git(root, ['merge-base', estado.base, 'HEAD']);
  if (!mbR.ok) return { error: 'RSC_ROLES_GIT', mensaje: `sin ancestro común entre la base ${estado.base.slice(0, 12)} y HEAD` };
  const mb = mbR.out.trim();
  const bloqueantes = [];
  const avisos = [];

  const sucios = cambiosArbol(root);
  if (sucios === null) return { error: 'RSC_ROLES_GIT', mensaje: 'git status falló' };
  if (sucios.length) bloqueantes.push({ regla: 'ARBOL_SUCIO', mensaje: `${sucios.length} cambio(s) sin commit`, archivos: sucios.slice(0, 20) });

  const rama = ramaDe(root);
  if (estado.rama && rama !== estado.rama) bloqueantes.push({ regla: 'RAMA', mensaje: `rama actual ${rama || '(detached)'}, asignada ${estado.rama}` });

  const nombres = git(root, ['diff', '--name-only', '-z', '--no-renames', mb, 'HEAD']);
  if (!nombres.ok) return { error: 'RSC_ROLES_GIT', mensaje: 'git diff falló' };
  const archivos = nombres.out.split('\0').filter(Boolean);
  if (!archivos.length) bloqueantes.push({ regla: 'DIFF_VACIO', mensaje: 'no hay cambios entre la base y HEAD' });

  const check = git(root, ['diff', '--check', '--no-color', mb, 'HEAD']);
  if (!check.ok) {
    const lineas = check.out.split('\n').filter((l) => /^[^+\-\s].*?:\d+: /.test(l)).slice(0, 50);
    bloqueantes.push({ regla: 'DIFF_CHECK', mensaje: `${lineas.length} problema(s) de espacios o marcadores`, ubicaciones: lineas });
  }

  const existentes = git(root, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', mb, 'HEAD']).out.split('\0').filter(Boolean);
  bloqueantes.push(...sintaxis(root, existentes, avisos));

  const diff = git(root, ['diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', mb, 'HEAD']);
  const anadidas = lineasAnadidas(diff.out);
  const secretos = buscarSecretos(anadidas);
  const commits = git(root, ['rev-list', '--reverse', `${mb}..HEAD`]).out.split('\n').filter(Boolean);
  for (const c of commits) {
    const show = git(root, ['show', '-m', '-U0', '--no-color', '--no-renames', '--no-ext-diff', '--format=', c]);
    secretos.push(...buscarSecretos(lineasAnadidas(show.out), c.slice(0, 10)));
  }
  bloqueantes.push(...unicos(secretos));
  bloqueantes.push(...skipsAnadidos(anadidas));

  const pruebas = correrPruebas(root, { testCmd, skipTests }, avisos, bloqueantes);

  const informe = {
    version: 1,
    id: estado.id,
    ronda,
    head,
    base: estado.base,
    merge_base: mb,
    rama,
    rama_asignada: estado.rama || null,
    archivos_cambiados: archivos,
    commits: commits.length,
    bloqueantes,
    avisos,
    pruebas,
    listo_para_revisor: bloqueantes.length === 0,
    generado: new Date().toISOString(),
  };
  informe.sha256 = firmar(informe, 'sha256');
  return { informe };
}

export const existe = (p) => existsSync(p);
