import { EMAIL_BRAND, EMAIL_FONT, renderBrandedEmailShell } from '../email/emailTheme.js';
import { publicAppOrigin } from '../email/publicAppOrigin.js';
import { landingChatPlanCards } from '../chat/nestiLanding/landingChatConfig.js';

const SALES_TEMPLATES = {
  client: {
    label: 'buying or selling a home',
    kicker: 'Nesti for clients',
    subject: 'Your home plan with Nesti',
    intro: 'Nesti puts a real estate agent, a mortgage broker, and a real estate lawyer around your purchase or sale, with every step in one place.',
    cta: 'Create your Nesti account',
    path: '/sign-up?userType=client',
  },
  investor: {
    label: 'your next investment property',
    kicker: 'Nesti for investors',
    subject: 'The numbers and the team for your next property',
    intro: 'Nesti keeps the numbers, the team, and the closing date for your next property in one place, with an agent, a mortgage broker, and a lawyer on the deal.',
    cta: 'Start your investor account',
    path: '/sign-up?userType=client',
  },
  agent: {
    label: 'your work as a real estate agent',
    kicker: 'Nesti for agents',
    subject: 'Keep every lead moving with Nesti',
    intro: 'Nesti gives agents a chatbot, a storefront, a voice agent, and a pipeline that keep every lead moving while you are with clients.',
    cta: 'Start your agent account',
    path: '/sign-up?userType=professional&role=agent',
  },
  mortgage_broker: {
    label: 'your work as a mortgage broker',
    kicker: 'Nesti for mortgage brokers',
    subject: 'Follow up on every file with Nesti',
    intro: 'Nesti helps mortgage brokers capture applicants, follow up on every file, and stay connected with the agents and lawyers on each deal.',
    cta: 'Start your broker account',
    path: '/sign-up?userType=professional&role=mortgage_broker',
  },
  lawyer: {
    label: 'your real estate law practice',
    kicker: 'Nesti for real estate lawyers',
    subject: 'Bring in more closings with Nesti',
    intro: 'Nesti helps real estate lawyers receive new closings, keep clients informed, and work alongside the agents and brokers on each file.',
    cta: 'Start your lawyer account',
    path: '/sign-up?userType=professional&role=lawyer',
  },
  fallback: {
    label: 'your next step in real estate',
    kicker: 'Nesti',
    subject: 'Your next step with Nesti',
    intro: 'Nesti brings clients and real estate professionals together, with the tools to move every deal forward.',
    cta: 'Join Nesti',
    path: '/sign-up',
  },
};

function text(value) {
  return String(value || '').trim();
}

function escapeHtml(value) {
  return text(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function appBaseUrl() {
  return publicAppOrigin();
}

export function salesTemplateKey(role) {
  const raw = text(role).toLowerCase();
  if (raw.includes('investor')) return 'investor';
  if (raw.includes('lawyer')) return 'lawyer';
  if (raw.includes('broker') || raw.includes('mortgage')) return 'mortgage_broker';
  if (raw.includes('agent') || raw.includes('realtor')) return 'agent';
  if (raw.includes('client') || raw.includes('buyer') || raw.includes('seller')) return 'client';
  return 'fallback';
}

export function salesTemplateFor(role) {
  return SALES_TEMPLATES[salesTemplateKey(role)];
}

const SERVICE_TOPICS = [/chatbot/i, /storefront/i, /voice agent/i, /pipeline/i, /email marketing|ai-generated email/i, /support module/i, /lead inbox/i, /referral/i, /nurture follow/i, /autopilot/i, /performance tracking/i];
const SERVICE_HEADING = /^here(?:'s|’s| is) how nesti can support\b/i;

function liftInlineBullets(line) {
  const trimmed = text(line);
  if (!trimmed || /^[-•*]\s+/.test(trimmed)) return [trimmed];
  const breaks = trimmed.match(/\s-\s/g);
  if (!breaks || breaks.length < 2) return [trimmed];
  const parts = trimmed.split(/\s+-\s+/);
  const head = parts[0].trim().replace(/:\s*$/, '');
  const bullets = parts.slice(1).map((part) => `- ${part.trim()}`).filter((part) => part.length > 2);
  return [head, ...bullets].filter(Boolean);
}

function serviceTopic(value) {
  return SERVICE_TOPICS.find((topic) => topic.test(text(value))) || null;
}

function titledServiceTopics(lines) {
  return lines.flatMap((line) => {
    const trimmed = text(line);
    if (!/^[-•*]\s+/.test(trimmed)) return [];
    const item = trimmed.replace(/^[-•*]\s+/, '');
    if (!/^[^:]{1,40}:\s+\S/.test(item)) return [];
    const topic = serviceTopic(item);
    return topic ? [topic] : [];
  });
}

export function repeatsTitledServiceCard(line, lines) {
  return isDuplicateServiceBlurb(line, titledServiceTopics(lines));
}

function isDuplicateServiceBlurb(line, covered) {
  const trimmed = text(line);
  if (!/^[-•*]\s+/.test(trimmed)) return false;
  const item = trimmed.replace(/^[-•*]\s+/, '');
  if (/^[^:]{1,40}:\s+\S/.test(item)) return false;
  const topic = serviceTopic(item);
  return Boolean(topic && covered.includes(topic));
}

export function normalizeSalesEmailBody(value) {
  const lines = text(value)
    .replace(/\*\*/g, '')
    .replace(/^[ \t]*[•*][ \t]+/gm, '- ')
    .replace(/\s+\n/g, '\n')
    .split('\n')
    .flatMap(liftInlineBullets);
  const covered = titledServiceTopics(lines);
  return lines
    .filter((line) => !SERVICE_HEADING.test(text(line)) && !isDuplicateServiceBlurb(line, covered))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanBody(value) {
  return normalizeSalesEmailBody(value);
}

export function salesPlanCards(role) {
  const key = salesTemplateKey(role);
  const cards = landingChatPlanCards();
  const list = key === 'client' || key === 'investor' || key === 'fallback' ? cards.client : cards.professional;
  return list.map((plan) => ({
    plan_key: text(plan.plan_key),
    name: text(plan.name),
    price: text(plan.price),
    period: text(plan.period) || '/month',
    description: text(plan.description),
    features: Array.isArray(plan.features) ? plan.features.map((item) => text(item)).filter(Boolean).slice(0, 8) : [],
    popular: Boolean(plan.popular),
  })).filter((plan) => plan.name && plan.price);
}

function plansHtml(plans, hint) {
  if (!plans.length) return '';
  const hay = text(hint);
  const named = plans.find((plan) => new RegExp(`\\b${plan.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay));
  const recommended = named?.name || plans.find((plan) => plan.popular)?.name || plans[0]?.name || '';
  const columnWidth = Math.floor(100 / plans.length);
  const cards = plans.map((plan, index) => {
    const picked = plan.name === recommended;
    const features = plan.features.map((feature) => `<tr><td style="padding:3px 0;font-size:12px;line-height:1.4;color:${EMAIL_BRAND.body};font-family:${EMAIL_FONT.body};">• ${escapeHtml(feature)}</td></tr>`).join('');
    const badge = picked
      ? `<div style="margin-top:4px;font-size:10px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;color:#0a6b3a;">Recommended</div>`
      : '';
    const gap = index === 0 ? '0 4px 0 0' : index === plans.length - 1 ? '0 0 0 4px' : '0 2px';
    return `<td width="${columnWidth}%" valign="top" style="width:${columnWidth}%;vertical-align:top;padding:${gap};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${picked ? '#8fd4a4' : EMAIL_BRAND.border};border-radius:12px;background:${picked ? '#f3fbf5' : '#ffffff'};">
        <tr><td style="padding:12px 8px;font-family:${EMAIL_FONT.body};vertical-align:top;">
          <div style="font-size:15px;font-weight:700;color:${EMAIL_BRAND.heading};">${escapeHtml(plan.name)}</div>
          ${badge}
          <div style="margin-top:8px;font-size:18px;font-weight:700;color:#134C21;">${escapeHtml(plan.price)}<span style="display:block;font-size:11px;font-weight:400;color:${EMAIL_BRAND.muted};">per month</span></div>
          ${plan.description ? `<div style="margin-top:8px;font-size:12px;line-height:1.45;color:${EMAIL_BRAND.body};">${escapeHtml(plan.description)}</div>` : ''}
          ${features ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;">${features}</table>` : ''}
        </td></tr>
      </table>
    </td>`;
  }).join('');
  return `<p style="margin:22px 0 4px;font-size:16px;font-weight:700;line-height:1.4;color:${EMAIL_BRAND.heading};font-family:${EMAIL_FONT.body};">Start the subscription that fits your work</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.55;color:${EMAIL_BRAND.body};font-family:${EMAIL_FONT.body};">Pick a plan below and create your account when you are ready. You can change it later.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${cards}</tr></table>`;
}

export function salesBodyHtml(body) {
  return bodyHtml(body);
}

function bodyHtml(body) {
  const parts = [];
  let items = [];
  let paragraph = [];
  let labeledServices = false;
  const flushItems = () => {
    if (!items.length) return;
    const label = labeledServices ? '' : `<p style="margin:18px 0 8px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#5F8A6A;font-family:${EMAIL_FONT.body};">Services</p>`;
    labeledServices = true;
    parts.push(`${label}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 18px;">${items.join('')}</table>`);
    items = [];
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    parts.push(`<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${EMAIL_BRAND.body};font-family:${EMAIL_FONT.body};">${escapeHtml(paragraph.join(' '))}</p>`);
    paragraph = [];
  };
  body.split('\n').forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || /^-\s*:?\s*$/.test(trimmed)) {
      flushItems();
      flushParagraph();
      return;
    }
    if (/^[-•*]\s+/.test(trimmed)) {
      flushParagraph();
      const item = escapeHtml(trimmed.replace(/^[-•*]\s+/, ''));
      const splitAt = item.indexOf(': ');
      const title = splitAt > 0 ? item.slice(0, splitAt) : '';
      const detail = splitAt > 0 ? item.slice(splitAt + 2) : item;
      if (!title && !detail) return;
      items.push(`<tr><td style="padding:0 0 10px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${EMAIL_BRAND.border};border-radius:10px;background:#f8fafc;">
          <tr><td style="padding:14px 16px;font-family:${EMAIL_FONT.body};">
            ${title ? `<div style="font-size:14px;font-weight:700;color:${EMAIL_BRAND.heading};line-height:1.4;">${title}</div>` : ''}
            ${detail ? `<div style="margin-top:${title ? '4px' : '0'};font-size:14px;line-height:1.55;color:${EMAIL_BRAND.body};">${detail}</div>` : ''}
          </td></tr>
        </table>
      </td></tr>`);
      return;
    }
    flushItems();
    paragraph.push(trimmed);
  });
  flushItems();
  flushParagraph();
  return parts.join('');
}

export function renderSalesLeadEmail({ role = '', name = '', subject = '', body = '', unsubscribeUrl = '' } = {}) {
  const key = salesTemplateKey(role);
  const template = SALES_TEMPLATES[key];
  const finalSubject = text(subject) || template.subject;
  const message = cleanBody(body) || `Hi ${text(name) || 'there'},\n\n${template.intro}`;
  const plans = salesPlanCards(role);
  const origin = appBaseUrl();
  const ctaUrl = origin ? `${origin}${template.path}` : '';
  const unsubscribe = text(unsubscribeUrl);
  const reason = `You are receiving this email because you contacted Nesti about ${template.label}.`;
  const planText = plans.map((plan) => [
    `${plan.name} — ${plan.price} per month. ${plan.description}`,
    ...plan.features.map((feature) => `- ${feature}`),
  ].filter(Boolean).join('\n')).join('\n\n');
  const textBody = [
    message,
    planText ? `Start the subscription that fits your work\n\nPick a plan below and create your account when you are ready. You can change it later.\n\n${planText}` : '',
    ctaUrl ? `${template.cta}: ${ctaUrl}` : '',
    'Reply to this email if you want a walkthrough before you join.',
    unsubscribe ? `${reason} Unsubscribe: ${unsubscribe}` : `${reason} Reply to this email to stop these messages.`,
  ].filter(Boolean).join('\n\n');
  const innerHtml = `
    ${bodyHtml(message)}
    ${plansHtml(plans, message)}
    ${ctaUrl ? `<p style="margin:22px 0 0;">
      <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:#0a6b3a;color:#ffffff !important;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:600;font-size:15px;font-family:${EMAIL_FONT.body};">${escapeHtml(template.cta)}</a>
    </p>
    <p style="margin:14px 0 0;font-size:13px;line-height:1.55;color:${EMAIL_BRAND.muted};font-family:${EMAIL_FONT.body};">
      Or open this link: <a href="${escapeHtml(ctaUrl)}" style="color:#0a6b3a;font-weight:600;">${escapeHtml(ctaUrl)}</a>
    </p>` : ''}
    <p style="margin:14px 0 0;font-size:13px;line-height:1.55;color:${EMAIL_BRAND.muted};font-family:${EMAIL_FONT.body};">
      Reply to this email if you want a walkthrough before you join.
    </p>`;
  const footerHtml = `
    <p style="margin:26px 0 0;padding-top:16px;border-top:1px solid ${EMAIL_BRAND.border};font-size:12px;line-height:1.5;color:${EMAIL_BRAND.muted};font-family:${EMAIL_FONT.body};">
      ${escapeHtml(reason)} ${unsubscribe
    ? `<a href="${escapeHtml(unsubscribe)}" style="color:#0a6b3a;">Unsubscribe</a> from these emails.`
    : 'Reply to this email to stop these messages.'}
    </p>`;
  const html = renderBrandedEmailShell({
    kicker: escapeHtml(template.kicker),
    title: escapeHtml(finalSubject),
    innerHtml,
    footerHtml,
    headerFrom: '#0a6b3a',
    headerTo: '#004b25',
    headerBgColor: '#0a6b3a',
    fullWidth: true,
  });
  return { subject: finalSubject, text: textBody, html, template: key };
}
