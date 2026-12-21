import { ctaButton, secondaryLink } from './campaignCore.js';

const ZONES = {
  bc: 'America/Vancouver',
  yt: 'America/Vancouver',
  yukon: 'America/Vancouver',
  ab: 'America/Edmonton',
  alberta: 'America/Edmonton',
  nt: 'America/Edmonton',
  sk: 'America/Regina',
  saskatchewan: 'America/Regina',
  mb: 'America/Winnipeg',
  manitoba: 'America/Winnipeg',
  on: 'America/Toronto',
  ontario: 'America/Toronto',
  qc: 'America/Toronto',
  quebec: 'America/Toronto',
  nb: 'America/Halifax',
  ns: 'America/Halifax',
  pe: 'America/Halifax',
  nl: 'America/St_Johns',
  newfoundland: 'America/St_Johns',
};

export function zoneForRegion(region) {
  const raw = String(region || '').trim().toLowerCase();
  if (!raw) return 'America/Toronto';
  if (ZONES[raw]) return ZONES[raw];
  const hit = Object.keys(ZONES).find((key) => (key.length > 2 ? raw.includes(key) : new RegExp(`\\b${key}\\b`).test(raw)));
  return hit ? ZONES[hit] : 'America/Toronto';
}

function partsInZone(date, timeZone) {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const weekday = formatted.find((part) => part.type === 'weekday')?.value || '';
  const hour = Number(formatted.find((part) => part.type === 'hour')?.value);
  return { weekday, hour };
}

export function nextWeekdayWindow(now = new Date(), timeZone = 'America/Toronto') {
  const start = new Date(now.getTime());
  for (let step = 0; step < 24 * 8; step += 1) {
    const at = new Date(start.getTime() + step * 60 * 60 * 1000);
    const { weekday, hour } = partsInZone(at, timeZone);
    const weekdayOk = weekday !== 'Sat' && weekday !== 'Sun';
    if (weekdayOk && hour >= 9 && hour < 17) return at;
  }
  return start;
}

export function dailyCapForRates({ sent = 0, delivered, bounced = 0, complained = 0, base = 50 } = {}) {
  const confirmed = delivered === undefined ? Number(sent) || 0 : Number(delivered) || 0;
  if (confirmed < 20) return base;
  const observed = delivered === undefined ? confirmed : confirmed + (Number(bounced) || 0);
  const bounceRate = (Number(bounced) || 0) / observed;
  const complaintRate = (Number(complained) || 0) / observed;
  if (bounceRate <= 0.02 && complaintRate <= 0.001) return Math.min(base * 2, 500);
  return base;
}

export function recoveryCopy(mark, firstName, link, freeLink) {
  const name = firstName || 'there';
  if (mark === '24h') {
    return {
      subject: 'Your Nesti membership is waiting. Save 20% with annual billing',
      html: `<p>Hi ${name},</p><p>Your membership is still waiting. Annual billing saves 20% and renews at that same amount.</p>${ctaButton(link, 'Continue my subscription')}`,
      text: `Continue my subscription: ${link}`,
    };
  }
  if (mark === '72h') {
    return {
      subject: 'Still deciding? Experience Nesti at your own pace',
      html: `<p>Hi ${name},</p><p>Take Nesti at your own pace. You can start a trial or create a free account.</p>${ctaButton(link, 'Start my trial')}${secondaryLink(freeLink, 'Create my free account')}`,
      text: `Start my trial: ${link}\nCreate my free account: ${freeLink}`,
    };
  }
  return {
    subject: "You're one step away from unlocking your Nesti membership",
    html: `<p>Hi ${name},</p><p>Your checkout is still open, and your plan is saved.</p>${ctaButton(link, 'Complete my subscription')}`,
    text: `Complete my subscription: ${link}`,
  };
}

export function canEnrollAddress({ suppressed = false, paid = false, existing = false, consented = true } = {}) {
  return Boolean(consented) && !suppressed && !paid && !existing;
}
