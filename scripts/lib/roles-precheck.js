// roles-precheck.js — the deterministic gate before the reviewer: no model, no tokens.
// Blocks on a dirty tree, wrong branch, `git diff --check`, an empty diff, broken syntax, literal
// secrets (in the diff AND commit by commit: deleting one later does not remove it from history),
// failing or empty tests and skips added by the diff. Secret VALUES are never stored or printed:
// only type, file:line and commit. Spec: roles/README.md.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { firmar, ramaAsignada, sha256 } from './roles-gates.js';

const EXCLUDE_ROLES = ':(exclude).rsc/roles';
const BUF = 256 * 1024 * 1024;

// `bytes`: stdout as a Buffer, never decoded. `root === null`: no `-C`, Git runs in the process's
// real working directory (its bytes, not the string Node made of them).
export function git(root, args, { input, bytes = false } = {}) {
  const r = spawnSync('git', [...(root === null ? [] : ['-C', root]), '-c', 'core.quotePath=false', ...args], {
    ...(bytes ? {} : { encoding: 'utf8' }), maxBuffer: BUF, windowsHide: true, input,
  });
  return {
    ok: !r.error && r.status === 0, out: r.stdout || (bytes ? Buffer.alloc(0) : ''), err: String(r.stderr || ''), code: r.status,
    signal: r.signal ?? null, error: r.error ? (r.error.code || 'ERROR') : null,
  };
}

// A one-line answer of Git, read as bytes: only its terminator is removed (LF; CRLF or LF on Windows),
// never trim(), since a trailing space, CR or U+00A0 belongs to the name. Bytes that are not valid UTF-8
// give null: a lossy decoding (U+FFFD) could name another directory or branch.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function lineaGit(buf, plataforma = process.platform) {
  let fin = buf.length;
  if (fin && buf[fin - 1] === 0x0a) {
    fin--;
    if (plataforma === 'win32' && fin && buf[fin - 1] === 0x0d) fin--;
  }
  try { return UTF8.decode(buf.subarray(0, fin)); } catch { return null; }
}

export const headDe = (root) => {
  const r = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  return r.ok ? r.out.trim() : null;
};

// → { estado: 'rama', nombre } | { estado: 'detached', nombre: null } | { estado: 'error' }.
// `symbolic-ref --quiet` exits 1, silently, only on a detached HEAD; anything else is an error, never
// a detached HEAD. The name is Git's exact one (lineaGit): empty or not valid UTF-8 is an error.
export function estadoRama(root) {
  const s = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { bytes: true });
  if (s.ok) { const nombre = lineaGit(s.out); return nombre ? { estado: 'rama', nombre } : { estado: 'error' }; }
  if (s.error || s.signal || s.code !== 1) return { estado: 'error' };
  const h = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return h.ok ? { estado: 'detached', nombre: null } : { estado: 'error' };
}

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

// What the reviewer or a read-only planner must not change: HEAD, the branch, the status list and the
// full tracked diff (content, not just names). Untracked files that already existed are seen only by
// name. `ok` is false when any of those reads failed: such a photo proves nothing.
export function fotoArbol(root) {
  const er = estadoRama(root);
  const head = headDe(root);
  const status = git(root, ['status', '--porcelain=v1', '-z', '-uall', '--', '.', EXCLUDE_ROLES]);
  const diff = git(root, ['diff', '--binary', 'HEAD', '--', '.', EXCLUDE_ROLES]);
  return {
    head, rama: er.estado === 'rama' ? er.nombre : null, status: sha256(status.out), diff: sha256(diff.out),
    ok: status.ok && diff.ok && Boolean(head) && er.estado !== 'error',
  };
}

export const mismaFoto = (a, b) => a.ok && b.ok && a.head === b.head && a.rama === b.rama && a.status === b.status && a.diff === b.diff;

// Git's C-style quoting of a path (quote_c_style): with core.quotePath=false only these escapes and
// octal control bytes appear.
const ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' };
const desescapar = (s) => s.replace(/\\([0-3][0-7]{2}|[abfnrtv"\\])/g, (_, c) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : ESCAPES[c]));

// Added lines of a unified diff, with their path and line number in the new file. The patch must use
// the a/ b/ prefixes the callers force; any other `+++` header throws RSC_ROLES_PATCH_FORMAT instead
// of silently skipping the file. Git may end the header with a delimiting tab, quoted or not. Lines
// are split on LF only: U+2028/U+2029 (which `.` excludes) are path characters with core.quotePath=false.
export function lineasAnadidas(diff) {
  const out = [];
  let cur = null;
  let n = 0;
  let header = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { header = true; cur = null; continue; }
    if (header) {
      if (line.startsWith('+++ ')) {
        const q = /^\+\+\+ "b\/((?:[^"\\]|\\[^\n])*)"\t?$/.exec(line);
        const m = q ? [null, desescapar(q[1])] : /^\+\+\+ b\/([^\n]+?)\t?$/.exec(line);
        if (!m && line !== '+++ /dev/null') throw Object.assign(new Error('cabecera +++ no reconocida en el parche'), { code: 'RSC_ROLES_PATCH_FORMAT' });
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
  let comandoSha = null;
  if (typeof testCmd === 'string' && testCmd.trim()) {
    // Stored and shown only as `custom` plus a hash prefix: the command line may carry anything.
    comando = 'custom';
    comandoSha = sha256(testCmd).slice(0, 12);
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
  const res = { ejecutadas: true, comando, ...(comandoSha ? { comando_sha256: comandoSha } : {}), codigo, ...(conteo || { formato: null, total: null, pasadas: null, fallidas: null, omitidas: null }) };
  if (r.error || codigo !== 0) {
    bloqueantes.push({ regla: 'PRUEBAS_FALLIDAS', mensaje: r.error ? `no se pudo ejecutar: ${r.error.code || 'ERROR'}` : `salida ${codigo}${conteo ? `, ${conteo.fallidas} fallidas` : ''}` });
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

// Messages of `git diff --check` (ws.c whitespace_error_string, diff.c checkdiff_consume and
// builtin_checkdiff). A diagnostic is recognised by its END, never by its first character: a file may
// be called `-x.js`, `+x.js` or ` x.js`. After each whitespace diagnostic git prints the added line
// (`+…`), which is skipped; the conflict marker and `new blank line at EOF` have none. The name is
// anything but LF: U+2028/U+2029 may appear literally in it.
const WS = '(?:trailing whitespace|new blank line at EOF|space before tab in indent|indent with spaces|tab in indent)';
const DIAG = new RegExp(`^[^\\n]+:\\d+: (?:leftover conflict marker|${WS}(?:, ${WS})*\\.)$`);
const SIN_CONTENIDO = /: (?:leftover conflict marker|new blank line at EOF\.)$/;
export function diagnosticosCheck(out) {
  const res = [];
  let saltar = false;
  for (const l of String(out).split('\n')) {
    if (saltar) { saltar = false; continue; }
    if (!DIAG.test(l)) continue;
    res.push(l);
    saltar = !SIN_CONTENIDO.test(l);
  }
  return res;
}

// The patch format is fixed whatever the user's config says (diff.noprefix, mnemonicPrefix, textconv).
const PARCHE = ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false'];
const PREFIJOS = ['--src-prefix=a/', '--dst-prefix=b/', '--no-textconv'];
const fallaGit = (op) => ({ error: 'RSC_ROLES_GIT', mensaje: `git ${op} falló` });

function unicos(lista) {
  const seen = new Set();
  return lista.filter((b) => { const k = JSON.stringify(b); if (seen.has(k)) return false; seen.add(k); return true; });
}

// → { informe } or { error, mensaje } (operational: exit 2).
export function precheck(root, estado, { ronda, testCmd, skipTests, intento = null } = {}) {
  // An unconfirmed assignment (an older task's `rama: null`) is an operational error, before any scan
  // or test run; a mismatch between two known branches stays an ordinary RAMA blocker below.
  const asignada = ramaAsignada(estado);
  if (!asignada.ok) return { error: 'RSC_ROLES_BRANCH', mensaje: 'rama asignada sin confirmar (rama null sin HEAD separado confirmado); crea la tarea de nuevo' };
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

  const er = estadoRama(root);
  if (er.estado === 'error') return { error: 'RSC_ROLES_GIT', mensaje: 'no se pudo leer la rama activa' };
  const rama = er.estado === 'rama' ? er.nombre : null;
  if (rama !== asignada.nombre) bloqueantes.push({ regla: 'RAMA', mensaje: `rama actual ${rama || '(detached)'}, asignada ${asignada.nombre ?? '(detached)'}` });

  const nombres = git(root, ['diff', '--name-only', '-z', '--no-renames', mb, 'HEAD']);
  if (!nombres.ok) return fallaGit('diff --name-only');
  const archivos = nombres.out.split('\0').filter(Boolean);
  if (!archivos.length) bloqueantes.push({ regla: 'DIFF_VACIO', mensaje: 'no hay cambios entre la base y HEAD' });

  const check = git(root, ['diff', '--check', '--no-color', mb, 'HEAD']);
  if (!check.ok) {
    // Git exits 2 when it found problems; anything else (or 2 with nothing recognised) is a failure.
    const diags = diagnosticosCheck(check.out);
    if (check.error || check.signal || check.code !== 2 || !diags.length) return fallaGit('diff --check');
    bloqueantes.push({ regla: 'DIFF_CHECK', mensaje: `${diags.length} problema(s) de espacios o marcadores`, ubicaciones: diags.slice(0, 50) });
  }

  const filtro = git(root, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', mb, 'HEAD']);
  if (!filtro.ok) return fallaGit('diff --diff-filter=d');
  const existentes = filtro.out.split('\0').filter(Boolean);
  bloqueantes.push(...sintaxis(root, existentes, avisos));

  const diff = git(root, [...PARCHE, 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', ...PREFIJOS, mb, 'HEAD']);
  if (!diff.ok) return fallaGit('diff -U0');
  const lista = git(root, ['rev-list', '--reverse', `${mb}..HEAD`]);
  if (!lista.ok) return fallaGit('rev-list');
  const commits = lista.out.split('\n').filter(Boolean);
  let anadidas;
  let secretos;
  try {
    anadidas = lineasAnadidas(diff.out);
    secretos = buscarSecretos(anadidas);
    // --root: with log.showRoot=false a root commit (an imported history) would show an empty patch.
    for (const c of commits) {
      const show = git(root, [...PARCHE, 'show', '--root', '-m', '-U0', '--no-color', '--no-renames', '--no-ext-diff', ...PREFIJOS, '--format=', c]);
      if (!show.ok) return fallaGit('show');
      secretos.push(...buscarSecretos(lineasAnadidas(show.out), c.slice(0, 10)));
    }
  } catch (e) {
    if (e.code === 'RSC_ROLES_PATCH_FORMAT') return { error: 'RSC_ROLES_GIT', mensaje: 'git devolvió un parche con un formato no reconocido' };
    throw e;
  }
  bloqueantes.push(...unicos(secretos));
  bloqueantes.push(...skipsAnadidos(anadidas));

  const pruebas = correrPruebas(root, { testCmd, skipTests }, avisos, bloqueantes);

  const informe = {
    version: 1,
    id: estado.id,
    ronda,
    intento,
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
