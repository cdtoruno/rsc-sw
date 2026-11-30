import { skillById } from './manifest.js';

const OUTCOMES = {
  unslop: 'Writing for others that sounds natural and human',
  suggest: 'An assistant that proposes what you need as you go',
  harness: 'A tidy workspace: connect and document your company',
  init: 'Guided project bootstrap',
  nextjs: 'Your website (fast, ready for Google)',
  flutter: 'Your mobile app',
  fastapi: 'Your API / Python backend',
  go: 'Your Go backend service',
  postgresdb: 'Store your data reliably',
  design: 'Pages and screens that look designed, not generated',
  'building-agents': 'Your own AI agent',
  'security-audit': 'Make it secure',
  deployment: 'Put it online',
};

export function hasOutcome(id) {
  return Object.prototype.hasOwnProperty.call(OUTCOMES, id);
}

export function expandRecommends(manifest, chosen) {
  const set = new Set();
  for (const id of chosen) {
    set.add(id);
    const s = skillById(manifest, id);
    for (const r of s?.recommends || []) set.add(r);
  }
  return [...set];
}

export function toOutcomes(ids) {
  return ids.map((id) => ({ id, label: OUTCOMES[id] || id }));
}
