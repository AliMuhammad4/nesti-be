import crypto from 'crypto';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';

const SECRET = () => {
  const value = process.env.NURTURE_UNSUBSCRIBE_SECRET || process.env.JWT_SECRET;
  if (value) return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('NURTURE_UNSUBSCRIBE_SECRET or JWT_SECRET must be set in production.');
  }
  return 'nesti-campaign';
};

export const MARKETING_SOURCES = ['campaign', 'campaign_journey', 'newsletter', 'admin_lead', 'fifteen_day_followup', 'nurture_manual', 'trial_ending', 'trial_ended'];
export const CAMPAIGN_LANE_SOURCES = ['campaign', 'campaign_journey'];
export const IMPLIED_CONSENT_MS = 183 * 24 * 60 * 60 * 1000;

function sign(body) {
  return crypto.createHmac('sha256', SECRET()).update(body).digest('base64url');
}

export function campaignToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readCampaignToken(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac || sign(body) !== mac) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (data.exp && Date.now() > Number(data.exp)) return null;
    return data;
  } catch {
    return null;
  }
}

export function campaignDeliveryKey(campaignKey, stepId, email, variant, cycle = 0) {
  const base = `campaign:${campaignKey}:${stepId}:${email}:${variant}`;
  const round = Number(cycle) || 0;
  return round > 0 ? `${base}:c${round}` : base;
}

export function parseCampaignDeliveryKey(key) {
  const raw = String(key || '');
  const suffix = /^(.*):c(\d+)$/.exec(raw);
  const base = suffix ? suffix[1] : raw;
  const match = /^campaign:([^:]+):([^:]+):(.+):([^:]+)$/.exec(base);
  if (!match) return null;
  return { campaign_id: match[1], step_id: match[2], email: match[3].toLowerCase(), variant: match[4], cycle: suffix ? Number(suffix[2]) : 0 };
}

export function unsubscribeToken(email) {
  return campaignToken({ kind: 'unsub', email: String(email || '').toLowerCase(), exp: Date.now() + 180 * 24 * 60 * 60 * 1000 });
}

export function clickUrl(payload, path) {
  const token = campaignToken({ ...payload, path, exp: Date.now() + 90 * 24 * 60 * 60 * 1000 });
  return absoluteAppUrl(`/api/public/email/click?token=${encodeURIComponent(token)}`);
}

export function unsubscribeUrlFor(email) {
  return absoluteAppUrl(`/unsubscribe?token=${encodeURIComponent(unsubscribeToken(email))}`);
}

export function preferencesUrlFor(email) {
  return absoluteAppUrl(`/email-preferences?token=${encodeURIComponent(unsubscribeToken(email))}`);
}

export function postalFooter({ unsubscribeUrl = '', preferencesUrl = '' } = {}) {
  const address = String(process.env.NESTI_POSTAL_ADDRESS || '').trim();
  const addressLine = address ? `${address}<br/>` : '';
  const sender = String(process.env.RESEND_FROM_NAME || 'Nesti').trim();
  const unsub = unsubscribeUrl
    ? `<a href="${unsubscribeUrl}" style="color:#1F5A33;text-decoration:underline;">Unsubscribe</a>`
    : '';
  const prefs = preferencesUrl
    ? `<a href="${preferencesUrl}" style="color:#1F5A33;text-decoration:underline;">Manage preferences</a>`
    : '';
  const links = [prefs, unsub].filter(Boolean).join(' &middot; ');
  return `<p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#6B7A6E;">${sender}<br/>${addressLine}<a href="${absoluteAppUrl('/contact')}" style="color:#1F5A33;text-decoration:underline;">nesti.ca/contact</a>${links ? `<br/>${links}` : ''}</p>`;
}

export const CAMPAIGN_COLORS = {
  forest: '#134C21',
  forestDeep: '#0E3A19',
  ivory: '#F7F3EA',
  card: '#FFFDF8',
  gold: '#C4A46A',
  goldSoft: '#E9DCC0',
  ink: '#22312A',
  muted: '#5E6F63',
};

export function ctaButton(href, label) {
  if (!href) return '';
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 12px;"><tr><td bgcolor="${CAMPAIGN_COLORS.forest}" style="border-radius:999px;background-color:${CAMPAIGN_COLORS.forest};"><a class="nesti-btn" href="${href}" style="display:inline-block;padding:14px 30px;border:1px solid ${CAMPAIGN_COLORS.gold};border-radius:999px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;letter-spacing:0.01em;line-height:1.2;color:#FBF8F1;text-decoration:none;">${label}</a></td></tr></table>`;
}

export function secondaryLink(href, label) {
  if (!href) return '';
  return `<p style="margin:0 0 4px;font-size:14px;"><a href="${href}" style="color:${CAMPAIGN_COLORS.forest};font-weight:600;text-decoration:underline;">${label}</a></p>`;
}

export function consentIsCurrent(row, now = Date.now()) {
  if (!row?.consent_basis || !row?.consent_at) return false;
  if (row.consent_basis === 'express' || row.consent_basis === 'account') return true;
  return now - new Date(row.consent_at).getTime() <= IMPLIED_CONSENT_MS;
}
