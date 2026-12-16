import { BILLING_PLANS } from '../billing/plans.js';
import { CLIENT_PLANS } from '../client/plans.js';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';
import { clickUrl, unsubscribeUrlFor } from './campaignCore.js';
import { campaignLabel, campaignPreheader, defaultCampaignContent } from './campaignCopy.js';
import { greetingName } from './contactName.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import CampaignPromotion from '../../models/CampaignPromotion.js';

const KICKERS = {
  agent: 'Nesti for realtors',
  mortgage_broker: 'Nesti for mortgage brokers',
  lawyer: 'Nesti for real estate lawyers',
  client: 'Nesti for home buyers',
};

const C = {
  forest: '#134C21',
  deep: '#0F3D1A',
  accent: '#0a6b3a',
  leaf: '#2E8B4E',
  mint: '#BFE3C9',
  page: '#F2F6F3',
  surface: '#F7FAF8',
  border: '#DCE7DF',
  ink: '#1E2B23',
  body: '#33443A',
  muted: '#647569',
};

const FONT = "'Segoe UI',Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";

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

function signupPath(campaign, { annual = false, free = false } = {}) {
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

function memberPath(campaign, { annual = false, free = false } = {}) {
  const period = annual ? 'year' : 'month';
  if (campaign.audience === 'client') {
    return free ? '/client-dashboard' : `/client-dashboard/billing?tier=${campaign.recommended}&billing_period=${period}&checkout=1`;
  }
  return free ? '/dashboard' : `/checkout?plan=${campaign.recommended}&billing_period=${period}`;
}

function paragraphHtml(text) {
  return `<p style="margin:0 0 16px;font-size:15px;line-height:1.7;color:${C.body};font-family:${FONT};">${text}</p>`;
}

function cardHtml(item, index, numbered) {
  const splitAt = item.indexOf(': ');
  const title = splitAt > 0 ? item.slice(0, splitAt) : '';
  const detail = splitAt > 0 ? item.slice(splitAt + 2) : item;
  const marker = numbered
    ? `<td width="44" valign="top" style="width:44px;padding:16px 0 16px 16px;vertical-align:top;"><div style="width:28px;height:28px;line-height:28px;border-radius:14px;background:${C.forest};color:#FFFFFF;text-align:center;font-size:13px;font-weight:700;font-family:${FONT};">${index + 1}</div></td>`
    : `<td width="4" style="width:4px;background:${C.leaf};border-radius:12px 0 0 12px;font-size:0;line-height:0;">&nbsp;</td>`;
  return `<tr><td style="padding:0 0 10px;">
      <table data-nesti-card="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.border};border-radius:12px;background:${C.surface};">
        <tr>${marker}<td style="padding:15px 18px;font-family:${FONT};">
          ${title ? `<div data-nesti-card-title="true" style="font-size:15px;font-weight:700;line-height:1.4;color:${C.forest};">${title}</div>` : ''}
          ${detail ? `<div data-nesti-card-detail="true" style="margin-top:${title ? '4px' : '0'};font-size:14px;line-height:1.6;color:${C.body};">${detail}</div>` : ''}
        </td></tr>
      </table>
    </td></tr>`;
}

function bodyHtml(body, label, numbered) {
  const parts = [];
  let items = [];
  let paragraph = [];
  let labeled = false;
  const flushItems = () => {
    if (!items.length) return;
    if (!labeled && label) parts.push(`<p data-nesti-label="true" style="margin:8px 0 12px;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${C.leaf};font-family:${FONT};">${escapeHtml(label)}</p>`);
    labeled = true;
    parts.push(`<table data-nesti-cards="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">${items.map((item, index) => cardHtml(item, index, numbered)).join('')}</table>`);
    items = [];
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    parts.push(paragraphHtml(escapeHtml(paragraph.join(' '))));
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

function planCards(campaign, percent = 20) {
  const plans = campaign.audience === 'client' ? Object.values(CLIENT_PLANS) : Object.values(BILLING_PLANS);
  const width = Math.floor(100 / Math.max(plans.length, 1));
  const cells = plans.map((plan, index) => {
    const key = plan.tier || plan.plan_key;
    const picked = key === campaign.recommended || String(plan.plan_key || '').includes(campaign.recommended);
    const gap = index === 0 ? '0 5px 0 0' : index === plans.length - 1 ? '0 0 0 5px' : '0 3px';
    const list = (plan.features && plan.features.length ? plan.features : PRO_FEATURES[plan.plan_key] || []).slice(0, 4);
    const features = list.map((feature) => `<tr><td style="padding:3px 0;font-size:12px;line-height:1.45;color:${C.body};font-family:${FONT};"><span style="color:${C.leaf};font-weight:700;">&#10003;</span>&nbsp;${escapeHtml(feature)}</td></tr>`).join('');
    return `<td class="nx-plan" width="${width}%" valign="top" style="width:${width}%;vertical-align:top;padding:${gap};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:${picked ? `2px solid ${C.forest}` : `1px solid ${C.border}`};border-radius:14px;background:${picked ? '#F1F8F3' : '#FFFFFF'};">
        <tr><td style="padding:14px 12px 16px;font-family:${FONT};">
          ${picked ? `<div style="display:inline-block;margin-bottom:8px;padding:3px 9px;border-radius:999px;background:${C.forest};color:#FFFFFF;font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Recommended</div>` : ''}
          <div style="font-size:15px;font-weight:700;color:${C.ink};">${escapeHtml(plan.name)}</div>
          <div style="margin-top:8px;font-size:22px;font-weight:700;color:${C.forest};line-height:1.1;">${plan.display_amount || money(plan.amount)}</div>
          <div style="margin-top:2px;font-size:11px;color:${C.muted};">USD per month</div>
          <div style="margin-top:8px;font-size:12px;color:${C.body};"><strong>${percent === 20 || !Number.isFinite(Number(plan.amount)) ? plan.annual_display_amount || money(plan.annual_amount) : money(Math.round(Number(plan.amount) * 12 * (100 - percent) / 100))}</strong> USD billed yearly</div>
          ${features ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px;border-top:1px solid ${C.border};padding-top:6px;">${features}</table>` : ''}
        </td></tr>
      </table>
    </td>`;
  }).join('');
  const offer = percent === 20
    ? 'Save 20% with annual billing. The annual price renews at the same amount.'
    : `Save 20% with annual billing is the catalog rate. The active promotion is ${percent}% off while it is running, and that price renews for the term you start.`;
  return `<p data-nesti-offer="true" style="margin:24px 0 12px;font-size:14px;font-weight:600;line-height:1.55;color:${C.forest};font-family:${FONT};">${offer}</p>
    <table data-nesti-plans="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 8px;"><tr>${cells}</tr></table>`;
}

function founderIntro(portrait) {
  return `<table data-nesti-founder="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;border:1px solid ${C.border};border-radius:14px;background:${C.surface};">
    <tr><td width="88" style="width:88px;padding:16px 0 16px 16px;"><img src="${portrait}" alt="Ravinna Raveenthiran" width="72" height="72" style="display:block;width:72px;height:72px;border-radius:36px;object-fit:cover;object-position:center 30%;border:2px solid #FFFFFF;"/></td>
    <td style="padding:16px 18px;font-family:${FONT};"><div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:${C.leaf};">A note from our founder</div><div style="margin-top:6px;font-family:${SERIF};font-size:18px;font-weight:700;color:${C.forest};">Ravinna Raveenthiran</div><div style="margin-top:2px;font-size:13px;color:${C.muted};">Founder &amp; CEO, Nesti</div></td></tr>
  </table>`;
}

function founderSignoff() {
  return `<table data-nesti-signoff="true" role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 4px;"><tr><td style="font-family:${FONT};font-size:15px;line-height:1.6;color:${C.body};">Warmly,<br/><span style="font-family:${SERIF};font-size:17px;font-weight:700;color:${C.forest};">Ravinna Raveenthiran</span><br/><span style="font-size:13px;color:${C.muted};">Founder &amp; CEO, Nesti</span></td></tr></table>`;
}

function shell({ kicker, title, dayLabel, preheader, innerHtml, footerHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/>
<title>${title}</title>
<style>
@media (max-width:620px){
.nx-pad{padding-left:22px !important;padding-right:22px !important;}
.nx-title{font-size:22px !important;}
.nx-plan{display:block !important;width:100% !important;padding:0 0 10px !important;}
}
</style>
</head>
<body style="margin:0;padding:0;background-color:${C.page};">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>` : ''}
<table data-nesti-page="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${C.page}" style="background-color:${C.page};">
  <tr><td align="center" style="padding:28px 12px 36px;">
    <table data-nesti-frame="true" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;border:1px solid ${C.border};border-radius:18px;overflow:hidden;">
      <tr><td class="nx-pad" bgcolor="${C.forest}" style="background-color:${C.forest};background-image:linear-gradient(135deg,${C.forest} 0%,${C.deep} 100%);padding:26px 32px 30px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td width="40" style="width:40px;vertical-align:middle;"><div style="width:36px;height:36px;line-height:36px;border-radius:10px;background:#FFFFFF;text-align:center;font-family:${SERIF};font-size:20px;font-weight:700;color:${C.forest};">N</div></td>
            <td style="vertical-align:middle;padding-left:12px;font-family:${FONT};font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${C.mint};">${kicker}</td>
            <td align="right" style="vertical-align:middle;font-family:${FONT};"><span style="display:inline-block;padding:4px 10px;border-radius:999px;border:1px solid rgba(255,255,255,0.35);font-size:11px;font-weight:600;color:#FFFFFF;white-space:nowrap;">${dayLabel}</span></td>
          </tr>
        </table>
        <div data-nesti-title="true" class="nx-title" style="margin-top:20px;font-family:${SERIF};font-size:25px;font-weight:700;line-height:1.3;color:#FFFFFF;">${title}</div>
      </td></tr>
      <tr><td style="height:4px;line-height:4px;font-size:0;background-color:${C.accent};background-image:linear-gradient(90deg,${C.accent} 0%,#7FCB94 100%);">&nbsp;</td></tr>
      <tr><td data-nesti-content="true" class="nx-pad" style="padding:32px 32px 30px;font-family:${FONT};color:${C.ink};">
        ${innerHtml}
      </td></tr>
      <tr><td class="nx-pad" style="padding:22px 32px 26px;background:${C.surface};border-top:1px solid ${C.border};">
        ${footerHtml}
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

function footer(unsub) {
  const address = String(process.env.NESTI_POSTAL_ADDRESS || '').trim();
  const link = `color:${C.forest};text-decoration:underline;font-weight:600;`;
  return `<p style="margin:0;font-family:${FONT};font-size:13px;line-height:1.6;color:${C.ink};"><strong style="font-family:${SERIF};font-size:15px;color:${C.forest};">Nesti</strong><br/><span style="color:${C.muted};">The real estate workspace for professionals and the clients they serve.</span></p>
    ${address ? `<p style="margin:10px 0 0;font-family:${FONT};font-size:12px;line-height:1.6;color:${C.muted};">${escapeHtml(address)}</p>` : ''}
    <p style="margin:10px 0 0;font-family:${FONT};font-size:12px;line-height:1.6;color:${C.muted};"><a href="${siteUrl('/contact')}" style="${link}">Contact us</a>${unsub ? `&nbsp;&nbsp;&middot;&nbsp;&nbsp;<a href="${unsub}" style="${link}">Unsubscribe</a>` : ''}</p>
    <p style="margin:12px 0 0;font-family:${FONT};font-size:12px;line-height:1.5;color:${C.muted};">You are receiving this email because you asked about Nesti or joined a Nesti list.</p>`;
}

function applyName(body, name) {
  return String(body || '').replaceAll('{{name}}', name);
}

export async function publishedContent(campaign, step, variant = 'a') {
  const defaults = defaultCampaignContent(campaign, step, variant);
  if (CampaignTemplate.db?.readyState !== 1) return defaults;
  const saved = await CampaignTemplate.findOne({
    campaign_key: campaign.key,
    step_id: step.id,
    variant: step.id === 'd1' ? variant : '',
    status: 'published',
  }).sort({ revision: -1 }).lean();
  if (!saved) return defaults;
  return {
    subject: saved.subject || defaults.subject,
    preheader: saved.preheader || defaults.preheader,
    body: saved.body || defaults.body,
    cta: saved.cta || defaults.cta,
  };
}

export function renderCampaignEmail(campaign, step, person, variant = 'a', options = {}) {
  const content = options.content || defaultCampaignContent(campaign, step, variant);
  const name = greetingName(person.first_name);
  const annual = step.theme === 'annual' || step.theme === 'compare' || step.theme === 'value';
  const member = Boolean(person.user_id);
  const paidPath = member ? memberPath(campaign, { annual: step.theme === 'annual' }) : signupPath(campaign, { annual: step.theme === 'annual' });
  const freePath = member ? memberPath(campaign, { free: true }) : signupPath(campaign, { free: true });
  const freeLabel = member ? 'Open my dashboard' : 'Create a free account';
  const preview = Boolean(options.preview);
  const href = (path) => (preview ? '#' : clickUrl({
    campaign_id: campaign.key,
    step_id: step.id,
    variant,
    email: person.email,
  }, path));
  const paid = href(paidPath);
  const free = href(freePath);
  const freeCta = campaign.audience === 'client' && step.id === 'd17';
  const ctaLink = freeCta ? free : paid;
  const founder = step.theme === 'founder';
  const portrait = founder ? siteUrl('/images/ravinna-report.jpg') : '';
  const body = applyName(content.body, name);
  const numbered = step.theme === 'trial';
  const cards = annual ? planCards(campaign, Number(options.annualPercent) || 20) : '';
  const button = `<table data-nesti-cta-row="true" role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 10px;"><tr><td bgcolor="${C.forest}" style="border-radius:999px;background-color:${C.forest};"><a data-nesti-cta="true" href="${ctaLink}" style="display:inline-block;padding:15px 32px;border-radius:999px;font-family:${FONT};font-size:15px;font-weight:700;line-height:1.2;color:#FFFFFF !important;text-decoration:none;">${escapeHtml(content.cta)}</a></td></tr></table>`;
  const reassurance = campaign.audience === 'client'
    ? 'Prices are in USD. Monthly memberships can be cancelled from your billing page.'
    : 'Prices are in USD. Monthly memberships can be cancelled from Settings.';
  const secondary = freeCta
    ? `<p style="margin:6px 0 0;font-size:13px;line-height:1.6;color:${C.muted};font-family:${FONT};">No payment needed to get started.</p>`
    : `<p style="margin:6px 0 0;font-size:13px;line-height:1.6;color:${C.muted};font-family:${FONT};">Prefer to look around first? <a href="${free}" style="color:${C.forest};font-weight:600;text-decoration:underline;">${freeLabel}</a></p><p style="margin:6px 0 0;font-size:12px;line-height:1.6;color:${C.muted};font-family:${FONT};">${reassurance}</p>`;
  const unsub = preview ? '#' : unsubscribeUrlFor(person.email);
  const innerHtml = `${portrait ? founderIntro(portrait) : ''}${bodyHtml(body, campaignLabel(step), numbered)}${cards}${founder ? founderSignoff() : ''}${button}${secondary}`;
  const html = shell({
    kicker: escapeHtml(KICKERS[campaign.role] || 'Nesti'),
    title: escapeHtml(content.subject),
    dayLabel: `Day ${Number(step.day || 0) + 1} of 21`,
    preheader: escapeHtml(campaignPreheader(body)),
    innerHtml,
    footerHtml: footer(unsub),
  });
  const text = `${content.subject}\n\n${body}\n\n${content.cta}: ${ctaLink}${freeCta ? '' : `\n${freeLabel}: ${free}`}\nUnsubscribe: ${unsub}`;
  return { subject: content.subject, html, text, paid, free };
}
