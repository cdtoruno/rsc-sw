// roles-gates.js — the pure rules behind `rsc-sw roles`: ids, rounds, the convergence brake, the
// effective verdict (finding-verifier), canonical hashing and the single-writer lock.
// Nothing here spawns a process; roles.js does the I/O. Spec: roles/README.md.

import { createHash, randomBytes } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

export const MAX_ROUNDS = 3;
export const VEREDICTOS = ['APTO', 'NO_APTO', 'INCONCLUSO'];
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

// A task id becomes a directory name: no separators, no leading dot, so no traversal.
export function validarId(id) {
  return typeof id === 'string' && id.length <= 80 && ID_RE.test(id);
}

// → { ok: true, n } | { ok: false, code } with code RSC_ROLES_MAX_ROUNDS (above the cap) or RSC_ROLES_USAGE.
export function validarRonda(value) {
  const s = String(value ?? '');
  if (!/^\d+$/.test(s)) return { ok: false, code: 'RSC_ROLES_USAGE' };
  const n = Number(s);
  if (n < 1) return { ok: false, code: 'RSC_ROLES_USAGE' };
  if (n > MAX_ROUNDS) return { ok: false, code: 'RSC_ROLES_MAX_ROUNDS' };
  return { ok: true, n };
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

// Sorted keys at every depth, so the same object always hashes the same.
export function jsonCanonico(value) {
  if (Array.isArray(value)) return `[${value.map(jsonCanonico).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${jsonCanonico(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Integrity, not authenticity: whoever can write .rsc/roles/ can recompute it (roles/README.md).
export function firmar(obj, campo = 'firma') {
  const { [campo]: _omit, ...rest } = obj;
  return sha256(jsonCanonico(rest));
}

export function verificarFirma(obj, campo = 'firma') {
  return !!obj && typeof obj === 'object' && typeof obj[campo] === 'string' && obj[campo] === firmar(obj, campo);
}

export const esGrave = (h) => h && (h.prioridad === 'P1' || h.prioridad === 'P2');

// `src/a.js:12` → `src/a.js` (also `:12:3`); anything else is kept as given.
export function archivoDe(ubicacion) {
  return String(ubicacion || '').trim().replace(/:\d+(?::\d+)?(?:-\d+)?$/, '');
}

// The script's verdict, not the model's (finding-verifier): a verified P1/P2 blocks whatever the
// report says, an unverified one cannot pass, and an incoherent report cannot pass either.
// `abiertosPrevios`: P1/P2 ids left open by the previous round of the same mode.
export function veredictoEfectivo(revision, abiertosPrevios = []) {
  const hallazgos = revision.hallazgos || [];
  const cierres = revision.cierres || [];
  const previos = new Set(abiertosPrevios);
  const verificados = hallazgos.filter((h) => esGrave(h) && h.verificado === true).map((h) => h.id);
  const sinVerificar = hallazgos.filter((h) => esGrave(h) && h.verificado !== true).map((h) => h.id);
  const siguenAbiertos = cierres.filter((c) => c.estado === 'abierto' && previos.has(c.id)).map((c) => c.id);
  const mencionados = new Set([...cierres.map((c) => c.id), ...hallazgos.map((h) => h.id)]);
  const sinMencion = [...previos].filter((id) => !mencionados.has(id));
  const out = (veredicto, motivo) => ({ veredicto, motivo, hallazgos_sin_verificar: sinVerificar, sin_mencion: sinMencion });
  if (verificados.length || siguenAbiertos.length) {
    return out('NO_APTO', `P1/P2 abiertos: ${[...new Set([...verificados, ...siguenAbiertos])].join(', ')}`);
  }
  if (sinVerificar.length) return out('INCONCLUSO', `P1/P2 sin verificar: ${sinVerificar.join(', ')}`);
  if (revision.veredicto === 'NO_APTO') return out('INCONCLUSO', 'NO_APTO sin ningún P1/P2 verificado (informe incoherente)');
  if (revision.veredicto === 'APTO' && sinMencion.length) {
    return out('INCONCLUSO', `IDs previos sin cerrar ni mencionar: ${sinMencion.join(', ')}`);
  }
  return out(revision.veredicto, 'veredicto del revisor');
}

// P1/P2 ids still open after a round: its own serious findings, previous ids it kept open, and
// previous ids it did not mention (unknown is not closed).
export function abiertosTras(revision, abiertosPrevios = []) {
  const hallazgos = revision.hallazgos || [];
  const cierres = revision.cierres || [];
  const cerrados = new Set(cierres.filter((c) => c.estado === 'cerrado').map((c) => c.id));
  const graves = hallazgos.filter(esGrave).map((h) => h.id);
  const previos = abiertosPrevios.filter((id) => !cerrados.has(id));
  return [...new Set([...graves, ...previos])].sort();
}

// Before code round `n` (n ≥ 2), from the reviewed code rounds in estado.rondas.codigo:
//  (a) one P1/P2 id open in both of the last two reviews;
//  (b) from review 2 on, new findings exist and at least half of them sit in files the last
//      correction touched.
export function frenoConvergencia(estado, n) {
  const rondas = estado?.rondas?.codigo || {};
  const revisadas = Object.keys(rondas).map(Number).filter((k) => rondas[k]?.revisada && k < n).sort((a, b) => a - b);
  if (n < 2 || !revisadas.length) return { activo: false, motivo: null };
  const L = revisadas[revisadas.length - 1];
  const ultima = rondas[L];
  const anterior = rondas[L - 1];
  if (anterior?.revisada) {
    const repetidos = (ultima.abiertos || []).filter((id) => (anterior.abiertos || []).includes(id));
    if (repetidos.length) return { activo: true, motivo: `mismo P1/P2 abierto en las rondas ${L - 1} y ${L}: ${repetidos.join(', ')}` };
  }
  if (L >= 2) {
    const nuevos = new Set(ultima.nuevos || []);
    const tocados = new Set(ultima.archivosTocados || []);
    const lista = (ultima.hallazgos || []).filter((h) => nuevos.has(h.id));
    const enTocados = lista.filter((h) => tocados.has(h.archivo));
    if (lista.length && enTocados.length * 2 >= lista.length) {
      return { activo: true, motivo: `${enTocados.length} de ${lista.length} hallazgos nuevos de la ronda ${L} están en archivos que tocó esa corrección` };
    }
  }
  return { activo: false, motivo: null };
}

// 'vivo' | 'muerto' (only ESRCH confirms death) | 'incierto'.
const estadoPid = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return 'incierto';
  try { process.kill(pid, 0); return 'vivo'; } catch (e) {
    if (e.code === 'ESRCH') return 'muerto';
    return e.code === 'EPERM' ? 'vivo' : 'incierto';
  }
};

// → { estado: 'ausente' | 'vivo' | 'muerto' | 'incierto', owner }. Unreadable or unparsable is never stale.
function leerDueno(lockPath) {
  let raw;
  try { raw = readFileSync(lockPath, 'utf8'); } catch (e) {
    return { estado: e.code === 'ENOENT' ? 'ausente' : 'incierto', owner: null };
  }
  let owner;
  try { owner = JSON.parse(raw); } catch { return { estado: 'incierto', owner: null }; }
  if (!owner || typeof owner !== 'object') return { estado: 'incierto', owner: null };
  return { estado: estadoPid(owner.pid), owner };
}

// One writer at a time. The lock is created by hard-linking a fully written temp file, which is
// atomic: nobody ever reads a half-written lock, and a link never replaces an existing lock. Only a
// lock whose PID is confirmed dead is recovered, under the `.recover` mutex and after a re-read; a
// lock that vanished is never deleted (whoever holds it now is alive), and an unreadable one is kept.
// A `.recover` that is a symlink (dangling or not) throws RSC_ROLES_PATH_ESCAPE: never followed nor removed.
// → { ok: true, release } | { ok: false, owner, recuperando? }.
export function adquirirLock(lockPath, info = {}) {
  const token = randomBytes(8).toString('hex');
  const body = JSON.stringify({ pid: process.pid, token, desde: new Date().toISOString(), ...info });
  const tmp = `${lockPath}.${process.pid}.${token}`;
  writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
  const enlazar = () => { try { linkSync(tmp, lockPath); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } };
  const tomado = () => ({ ok: true, release: () => liberarLock(lockPath, token) });
  const ocupado = () => ({ ok: false, owner: leerDueno(lockPath).owner });
  try {
    if (enlazar()) return tomado();
    const d = leerDueno(lockPath);
    if (d.estado === 'ausente') return enlazar() ? tomado() : ocupado();
    if (d.estado !== 'muerto') return { ok: false, owner: d.owner };
    const mutex = `${lockPath}.recover`;
    let enlace = false;
    try { enlace = lstatSync(mutex).isSymbolicLink(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (enlace) throw Object.assign(new Error(`${mutex}: el mutex de recuperación es un enlace simbólico`), { code: 'RSC_ROLES_PATH_ESCAPE' });
    try { writeFileSync(mutex, `${process.pid}\n`, { flag: 'wx', mode: 0o600 }); } catch (e) {
      if (e.code === 'EEXIST') return { ok: false, owner: d.owner, recuperando: true };
      throw e;
    }
    try {
      const d2 = leerDueno(lockPath);
      if (d2.estado === 'ausente') return enlazar() ? tomado() : ocupado();
      if (d2.estado !== 'muerto') return { ok: false, owner: d2.owner };
      try { unlinkSync(lockPath); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, owner: d2.owner }; }
      return enlazar() ? tomado() : ocupado();
    } finally {
      try { unlinkSync(mutex); } catch { /* already gone */ }
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

export function liberarLock(lockPath, token) {
  try {
    const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (owner.pid === process.pid && owner.token === token) unlinkSync(lockPath);
  } catch { /* not ours or already gone */ }
}

// The branch a task was assigned. A named branch is a non-empty string (also in tasks written before
// `ramaEstado` existed). A detached HEAD counts only when the task recorded it as confirmed by git
// (`ramaEstado: 'detached'`): the previous version wrote `rama: null` for a detached HEAD and for a
// git error alike. → { ok: true, nombre: string | null } | { ok: false }.
export function ramaAsignada(registro) {
  const rama = registro?.rama;
  if (typeof rama === 'string' && rama && (registro.ramaEstado ?? 'rama') === 'rama') return { ok: true, nombre: rama };
  if ((rama === null || rama === undefined) && registro?.ramaEstado === 'detached') return { ok: true, nombre: null };
  return { ok: false };
}
