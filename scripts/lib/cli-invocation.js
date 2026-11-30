import { accessSync, constants, statSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

// Inspect PATH, never execute a candidate just to discover it. Ignore relative PATH
// entries: a checked-out executable is not evidence of an installed CLI. The fork's CLI is
// `rsc-sw` (linked from its git checkout); an upstream `rsc` on PATH is not it.
export function installedCli({ env = process.env, platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const names = windows ? ['rsc-sw.exe', 'rsc-sw.cmd', 'rsc-sw.bat', 'rsc-sw'] : ['rsc-sw'];
  for (const dir of (env.PATH || env.Path || '').split(windows ? ';' : ':')) {
    if (!dir || !isAbsolute(dir)) continue;
    // npm/npx inject these only for this process. They will not make `rsc-sw`
    // available in the assistant's next shell after installation finishes.
    if (/(?:^|[\\/])_npx(?:[\\/]|$)|[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue;
    for (const name of names) {
      try {
        const file = join(dir, name);
        if (!statSync(file).isFile()) continue;
        accessSync(file, windows ? constants.F_OK : constants.X_OK);
        return true;
      } catch { /* absent, unreadable or not executable */ }
    }
  }
  return false;
}

// Every `npx @ericrisco/rsc…` form — bare, `-y`, quoted, pinned (`@4.1.1`, `@latest`) or with a
// placeholder (`@<catalogVersion>`) — would fetch upstream from npm and overwrite the fork's
// harness with it. rsc-sw is never published, so each one becomes `rsc-sw`, installed or not.
// `@other/rsc` is another package and stays.
const UPSTREAM_NPX = /\bnpx[ \t]+(?:-y[ \t]+)?(["']?)@ericrisco\/rsc(?:@(?:<[^>\n]*>|[^\s"'`]+))?\1(?=[ \t`\n"']|$)/g;
// The short form the catalog writes in prose and code blocks (`rsc risk`) names a binary the fork
// does not install — and an upstream `rsc` on PATH would answer it. Only real subcommands.
const SUBCOMMANDS = 'onboard|reassess|add|install|consult|catalog|audit|list|doctor|memory|knowledge-sync|git-permissions|agent-model|agents|emoji|main|isolation|sync|backups|restore|upgrade|registry|worktrees|capabilities|review|risk|spec|sello|repair|uninstall|purge|ingest|copy|help';
const SHORT_INLINE = new RegExp(`\`rsc(?=[ \\t]+(?:${SUBCOMMANDS})\\b)`, 'g');
const SHORT_LINE = new RegExp(`^([ \\t]*(?:\\$[ \\t]+)?)rsc(?=[ \\t]+(?:${SUBCOMMANDS})\\b)`, 'gm');

export function cliInstructions(text) {
  let fenced = false;
  return text.replace(UPSTREAM_NPX, 'rsc-sw').replace(SHORT_INLINE, '`rsc-sw').split('\n').map((line) => {
    if (/^[ \t]*```/.test(line)) { fenced = !fenced; return line; }
    return fenced ? line.replace(SHORT_LINE, '$1rsc-sw') : line;
  }).join('\n');
}

export function materializeCliInstructions(dir, local) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) materializeCliInstructions(file, local);
    else if (entry.isFile() && entry.name.endsWith('.md')) {
      const before = readFileSync(file, 'utf8');
      let after = cliInstructions(before);
      if (local && entry.name === 'SKILL.md' && /\nname: suggest\n/.test(before)) {
        after += '\n**Installed CLI.** `rsc-sw` is on PATH here: use it for every rsc command, including commands suggested by hooks. If `rsc-sw` disappears from PATH, run `npm link` in the rsc-sw checkout. This does not grant execution permissions.\n';
      }
      if (after !== before) writeFileSync(file, after);
    }
  }
}
