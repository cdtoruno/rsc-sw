// Skills the catalog no longer ships, and the skill that took over their job.
//
// `eli5` and `show-me` folded into `orient`, which explains at the register `technical_level` asks
// for; `bro` folded into `unslop`, which rewrites text meant for other people. A harness built before
// that still names them — in `.rsc.json`, in per-target state, and inside the onboarding receipt,
// which is hash-checked against what the user accepted and therefore never rewritten. So every reader
// of a DECLARED skill list maps through here, instead of each one learning the history on its own.
//
// `targets/clone-bootstrap.mjs` is committed into user repos and cannot import this file; it carries
// an inline copy, and tests/retired-skills.test.js holds the two equal in behaviour.
//
// `design-loop`, `design-dna` and `motion-craft` folded into the rebuilt `design` in 3.3.0 (spec
// design-from-scratch): its engine deals the direction, measures the render and owns the motion layer.
//
// `ui-engineering` folded into `ux` in 3.4.0: the screen states and form behaviour it owned are
// `ux`'s state matrix now, and where component state lives is `react`'s.
//
// `sdd` became `asdd` in 4.0.0 (spec asdd-v4): the same phases, with the review moved inside each
// task of `implement` and scaled by `rsc risk`. Artifacts stay under 02-DOCS/wiki/sdd/.
//
// `secure-coding` and `security-scan` folded into `security-audit` in the next release: one skill
// audits the code and the platforms the project runs on, and joins the default floor.
//
// rsc-sw D5 cut the catalog to software projects. The skills below the marker left with NO
// successor (`null`): business, money, legal, marketing, channels, no-code automation, model
// training, game development, presentations and courses, and a few meta skills. A project that still
// names one — in `.rsc.json`, a receipt or a state file — reads it as gone: it is dropped from every
// declared list, its links and base are pruned like any retired skill's, and `add`/`sync` say so in
// one line (`retiredNotice`) instead of failing on an unknown id.
export const RETIRED_SKILLS = Object.freeze({
  eli5: 'orient', 'show-me': 'orient', bro: 'unslop',
  'design-loop': 'design', 'design-dna': 'design', 'motion-craft': 'design',
  'ui-engineering': 'ux',
  sdd: 'asdd',
  'secure-coding': 'security-audit', 'security-scan': 'security-audit',
  // ── rsc-sw D5: retired from the software-only catalog, no successor ──
  // Run a business
  bookkeeping: null, 'client-onboarding': null, 'cold-outreach': null, contracts: null,
  'customer-support': null, 'finance-ops': null, hiring: null, inventory: null, invoicing: null,
  'lead-gen': null, 'logistics-ops': null, 'meeting-notes': null, 'people-ops': null,
  pricing: null, procurement: null, 'project-ops': null, proposals: null, retention: null,
  'sales-pipeline': null, 'sop-builder': null,
  // Raise & model money
  'financial-model': null, fundraising: null, grants: null, 'investor-materials': null,
  'pitch-deck': null, 'unit-economics': null,
  // Legal, privacy & compliance
  compliance: null, 'data-policy': null, 'gdpr-privacy': null, 'ip-trademark': null,
  'terms-conditions': null,
  // Market & brand
  ads: null, 'article-writing': null, 'brand-identity': null, 'brand-voice': null,
  'case-studies': null, community: null, 'competitor-watch': null, 'content-engine': null,
  'customer-research': null, 'landing-copy': null, 'market-research': null, marketing: null,
  newsletter: null, 'offer-design': null, podcast: null, 'press-kit': null,
  'review-management': null, 'sales-funnel': null, 'seo-geo': null, 'social-publisher': null,
  'video-shorts': null, 'vsl-script': null, webinar: null,
  // Grow a channel
  'instagram-api': null, 'linkedin-api': null, 'linkedin-carousels': null,
  'linkedin-content': null, 'linkedin-outreach': null, 'linkedin-strategy': null,
  'medium-publishing': null, 'medium-strategy': null, 'medium-writing': null,
  'remotion-video': null, 'shortform-editing': null, 'shortform-ideation': null,
  'shortform-packaging': null, 'shortform-strategy': null, 'tiktok-api': null, 'viral-score': null,
  'youtube-api': null, 'youtube-ideation': null, 'youtube-packaging': null,
  'youtube-strategy': null, 'youtube-thumbnails': null,
  // Connect & automate
  'automation-flows': null, 'calendar-scheduling': null, 'data-scraper': null,
  'document-processing': null, 'e-signature': null, 'email-connector': null,
  'google-workspace': null, 'notion-connector': null, 'spreadsheet-ops': null, stripe: null,
  'whatsapp-telegram': null,
  // Automation
  'automation-strategy': null, make: null, n8n: null, 'power-automate': null, zapier: null,
  // AI: train it
  'deep-learning': null, finetuning: null, 'machine-learning': null, nlp: null,
  'open-weights': null, 'training-data': null, unsloth: null, vllm: null,
  // Game development
  'game-design': null, 'game-storytelling': null, 'gamedev-multiplayer': null,
  'gamedev-pathing': null, 'gamedev-physics': null, 'gamedev-shaders': null,
  'gamedev-shipping': null, godot: null, 'level-design': null, unity: null, unreal: null,
  // Motion & interface craft
  'scroll-film': null, 'variant-explorer': null,
  // Design & content craft
  'course-builder': null, 'course-storytelling': null, presentations: null,
  'translation-l10n': null,
  // Knowledge & meta
  'continuous-learning': null, 'fable-operator': null, 'research-ops': null, 'roast-me': null,
});

const retiredTo = (id) => (Object.hasOwn(RETIRED_SKILLS, id) ? RETIRED_SKILLS[id] : id);

/**
 * Each retired id becomes its successor, and one retired with no successor is dropped; order of
 * first appearance kept, duplicates dropped.
 */
export function replaceRetired(ids = []) {
  return [...new Set((ids || []).map(retiredTo).filter((id) => id !== null))];
}

export const isRetired = (id) => Object.hasOwn(RETIRED_SKILLS, id);

/** The one line a person reads when they ask for, or still have, a retired skill. */
export function retiredNotice(id) {
  if (!isRetired(id)) return null;
  const successor = RETIRED_SKILLS[id];
  return successor
    ? `${id} was retired and replaced by ${successor} — adding ${successor}.`
    : `${id} was retired from rsc-sw (software projects only) and has no successor — it is not installed.`;
}
