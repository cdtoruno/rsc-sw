import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { linkOrCopy } from './index.js';
import { ensureShadowClaudeMd } from './agents-md-shadow.js';

// Shared adapter for every assistant whose "always-on" surface is a plain
// markdown instructions/rules file (AGENTS.md, copilot-instructions.md, a
// .windsurf/.roo/.continue rule, …). Skills are symlinked to the shared base;
// the suggest block is injected between idempotent markers so re-installs and
// multiple assistants sharing one file never duplicate it.
const MARK_START = '<!-- rsc-suggest:start -->';
const MARK_END = '<!-- rsc-suggest:end -->';
// The exact separator wireHook writes before an appended block, so unwireHook can take
// back precisely what it gave and leave the rest of the file untouched.
const SEAM = '\n\n';
// Most assistants that read a rules file have no session-start hook, so the update notice has no way
// in on its own. The agent runs it instead. Here and not in suggest's body: the body is paid on every
// turn by every assistant, Claude Code included, which already gets the notice from its hook.
export const UPDATE_NOTE = '**rsc-sw updates.** rsc-sw never checks for or installs updates on its own. In an assistant '
  + 'without a session-start hook, run `node .rsc/auto-update.mjs` once on the first turn of a session and relay any '
  + 'notice it prints in one line. To update: refresh the rsc-sw checkout, then run `rsc-sw sync`.\n';

// The same reason for emoji: Claude Code's session-start rewrites the body when `.rsc/.no-emoji` exists,
// and a rules file has nobody to do that. Static and conditional, like UPDATE_NOTE, so the block — and
// the digest of the file that holds it — does not change when `rsc emoji on|off` does.
export const EMOJI_NOTE = '**Emoji.** If `.rsc/.no-emoji` exists in this project, no reply, commit, pull request or '
  + 'document carries an emoji, even when a skill or a template shows one: close each turn with the brújula in words '
  + '(«Dónde estás:», «Siguiente:», and «Hecho:» or «Decidido:» when they carry something).\n';

export function writeSkill(id, fromDir, toPath) {
  return linkOrCopy(fromDir, toPath);
}

export function wireHook(paths, sourceMd, policy = {}) {
  const full = stripFrontmatter(readFileSync(sourceMd, 'utf8'));
  const body = policy.codeHooks === false
    ? `# rsc-suggest — always-on operations layer\n\nRead \`02-DOCS/wiki/harness/user-profile.md\` before acting. Use \`orient\` to keep the user situated and \`suggest\` to offer a missing skill only when the current task needs it. Close with the configured orientation block.\n`
    : full;
  const block = `${MARK_START}\n${body}\n${EMOJI_NOTE}\n${UPDATE_NOTE}\n${MARK_END}`;
  let doc = existsSync(paths.hookTarget) ? readFileSync(paths.hookTarget, 'utf8') : '';
  if (doc.includes(MARK_START)) {
    doc = doc.replace(new RegExp(`${MARK_START}[\\s\\S]*?${MARK_END}`), block);
  } else {
    // Append with a fixed seam, and record nothing else. unwireHook removes exactly this
    // seam and this block, which is what lets the file come back byte-identical.
    doc += `${SEAM}${block}\n`;
  }
  mkdirSync(dirname(paths.hookTarget), { recursive: true });
  writeFileSync(paths.hookTarget, doc);

  // This file may BE the root AGENTS.md, which Claude Code 2.1.277+ reads as project instructions
  // when no CLAUDE.md exists — doubling an always-on body the SessionStart hook already prints.
  // No-op unless the Claude Code target is also wired here. Called from both adapters so the fix
  // holds whichever assistant the user installs second. See targets/agents-md-shadow.js.
  const shadow = ensureShadowClaudeMd(paths.projectRoot);
  return shadow ? [paths.hookTarget, shadow] : [paths.hookTarget];
}

// Inverse of wireHook: remove the marked rsc-suggest block from the shared
// instructions file, leaving the user's own content intact. No-op when absent.
export function unwireHook(paths) {
  if (!existsSync(paths.hookTarget)) return [];
  const doc = readFileSync(paths.hookTarget, 'utf8');
  if (!doc.includes(MARK_START)) return [];
  // Remove the block and the seam that introduced it — nothing more.
  //
  // This used to end with a document-wide `\n{3,}` -> `\n\n` pass, which tidied blank
  // lines the author had put hundreds of lines away from anything of ours. In #249 that
  // file was the project's hand-written constitution: it had already received 95 lines it
  // never asked for, and giving it back reformatted is the second half of the same damage.
  // A slightly larger gap is cosmetic; rewriting someone's document is not.
  const cleaned = doc.replace(
    new RegExp(`${SEAM.replace(/\n/g, '\\n')}?${MARK_START}[\\s\\S]*?${MARK_END}\\n?`),
    '',
  );
  writeFileSync(paths.hookTarget, cleaned);
  return [paths.hookTarget];
}

function stripFrontmatter(md) {
  return md.replace(/^---\n[\s\S]*?\n---\n?/, '');
}
