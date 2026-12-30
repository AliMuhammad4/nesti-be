import crypto from 'crypto';
import CampaignAbTest from '../../models/CampaignAbTest.js';

const CACHE_MS = 60 * 1000;
let cache = new Map();
let cachedAt = 0;

async function testsFor(campaignKey, stepId) {
  const now = Date.now();
  if (now - cachedAt > CACHE_MS) {
    cache = new Map();
    cachedAt = now;
  }
  const key = `${campaignKey}|${stepId}`;
  if (cache.has(key)) return cache.get(key);
  const rows = await CampaignAbTest.find({ campaign_key: campaignKey, step_id: stepId, enabled: true }).lean().catch(() => []);
  cache.set(key, rows);
  return rows;
}

export function clearAbTestCache() {
  cache = new Map();
  cachedAt = 0;
}

function bucket(email, campaignKey, stepId) {
  const hash = crypto.createHash('sha256').update(`ab:${campaignKey}:${stepId}:${String(email || '').toLowerCase()}`).digest();
  return hash.readUInt32BE(0) % 100;
}

function hourInZone(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    return Number(parts.find((part) => part.type === 'hour')?.value);
  } catch {
    return date.getUTCHours();
  }
}

export function nextSendHourAt(now, timeZone, hour) {
  for (let step = 1; step <= 24 * 7; step += 1) {
    const at = new Date(now.getTime() + step * 60 * 60 * 1000);
    at.setUTCMinutes(0, 0, 0);
    if (hourInZone(at, timeZone) === hour) return at;
  }
  return new Date(now.getTime() + 60 * 60 * 1000);
}

export async function resolveAbTest({ campaignKey, stepId, email, fallbackVariant = 'a', now = new Date(), timeZone = 'America/Toronto' }) {
  const tests = await testsFor(campaignKey, stepId);
  if (!tests.length) return { active: false, variant: fallbackVariant || 'a', content: null, deferUntil: null };
  const merged = {};
  let deferUntil = null;
  let logged = '';
  let winnerLogged = '';
  for (const test of tests) {
    const split = Number(test.split_percent) || 50;
    const assigned = bucket(email, campaignKey, stepId) < split ? 'a' : 'b';
    if (!logged) logged = assigned;
    const hasWinner = test.winner === 'a' || test.winner === 'b';
    if (hasWinner && !winnerLogged) winnerLogged = test.winner;
    const chosen = hasWinner ? test.winner : assigned;
    const variant = chosen === 'b' ? test.variant_b || {} : test.variant_a || {};
    if (test.test_type === 'subject' && variant.subject) {
      merged.subject = variant.subject;
      if (variant.preheader) merged.preheader = variant.preheader;
    }
    if (test.test_type === 'cta' && variant.cta) merged.cta = variant.cta;
    if (test.test_type === 'design') {
      if (variant.body) merged.body = variant.body;
      if (variant.subject) merged.subject = merged.subject || variant.subject;
      const style = {};
      if (variant.accent) style.accent = variant.accent;
      if (variant.header) style.header = variant.header;
      if (Object.keys(style).length) merged.style = style;
    }
    if (test.test_type === 'offer') {
      if (variant.subject) merged.subject = merged.subject || variant.subject;
      if (variant.cta) merged.cta = merged.cta || variant.cta;
      const lines = [];
      if (variant.offer_label) lines.push(String(variant.offer_label));
      if (Number(variant.discount_percent) > 0) lines.push(`Save ${Number(variant.discount_percent)}% with this offer.`);
      if (lines.length) merged.offerLines = lines;
    }
    if (test.test_type === 'send_time' && variant.send_hour !== null && variant.send_hour !== undefined && !test.winner) {
      const hour = Number(variant.send_hour);
      if (Number.isFinite(hour) && hourInZone(now, timeZone) !== hour) deferUntil = nextSendHourAt(now, timeZone, hour);
    }
  }
  return { active: true, variant: winnerLogged || logged || fallbackVariant || 'a', content: merged, deferUntil };
}

export function applyAbContent(content, override) {
  if (!override) return content;
  const next = { ...content, style: { ...(content?.style || {}) } };
  if (override.subject) next.subject = override.subject;
  if (override.preheader) next.preheader = override.preheader;
  if (override.body) next.body = override.body;
  if (override.cta) next.cta = override.cta;
  if (override.style) next.style = { ...next.style, ...override.style };
  if (override.offerLines?.length) next.body = `${next.body || ''}\n\n${override.offerLines.join('\n')}`.trim();
  return next;
}
