#!/usr/bin/env node
// rsc update notice, shared by every assistant that can run it. Standalone (Node built-ins only),
// copied to `.rsc/auto-update.mjs` at install, like the other hooks.
//
// Three ways in, one rule:
//   - Claude Code: `session-start.mjs` imports `updateNotice` and prints it with the always-on body.
//   - Codex, Gemini CLI, Cursor: a session-start hook runs `node .rsc/auto-update.mjs hook <target>`
//     and gets the notice back in that assistant's own output shape.
//   - OpenCode: its plugin imports `updateNotice` and hands the notice to the model.
//   - Any other assistant has no hook. The always-on body asks the agent to run
//     `node .rsc/auto-update.mjs` on its first turn, and to relay what it prints.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Update notice. rsc-sw never checks for or installs updates on its own: it is installed from a git
// checkout, never from npm, so there is no registry to ask and nothing is ever launched — no
// network request, no child process. The notice only speaks when a test or a mirror hands it the
// latest version (RSC_LATEST, or the published package.json as RSC_LATEST_JSON); otherwise it is
// silent. Fail-silent on a missing baseline or a parse error. RSC_NO_UPDATE_CHECK=1 turns it off.
function isNewer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

// "rsc X is out" was being ignored — the maintainer's own workspace sat on 2.0.4 for days with this
// notice on every session, and two people in two days reported bugs that were already fixed. A
// version number names nothing anyone recognises. A symptom does: someone who sees a red error after
// every turn updates the moment they are told that is what the update fixes (`suggest` §3: say what
// is wrong as a symptom, not as a cause).
//
// The symptoms travel with the version: the published package.json carries `rscFixes` —
// `{ fixedIn, symptom }` — and a mirror hands that document over as RSC_LATEST_JSON.
// It is text a model will read, so every entry is reduced to one short plain line or dropped.
const SEMVER_ONLY = /^\d+\.\d+\.\d+$/;
function fixesSince(list, installed, latest) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.symptom !== 'string') continue;
    if (!SEMVER_ONLY.test(String(item.fixedIn))) continue;
    if (!isNewer(item.fixedIn, installed) || isNewer(item.fixedIn, latest)) continue;
    const symptom = item.symptom.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (symptom) out.push({ fixedIn: item.fixedIn, symptom });
  }
  return out.slice(0, 8);
}

// How to update the fork (NC2): there is no published package to fetch.
const HOW_TO_UPDATE = 'refresh the rsc-sw checkout (git pull there), then run in this project:\n  rsc-sw sync';

export async function updateNotice(root, env = process.env) {
  let out = '';
  try {
    const installed = readFileSync(join(root, '.rsc', '.version'), 'utf8').trim();
    let doc = null;
    if (env.RSC_LATEST_JSON) doc = JSON.parse(env.RSC_LATEST_JSON);
    else if (env.RSC_LATEST) doc = { version: env.RSC_LATEST };
    else return out;
    const latest = doc?.version;
    if (installed && SEMVER_ONLY.test(String(latest)) && isNewer(latest, installed)) {
      let fixes = [];
      try { fixes = fixesSince(doc.rscFixes, installed, latest); } catch { fixes = []; }
      if (fixes.length) {
        out = `
===== rsc update available =====
rsc ${latest} is out — you have ${installed}. It fixes problems this install still has:
${fixes.map((f) => `  - ${f.symptom} (fixed in ${f.fixedIn})`).join('\n')}
ACTION: before starting the task, tell the user in one line that the update fixes what they
may be seeing. rsc-sw never updates itself; to update, ${HOW_TO_UPDATE}
================================
`;
      } else {
        out = `
===== rsc update available =====
rsc ${latest} is out — you have ${installed}.
ACTION: tell the user a new version is available. rsc-sw never updates itself; to update,
${HOW_TO_UPDATE}
(That refreshes the skill content from the checkout.)
================================
`;
      }
    }
  } catch { /* no baseline / parse error → stay silent */ }
  return out;
}

// What each assistant's session-start hook accepts. Codex and Gemini take Claude's shape; Cursor has
// its own field names. Plain text for an agent that runs this by hand.
export function hookOutput(target, notice) {
  if (!notice) return target === 'agent' ? '' : '{}';
  if (target === 'agent') return notice;
  if (target === 'cursor') return JSON.stringify({ additional_context: notice });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notice } });
}

// Run as a script: `node auto-update.mjs [hook <target>] [root]`. Never fails a session.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const hook = process.argv[2] === 'hook';
  const target = hook ? String(process.argv[3] || 'agent') : 'agent';
  const root = (hook ? process.argv[4] : process.argv[2]) || process.cwd();
  let notice = '';
  try { if (!process.env.RSC_NO_UPDATE_CHECK) notice = (await updateNotice(root)).trim(); } catch { /* fail open */ }
  // Codex has no session-start.mjs: its one SessionStart hook is this one, so the MemSlop offer rides
  // here (macOS 14+ only, rsc projects only). A sibling loaded lazily; any failure → no offer.
  if (target === 'codex' && existsSync(join(root, '02-DOCS', 'wiki', 'harness', 'user-profile.md'))) {
    try {
      const said = (await import('./memslop-offer.mjs')).memslopNotice().trim();
      if (said) notice = notice ? `${notice}\n\n${said}` : said;
    } catch { /* no offer */ }
  }
  if (!hook && !notice) notice = 'rsc-sw never checks for or installs updates on its own. To update: refresh your rsc-sw checkout, then run `rsc-sw sync`.';
  process.stdout.write(`${hookOutput(target, notice)}\n`);
}
