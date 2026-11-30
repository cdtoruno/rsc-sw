// rsc-sw is installed from a git checkout and never published to npm, so there is no global package
// to install and nothing for this command to run: an upgrade is refreshing the checkout, then
// `rsc-sw sync` in each project. `upgrade --global` refuses instead of reaching for npm.
export function upgradePlan({ targets = [] } = {}) {
  const targetArg = targets.length ? targets.join(',') : '<target>';
  return {
    installCommand: 'refresh your rsc-sw checkout (git pull there; npm link keeps rsc-sw on PATH)',
    syncCommand: `rsc-sw sync --target ${targetArg}`,
  };
}

export function runUpgrade({ targets = [], dryRun = false, global = false } = {}) {
  const plan = upgradePlan({ targets });
  if (global && !dryRun) {
    const error = new Error('RSC_UPGRADE_UNAVAILABLE: rsc-sw is not published to npm, so there is no global '
      + `upgrade to run. To update: ${plan.installCommand}, then run ${plan.syncCommand}.`);
    error.code = 'RSC_UPGRADE_UNAVAILABLE';
    throw error;
  }
  return { ran: false, plan };
}
