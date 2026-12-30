import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BILLING_PLANS } from '../billing/plans.js';
import { CLIENT_PLANS } from '../client/plans.js';
import { planCardFor, planCardsForAudience } from './planCatalog.js';
import { absoluteAppUrl, publicAppOrigin } from '../email/publicAppOrigin.js';
import { clickUrl, preferencesUrlFor, unsubscribeUrlFor } from './campaignCore.js';
import { campaignLabel, campaignPreheader, defaultCampaignContent } from './campaignCopy.js';
import { greetingName } from './contactName.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import CampaignPromotion from '../../models/CampaignPromotion.js';

const C = {
  page: '#F3FCF5',
  surface: '#F3FCF5',
  border: '#E1F2E5',
  ink: '#134C21',
  body: '#2A5A38',
  muted: '#5F8A6A',
};

const TYPE = "'Plus Jakarta Sans','Segoe UI',Helvetica,Arial,sans-serif";
const HEADING = TYPE;
const BODY = TYPE;
const TITLE_SIZE = 26;
const TEXT_SIZE = 15;

export const EMAIL_ACCENTS = {
  forest: { forest: '#134C21', primary: '#2AA84A', top: '#34C759', deep: '#1B6D30', leaf: '#2AA84A', mint: '#C6EFD1', tint: '#E7F8EB', glow: '27,109,48' },
  emerald: { forest: '#0A5134', primary: '#0F8A5A', top: '#16A36C', deep: '#0F6B45', leaf: '#0F8A5A', mint: '#B5EBD2', tint: '#E3F7EE', glow: '15,107,69' },
  navy: { forest: '#152B47', primary: '#2F5F96', top: '#3A72B0', deep: '#1E3A5F', leaf: '#2F5F96', mint: '#C3D5EC', tint: '#E8EFF8', glow: '30,58,95' },
  plum: { forest: '#431F46', primary: '#7A3B7E', top: '#8E4A92', deep: '#5B2A5E', leaf: '#7A3B7E', mint: '#E5C8E6', tint: '#F5EAF5', glow: '91,42,94' },
  charcoal: { forest: '#1C1F22', primary: '#3A4047', top: '#4A525B', deep: '#2B2F33', leaf: '#4A525B', mint: '#D3D7DB', tint: '#EEF0F2', glow: '28,31,34' },
};

export const EMAIL_STYLE_DEFAULTS = { heading_font: 'sans', heading_size: 32, body_size: 15, accent: 'forest', header: 'band', image_url: '' };

export function normalizeImageUrl(value) {
  const url = String(value || '').trim().slice(0, 500);
  if (!url) return '';
  if (/^https:\/\/[^\s"'<>]+$/i.test(url)) return url;
  if (/^\/[^\s"'<>]*$/.test(url)) return url;
  return '';
}

function clampNumber(value, min, max, fallback) {
  const number = Math.round(Number(value));
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

export function normalizeEmailStyle(raw) {
  const style = raw && typeof raw === 'object' ? raw : {};
  return {
    heading_font: style.heading_font === 'serif' ? 'serif' : 'sans',
    heading_size: clampNumber(style.heading_size, 22, 44, EMAIL_STYLE_DEFAULTS.heading_size),
    body_size: clampNumber(style.body_size, 13, 19, EMAIL_STYLE_DEFAULTS.body_size),
    accent: EMAIL_ACCENTS[style.accent] ? style.accent : EMAIL_STYLE_DEFAULTS.accent,
    header: style.header === 'light' ? 'light' : 'band',
    image_url: normalizeImageUrl(style.image_url),
  };
}

export function themeFor(rawStyle) {
  const style = normalizeEmailStyle(rawStyle);
  return {
    ...C,
    ...EMAIL_ACCENTS[style.accent],
    accent: EMAIL_ACCENTS[style.accent].primary,
  };
}

const ICON_ORDER = ['home', 'message', 'calendar', 'chart', 'check'];

const ICON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../frontend/public/email');
const ICON_DATA = {};

function iconDataUri(key) {
  if (!(key in ICON_DATA)) {
    try {
      ICON_DATA[key] = `data:image/png;base64,${readFileSync(path.join(ICON_DIR, `icon-${key}.png`)).toString('base64')}`;
    } catch {
      ICON_DATA[key] = '';
    }
  }
  return ICON_DATA[key];
}

function iconMark(t, name) {
  const key = ICON_ORDER.includes(name) ? name : 'check';
  const src = t.embedIcons ? `cid:nesti-icon-${key}` : (iconDataUri(key) || absoluteAppUrl(`/email/icon-${key}.png`) || `https://nesti.ca/email/icon-${key}.png`);
  return `<img src="${src}" alt="" width="18" height="18" style="display:inline-block;width:18px;height:18px;border:0;vertical-align:middle;"/>`;
}

const PRO_FEATURES = {
  basic: ['RAVI chatbot on your website', 'Nesti CRM and lead pipeline', 'Client matching included'],
  standard: ['Nesti website and premium storefront', 'RAVI chatbot and CRM', 'Lead nurturing and referrals'],
  enterprise: ['Everything in Standard', 'RAVI voice agent for inbound calls', 'Uncapped client opportunities'],
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function money(cents) {
  return `$${(Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: Number(cents) % 100 ? 2 : 0 })}`;
}

function siteUrl(path) {
  return absoluteAppUrl(path) || `https://nesti.ca${path}`;
}

function assetUrl(path) {
  const origin = publicAppOrigin();
  const local = !origin || /localhost|127\.0\.0\.1/i.test(origin);
  const base = (local ? 'https://nesti.ca' : origin).replace(/\/+$/, '');
  const suffix = String(path || '');
  return `${base}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
}

export function signupPath(campaign, { annual = false, free = false } = {}) {
  const period = annual ? 'year' : 'month';
  if (free) {
    return campaign.audience === 'client'
      ? '/sign-up?userType=client'
      : `/sign-up?userType=professional&role=${campaign.role}`;
  }
  if (campaign.audience === 'client') {
    return `/sign-up?tier=${campaign.recommended}&userType=client&billing_period=${period}`;
  }
  return `/sign-up?tier=${campaign.recommended}&userType=professional&role=${campaign.role}&billing_period=${period}`;
}

export function memberPath(campaign, { annual = false, free = false } = {}) {
  const period = annual ? 'year' : 'month';
  if (campaign.audience === 'client') {
    return free ? '/client-dashboard' : `/client-dashboard/billing?tier=${campaign.recommended}&billing_period=${period}&checkout=1`;
  }
  return free ? '/dashboard' : `/checkout?plan=${campaign.recommended}&billing_period=${period}`;
}

function paragraphHtml(t, text) {
  const greeting = /^Hi\s/.test(text);
  return `<p style="margin:0 0 ${greeting ? 22 : 16}px;font-size:${TEXT_SIZE}px;line-height:1.7;font-weight:${greeting ? 600 : 400};color:${greeting ? t.forest : t.body};font-family:${BODY};">${text}</p>`;
}

function cardHtml(t, item, index, numbered) {
  const splitAt = item.indexOf(': ');
  const title = splitAt > 0 ? item.slice(0, splitAt) : '';
  const rawDetail = splitAt > 0 ? item.slice(splitAt + 2) : item;
  const detail = rawDetail.charAt(0).toUpperCase() + rawDetail.slice(1);
  const marker = numbered
    ? `<td width="52" valign="top" style="width:52px;padding:20px 0 20px 18px;vertical-align:top;"><div style="width:32px;height:32px;line-height:32px;border-radius:16px;background:${t.primary};color:#FFFFFF;text-align:center;font-size:13px;font-weight:700;font-family:${BODY};">${index + 1}</div></td>`
    : `<td width="64" valign="middle" style="width:64px;padding:16px 0 16px 16px;vertical-align:middle;"><div style="width:40px;height:40px;border-radius:14px;background:${t.tint};text-align:center;line-height:40px;font-size:0;">${iconMark(t, ICON_ORDER[index % ICON_ORDER.length])}</div></td>`;
  return `<tr><td style="padding:0 0 10px;">
      <table data-nesti-card="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${t.border};border-radius:18px;background:#FFFFFF;">
        <tr>${marker}<td style="padding:18px 22px 18px 8px;font-family:${BODY};">
          ${title ? `<div data-nesti-card-title="true" style="font-size:${TEXT_SIZE}px;font-weight:600;line-height:1.4;color:${t.forest};font-family:${HEADING};">${title}</div>` : ''}
          ${detail ? `<div data-nesti-card-detail="true" style="margin-top:${title ? '4px' : '0'};font-size:15px;line-height:1.65;color:${t.body};">${detail}</div>` : ''}
        </td></tr>
      </table>
    </td></tr>`;
}

function bodyHtml(t, body, label, numbered) {
  const parts = [];
  let items = [];
  let paragraph = [];
  let labeled = false;
  const flushItems = () => {
    if (!items.length) return;
    if (!labeled && label) parts.push(`<p data-nesti-label="true" style="margin:10px 0 14px;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${t.leaf};font-family:${BODY};">${escapeHtml(label)}</p>`);
    labeled = true;
    parts.push(`<table data-nesti-cards="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">${items.map((item, index) => cardHtml(t, item, index, numbered)).join('')}</table>`);
    items = [];
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    parts.push(paragraphHtml(t, escapeHtml(paragraph.join(' '))));
    paragraph = [];
  };
  String(body || '').split('\n').forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || /^-\s*:?\s*$/.test(trimmed)) {
      flushItems();
      flushParagraph();
      return;
    }
    if (/^[-\u2022*]\s+/.test(trimmed)) {
      flushParagraph();
      const item = escapeHtml(trimmed.replace(/^[-\u2022*]\s+/, ''));
      if (item) items.push(item);
      return;
    }
    flushItems();
    paragraph.push(trimmed);
  });
  flushItems();
  flushParagraph();
  return parts.join('');
}

export async function activeAnnualPercent() {
  if (CampaignPromotion.db?.readyState !== 1) return 20;
  const row = await CampaignPromotion.findOne({ key: 'annual', active: true }).lean();
  const percent = Number(row?.annual_percent_off);
  if (!row || !Number.isFinite(percent) || percent === 20) return 20;
  const now = Date.now();
  if (row.starts_at && new Date(row.starts_at).getTime() > now) return 20;
  if (row.ends_at && new Date(row.ends_at).getTime() < now) return 20;
  return percent;
}

function planFeatureRows(t, features) {
  return (features || []).map((feature) => `<tr><td style="padding:4px 0;font-size:12px;line-height:1.45;color:${t.body};font-family:${BODY};">${iconMark(t, 'check')}&nbsp;${escapeHtml(feature)}</td></tr>`).join('');
}

export function renderPlanCardHtml(t, plan, { period = 'month', dateLabel = '', dateValue = '' } = {}) {
  if (!plan) return '';
  const price = period === 'year' ? plan.annual : plan.monthly;
  const term = period === 'year' ? 'USD / year, billed annually' : 'USD / month';
  const features = planFeatureRows(t, plan.features);
  return `<table data-nesti-plan-card="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0 8px;border:${plan.featured ? `2px solid ${t.primary}` : `1px solid ${t.border}`};border-radius:20px;background:${plan.featured ? t.tint : '#FFFFFF'};">
    <tr><td style="padding:20px 18px 18px;font-family:${BODY};">
      ${plan.badge ? `<div style="display:inline-block;margin-bottom:8px;padding:3px 9px;border-radius:999px;background:${plan.featured ? t.primary : '#FFFFFF'};color:${plan.featured ? '#FFFFFF' : t.primary};font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">${escapeHtml(plan.badge)}</div>` : ''}
      <div style="font-size:14px;font-weight:700;color:${t.primary};">${escapeHtml(plan.name)}</div>
      <div style="margin-top:10px;font-size:28px;font-weight:700;color:${t.forest};line-height:1.1;">${escapeHtml(price)}</div>
      <div style="margin-top:4px;font-size:12px;color:${t.muted};">${term}</div>
      <div style="margin-top:10px;font-size:13px;font-weight:700;color:${t.primary};">${escapeHtml(plan.tagline)}</div>
      <div style="margin-top:8px;font-size:13px;line-height:1.5;color:${t.body};">${escapeHtml(plan.description)}</div>
      ${dateLabel && dateValue ? `<div style="margin-top:10px;font-size:12px;color:${t.body};"><strong>${escapeHtml(dateLabel)}:</strong> ${escapeHtml(dateValue)}</div>` : ''}
      ${features ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;border-top:1px solid ${t.border};padding-top:8px;">${features}</table>` : ''}
    </td></tr>
  </table>`;
}

function planCards(t, campaign, percent = 20) {
  const plans = planCardsForAudience(campaign.audience);
  const width = Math.floor(100 / Math.max(plans.length, 1));
  const cells = plans.map((plan, index) => {
    const picked = plan.id === campaign.recommended;
    const gap = index === 0 ? '0 5px 0 0' : index === plans.length - 1 ? '0 0 0 5px' : '0 3px';
    const features = planFeatureRows(t, plan.features);
    const badge = picked ? 'Your plan' : plan.badge;
    return `<td class="nx-plan" width="${width}%" valign="top" style="width:${width}%;vertical-align:top;padding:${gap};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:${picked || plan.featured ? `2px solid ${t.primary}` : `1px solid ${t.border}`};border-radius:16px;background:${picked || plan.featured ? t.tint : '#FFFFFF'};">
        <tr><td style="padding:16px 14px 18px;font-family:${BODY};">
          ${badge ? `<div style="display:inline-block;margin-bottom:8px;padding:3px 9px;border-radius:999px;background:${t.primary};color:#FFFFFF;font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">${escapeHtml(badge)}</div>` : ''}
          <div style="font-size:15px;font-weight:700;color:${t.ink};">${escapeHtml(plan.name)}</div>
          <div style="margin-top:8px;font-size:22px;font-weight:700;color:${t.forest};line-height:1.1;">${escapeHtml(plan.monthly)}</div>
          <div style="margin-top:2px;font-size:11px;color:${t.muted};">USD / month</div>
          <div style="margin-top:8px;font-size:12px;color:${t.body};"><strong>${escapeHtml(plan.annual)}</strong> USD / year, billed annually</div>
          <div style="margin-top:8px;font-size:12px;font-weight:700;color:${t.primary};">${escapeHtml(plan.tagline)}</div>
          ${features ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px;border-top:1px solid ${t.border};padding-top:6px;">${features}</table>` : ''}
        </td></tr>
      </table>
    </td>`;
  }).join('');
  const offer = percent === 20
    ? 'Save 20% with annual billing. The annual price renews at the same amount.'
    : `Save 20% with annual billing is the catalog rate. The active promotion is ${percent}% off while it is running, and that price renews for the term you start.`;
  return `<p data-nesti-offer="true" style="margin:26px 0 14px;font-size:14px;font-weight:600;line-height:1.55;color:${t.forest};font-family:${BODY};">${offer}</p>
    <table data-nesti-plans="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 8px;"><tr>${cells}</tr></table>`;
}

/** Full plan lineup for one audience, reused by trial win-back emails. */
export function renderPlanLineupHtml(t, audience, percent = 20, recommended = '') {
  return planCards(t, { audience, recommended }, percent);
}

export function planLineupText(audience) {
  return planCardsForAudience(audience)
    .map((plan) => `${plan.name} · ${plan.monthly} USD / month · ${plan.annual} USD / year\n${plan.features.join('\n')}`)
    .join('\n\n');
}

function founderIntro(t, portrait) {
  return `<table data-nesti-founder="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid ${t.border};border-radius:16px;background:${t.surface};">
    <tr><td width="92" style="width:92px;padding:18px 0 18px 18px;"><img src="${portrait}" alt="Ravinna Raveenthiran" width="72" height="72" style="display:block;width:72px;height:72px;border-radius:36px;object-fit:cover;object-position:center 30%;border:2px solid #FFFFFF;"/></td>
    <td style="padding:18px 20px;font-family:${BODY};"><div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:${t.leaf};">A note from our founder</div><div style="margin-top:6px;font-family:${HEADING};font-size:18px;font-weight:700;color:${t.forest};">Ravinna Raveenthiran</div><div style="margin-top:2px;font-size:13px;color:${t.muted};">Founder &amp; CEO, Nesti</div></td></tr>
  </table>`;
}

function founderSignoff(t) {
  const portrait = assetUrl('/images/ravinna-report.jpg');
  return `<table data-nesti-signoff="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:26px 0 4px;border-top:1px solid ${t.border};"><tr>
    <td width="68" valign="middle" style="width:68px;padding:22px 0 0;vertical-align:middle;"><img src="${portrait}" alt="Ravinna Raveenthiran" width="56" height="56" style="display:block;width:56px;height:56px;border-radius:28px;object-fit:cover;object-position:center 30%;border:2px solid ${t.mint};"/></td>
    <td valign="middle" style="padding:22px 0 0 4px;vertical-align:middle;font-family:${BODY};font-size:${TEXT_SIZE}px;line-height:1.5;color:${t.body};">Warmly,<br/><span style="font-family:${HEADING};font-size:17px;font-weight:700;color:${t.forest};">Ravinna Raveenthiran</span><br/><span style="font-size:13px;color:${t.muted};">Founder &amp; CEO, Nesti</span></td>
  </tr></table>`;
}

function brandLockup(t) {
  const logo = assetUrl('/logo/logo.png');
  return `<table role="presentation" cellpadding="0" cellspacing="0"><tr>
    <td width="32" style="width:32px;vertical-align:middle;font-size:0;line-height:0;"><img src="${logo}" alt="Nesti AI" width="32" height="32" style="display:block;width:32px;height:32px;border-radius:8px;border:0;"/></td>
    <td style="padding-left:10px;vertical-align:middle;font-family:${TYPE};">
      <div style="font-size:16px;font-weight:700;letter-spacing:-0.03em;line-height:1;color:${t.forest};">Nesti AI</div>
      <div style="margin-top:3px;font-size:12px;font-weight:500;line-height:1.2;color:${t.muted};">Real Estate Intelligence</div>
    </td>
  </tr></table>`;
}

function raviNote(t) {
  const portrait = assetUrl('/ravi/hello.webp');
  return `<table data-nesti-ravi="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;border:1px solid ${t.border};border-radius:20px;background-color:${t.tint};">
    <tr>
      <td class="nx-ravi-art" width="120" valign="middle" style="width:120px;padding:12px 4px 12px 12px;vertical-align:middle;">
        <div style="width:96px;height:96px;border-radius:18px;background-color:#FFFFFF;line-height:0;font-size:0;">
          <img src="${portrait}" alt="RAVI" width="96" height="96" style="display:block;width:96px;height:96px;border:0;border-radius:18px;"/>
        </div>
      </td>
      <td class="nx-ravi-copy" valign="middle" style="padding:14px 18px 14px 10px;vertical-align:middle;font-family:${TYPE};">
        <div style="font-size:10px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${t.leaf};">From your assistant</div>
        <div style="margin-top:4px;font-size:18px;font-weight:700;letter-spacing:-0.03em;line-height:1.1;color:${t.forest};">RAVI</div>
        <div style="margin-top:6px;max-width:420px;font-size:14px;line-height:1.55;color:${t.body};">I put this note together so the next step is easy to see.</div>
      </td>
    </tr>
  </table>`;
}

function shell(t, { title, preheader, innerHtml, footerHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="anonymous"/>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet"/>
<title>${title}</title>
<style>
@media (max-width:620px){
.nx-pad{padding-left:22px !important;padding-right:22px !important;}
.nx-title{font-size:22px !important;}
.nx-plan{display:block !important;width:100% !important;padding:0 0 10px !important;}
.nx-btn{display:block !important;padding:0 0 10px !important;}
.nx-btn a{display:block !important;text-align:center !important;}
.nx-foot-brand,.nx-foot-col{display:block !important;width:100% !important;padding:0 0 20px !important;}
.nx-foot-meta{display:block !important;width:100% !important;text-align:left !important;padding-top:8px !important;}
.nx-ravi-art,.nx-ravi-copy{display:block !important;width:100% !important;}
.nx-ravi-art{padding:18px 18px 0 !important;text-align:center !important;}
.nx-ravi-art img{margin:0 auto !important;}
.nx-ravi-copy{padding:12px 22px 24px !important;}
}
</style>
</head>
<body style="margin:0;padding:0;background-color:${t.page};font-family:${BODY};">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>` : ''}
<table data-nesti-page="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${t.page}" style="width:100%;background-color:${t.page};">
  <tr><td style="padding:0;">
    <table data-nesti-frame="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;background:#FFFFFF;">
      <tr><td data-nesti-header="true" class="nx-pad" bgcolor="#FFFFFF" style="background-color:#FFFFFF;padding:14px 40px;border-bottom:1px solid ${t.border};">
        ${brandLockup(t)}
      </td></tr>
      <tr><td class="nx-pad" bgcolor="#FFFFFF" style="background-color:#FFFFFF;padding:22px 40px 0;">
        <div data-nesti-title="true" class="nx-title" style="max-width:680px;font-family:${TYPE};font-size:${TITLE_SIZE}px;font-weight:700;letter-spacing:-0.035em;line-height:1.2;color:${t.forest};">${title}</div>
        <div style="margin-top:12px;width:32px;height:2px;border-radius:2px;background-color:${t.primary};font-size:0;line-height:2px;">&nbsp;</div>
      </td></tr>
      <tr><td data-nesti-content="true" class="nx-pad" style="padding:20px 40px 32px;font-family:${TYPE};color:${t.ink};">
        ${innerHtml}
      </td></tr>
      <tr><td style="padding:0;background-color:#F7FBF8;border-top:1px solid ${t.border};">
        ${footerHtml}
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

function footer(t, unsub, prefs = '') {
  const address = String(process.env.NESTI_POSTAL_ADDRESS || '').trim();
  const logo = assetUrl('/logo/logo.png');
  const year = new Date().getFullYear();
  const linkStyle = `color:${t.body};text-decoration:none;font-size:13px;font-weight:500;line-height:1.4;`;
  const item = (label, href) => `<a href="${href}" style="${linkStyle}">${label}</a>`;
  const column = (title, rows) => `<td class="nx-foot-col" width="132" valign="top" style="width:132px;vertical-align:top;padding:0 0 0 8px;font-family:${BODY};">
    <div style="margin:0 0 12px;font-size:10px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${t.leaf};">${title}</div>
    <table role="presentation" cellpadding="0" cellspacing="0">${rows.filter(Boolean).map((row) => `<tr><td style="padding:0 0 9px;">${row}</td></tr>`).join('')}</table>
  </td>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
    <tr><td class="nx-pad" style="padding:36px 48px 8px;font-family:${BODY};">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td class="nx-foot-brand" width="280" valign="top" style="width:280px;vertical-align:top;padding:0 36px 20px 0;">
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>
            <td width="32" style="width:32px;vertical-align:middle;font-size:0;line-height:0;"><img src="${logo}" alt="" width="32" height="32" style="display:block;width:32px;height:32px;border-radius:8px;border:0;"/></td>
            <td style="padding-left:10px;vertical-align:middle;">
              <div style="font-family:${HEADING};font-size:16px;font-weight:700;letter-spacing:-0.03em;line-height:1;color:${t.forest};">Nesti AI</div>
              <div style="margin-top:4px;font-size:10px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${t.leaf};">Real Estate Intelligence</div>
            </td>
          </tr></table>
          <p style="margin:14px 0 0;max-width:260px;font-size:13px;line-height:1.65;color:${t.muted};">AI for buyers, sellers, and the professionals who serve them.</p>
        </td>
        ${column('Product', [item('Pricing', siteUrl('/pricing')), item('How it works', siteUrl('/how-it-works')), item('nesti.ca', siteUrl('/'))])}
        ${column('Company', [item('About', siteUrl('/about')), item('Contact', siteUrl('/contact'))])}
        ${column('Legal', [item('Privacy', siteUrl('/privacy-policy')), item('Terms', siteUrl('/terms-of-use')), unsub ? item('Unsubscribe', unsub) : '', prefs ? item('Manage preferences', prefs) : ''])}
      </tr></table>
    </td></tr>
    <tr><td class="nx-pad" style="padding:8px 48px 28px;font-family:${BODY};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${t.border};"><tr>
        <td style="padding-top:16px;font-size:12px;line-height:1.6;color:${t.muted};">&copy; ${year} Nesti AI. All rights reserved.</td>
        <td class="nx-foot-meta" align="right" style="padding-top:16px;text-align:right;font-size:12px;line-height:1.6;color:${t.muted};">You are receiving this because you asked about Nesti or joined a Nesti list.${address ? `<br/>${escapeHtml(address)}` : ''}</td>
      </tr></table>
    </td></tr>
  </table>`;
}

function applyName(body, name) {
  return String(body || '').replaceAll('{{name}}', name);
}

export async function publishedContent(campaign, step, variant = 'a') {
  const defaults = defaultCampaignContent(campaign, step, variant);
  if (CampaignTemplate.db?.readyState !== 1) return { ...defaults, style: { ...EMAIL_STYLE_DEFAULTS } };
  const find = async (version) => {
    const query = { step_id: step.id, variant: version, status: 'published' };
    return await CampaignTemplate.findOne({ ...query, campaign_key: campaign.key }).sort({ revision: -1 }).lean()
      || (campaign.base_key ? await CampaignTemplate.findOne({ ...query, campaign_key: campaign.base_key }).sort({ revision: -1 }).lean() : null);
  };
  const saved = step.id === 'd1'
    ? await find(variant)
    : (variant === 'b' ? await find('b') : null) || await find('');
  if (!saved) return { ...defaults, style: { ...EMAIL_STYLE_DEFAULTS } };
  return {
    subject: saved.subject || defaults.subject,
    preheader: saved.preheader || defaults.preheader,
    body: saved.body || defaults.body,
    cta: saved.cta || defaults.cta,
    style: normalizeEmailStyle(saved.style),
  };
}

export function renderCampaignEmail(campaign, step, person, variant = 'a', options = {}) {
  const content = options.content || defaultCampaignContent(campaign, step, variant);
  const t = themeFor(content.style);
  t.embedIcons = !options.preview;
  const name = greetingName(person.first_name);
  const annual = step.theme === 'annual' || step.theme === 'compare' || step.theme === 'value';
  const member = Boolean(person.user_id);
  const explore = !member && campaign.page && ['opener', 'ravi', 'matches', 'premium'].includes(step.theme);
  const paidPath = member ? memberPath(campaign, { annual: step.theme === 'annual' }) : explore ? campaign.page : signupPath(campaign, { annual: step.theme === 'annual' });
  const freePath = member ? memberPath(campaign, { free: true }) : signupPath(campaign, { free: true });
  const freeLabel = member ? 'Open my dashboard' : 'Create a free account';
  const preview = Boolean(options.preview);
  const enrollmentId = person.campaign_key && person._id ? String(person._id) : '';
  const href = (path, link) => (preview ? '#' : clickUrl({
    campaign_id: campaign.key,
    step_id: step.id,
    variant,
    link,
    ...(enrollmentId ? { enrollment_id: enrollmentId } : { email: person.email }),
    ...(Number(person.enrollment_cycle) > 0 ? { cycle: Number(person.enrollment_cycle) } : {}),
  }, path));
  const paid = href(paidPath, 'paid');
  const free = href(freePath, 'free');
  const freeCta = campaign.audience === 'client' && step.id === 'd17';
  const ctaLink = freeCta ? free : paid;
  const founder = step.theme === 'founder';
  const portrait = founder ? assetUrl('/images/ravinna-report.jpg') : '';
  const body = applyName(content.body, name);
  const numbered = step.theme === 'trial';
  const cards = annual ? planCards(t, campaign, Number(options.annualPercent) || 20) : '';
  const reassurance = campaign.audience === 'client'
    ? 'Prices are in USD. Monthly memberships can be cancelled from your billing page.'
    : 'Prices are in USD. Monthly memberships can be cancelled from Settings.';
  const primaryButton = `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="${t.primary}" style="border-radius:999px;background-color:${t.primary};background-image:linear-gradient(180deg,${t.top} 0%,${t.primary} 100%);box-shadow:0 10px 22px -12px rgba(${t.glow},0.75);"><a data-nesti-cta="true" href="${ctaLink}" style="display:inline-block;padding:16px 32px;border-radius:999px;font-family:${BODY};font-size:15px;font-weight:600;line-height:1.2;color:#FFFFFF !important;text-decoration:none;">${escapeHtml(content.cta)}</a></td></tr></table>`;
  const freeButton = freeCta ? '' : `<a href="${free}" style="display:inline-block;padding:14px 26px;border-radius:999px;border:1.5px solid ${t.mint};background-color:#FFFFFF;font-family:${BODY};font-size:15px;font-weight:600;line-height:1.2;color:${t.deep};text-decoration:none;">${freeLabel}</a>`;
  const note = freeCta ? 'No payment needed to get started.' : `Prefer to look around first? Start free and upgrade any time. ${reassurance}`;
  const button = `<table data-nesti-cta-row="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 4px;border:1px solid ${t.border};border-radius:20px;background-color:${t.tint};">
    <tr><td align="center" style="padding:24px 24px 22px;text-align:center;font-family:${BODY};">
      <div style="margin:0 0 14px;font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${t.leaf};">Next step</div>
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr>
        <td class="nx-btn" valign="middle" style="padding:0 6px 10px;vertical-align:middle;">${primaryButton}</td>
        ${freeButton ? `<td class="nx-btn" valign="middle" style="padding:0 6px 10px;vertical-align:middle;">${freeButton}</td>` : ''}
      </tr></table>
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:6px auto 0;"><tr>
        <td valign="top" style="padding:2px 8px 0 0;vertical-align:top;">${iconMark(t, 'check')}</td>
        <td align="left" style="font-size:12.5px;line-height:1.6;color:${t.muted};text-align:left;">${note}</td>
      </tr></table>
    </td></tr>
  </table>`;
  const unsub = preview ? '#' : unsubscribeUrlFor(person.email);
  const prefs = preview ? '#' : preferencesUrlFor(person.email);
  const visualUrl = normalizeImageUrl(content.style?.image_url);
  const visual = visualUrl ? `<table data-nesti-visual="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;"><tr><td><img src="${escapeHtml(visualUrl.startsWith('/') ? assetUrl(visualUrl) : visualUrl)}" alt="" width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0;border-radius:18px;"/></td></tr></table>` : '';
  const innerHtml = `${portrait ? founderIntro(t, portrait) : ''}${visual}${raviNote(t)}${bodyHtml(t, body, campaignLabel(step), numbered)}${cards}${button}${founder ? founderSignoff(t) : ''}`;
  const html = shell(t, {
    title: escapeHtml(content.subject),
    preheader: escapeHtml(applyName(String(content.preheader || '').trim(), name) || campaignPreheader(body)),
    innerHtml,
    footerHtml: footer(t, unsub, prefs),
  });
  const text = `${content.subject}\n\n${body}\n\n${content.cta}: ${ctaLink}${freeCta ? '' : `\n${freeLabel}: ${free}`}\nManage preferences: ${prefs}\nUnsubscribe: ${unsub}`;
  return { subject: content.subject, html, text, paid, free };
}
export function renderBrandedContentEmail({ subject = '', preheader = '', body = '', cta = '', style = null, ctaHref = '', email = '', firstName = '', preview = false, label = '', extraHtml = '', extraText = '' } = {}) {
  const t = themeFor(style);
  t.embedIcons = !preview;
  const name = greetingName(firstName);
  const bodyText = applyName(String(body || ''), name);
  const primaryButton = `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="${t.primary}" style="border-radius:999px;background-color:${t.primary};background-image:linear-gradient(180deg,${t.top} 0%,${t.primary} 100%);box-shadow:0 10px 22px -12px rgba(${t.glow},0.75);"><a data-nesti-cta="true" href="${ctaHref}" style="display:inline-block;padding:16px 32px;border-radius:999px;font-family:${BODY};font-size:15px;font-weight:600;line-height:1.2;color:#FFFFFF !important;text-decoration:none;">${escapeHtml(cta)}</a></td></tr></table>`;
  const button = ctaHref ? `<table data-nesti-cta-row="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 4px;border:1px solid ${t.border};border-radius:20px;background-color:${t.tint};">
    <tr><td align="center" style="padding:24px 24px 22px;text-align:center;font-family:${BODY};">
      <div style="margin:0 0 14px;font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${t.leaf};">Next step</div>
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr>
        <td class="nx-btn" valign="middle" style="padding:0 6px 10px;vertical-align:middle;">${primaryButton}</td>
      </tr></table>
    </td></tr>
  </table>` : '';
  const unsub = preview ? '#' : unsubscribeUrlFor(email);
  const prefs = preview ? '#' : preferencesUrlFor(email);
  const visualUrl = normalizeImageUrl(style?.image_url);
  const visual = visualUrl ? `<table data-nesti-visual="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;"><tr><td><img src="${escapeHtml(visualUrl.startsWith('/') ? assetUrl(visualUrl) : visualUrl)}" alt="" width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0;border-radius:18px;"/></td></tr></table>` : '';
  const innerHtml = `${visual}${raviNote(t)}${bodyHtml(t, bodyText, label, false)}${extraHtml || ''}${button}${founderSignoff(t)}`;
  const html = shell(t, {
    title: escapeHtml(applyName(String(subject || ''), name)),
    preheader: escapeHtml(applyName(String(preheader || '').trim(), name) || campaignPreheader(bodyText)),
    innerHtml,
    footerHtml: footer(t, unsub, prefs),
  });
  const text = `${subject}\n\n${bodyText}${extraText ? `\n\n${extraText}` : ''}\n\n${cta}: ${ctaHref}\nManage preferences: ${prefs}\nUnsubscribe: ${unsub}`;
  return { subject, html, text };
}
