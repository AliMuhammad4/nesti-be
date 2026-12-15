import crypto from 'crypto';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';

const SECRET = () => process.env.NURTURE_UNSUBSCRIBE_SECRET || process.env.JWT_SECRET || 'nesti-campaign';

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

export function postalFooter({ unsubscribeUrl = '' } = {}) {
  const address = String(process.env.NESTI_POSTAL_ADDRESS || '').trim();
  const addressLine = address ? `${address}<br/>` : '';
  const sender = String(process.env.RESEND_FROM_NAME || 'Nesti').trim();
  const unsub = unsubscribeUrl
    ? `<a href="${unsubscribeUrl}" style="color:#1F5A33;text-decoration:underline;">Unsubscribe</a>`
    : '';
  return `<p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#6B7A6E;">${sender}<br/>${addressLine}<a href="${absoluteAppUrl('/contact')}" style="color:#1F5A33;text-decoration:underline;">nesti.ca/contact</a>${unsub ? `<br/>${unsub}` : ''}</p>`;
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

export function campaignShell({ title, kicker = 'Nesti', innerHtml = '', footerHtml = '', preheader = '' }) {
  const logo = absoluteAppUrl('/logo/logo.png');
  const c = CAMPAIGN_COLORS;
  const hidden = String(preheader || '').trim();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/>
<title>${title}</title>
<style>
p{margin:0 0 16px;}
ul{margin:0 0 16px;padding-left:20px;}
li{margin:0 0 8px;}
a{color:${c.forest};}
@media (max-width:620px){
.nesti-pad{padding-left:22px !important;padding-right:22px !important;}
.nesti-title{font-size:22px !important;}
.nesti-btn{display:block !important;text-align:center !important;}
}
</style>
</head>
<body style="margin:0;padding:0;background-color:${c.ivory};">
${hidden ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${hidden}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${c.ivory}" style="background-color:${c.ivory};">
<tr><td align="center" style="padding:28px 12px 36px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
<tr><td align="left" style="padding:0 6px 16px;">${logo ? `<img src="${logo}" alt="Nesti" height="34" style="display:block;height:34px;width:auto;border:0;"/>` : `<span style="font-family:Georgia,'Times New Roman',serif;font-size:22px;font-weight:700;color:${c.forest};">Nesti</span>`}</td></tr>
<tr><td style="background-color:${c.card};border:1px solid ${c.goldSoft};border-radius:18px;overflow:hidden;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td class="nesti-pad" bgcolor="${c.forest}" style="background-color:${c.forest};background-image:linear-gradient(135deg,${c.forest} 0%,${c.forestDeep} 100%);padding:30px 36px 28px;border-radius:18px 18px 0 0;">
<div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${c.gold};">${kicker}</div>
<div class="nesti-title" style="margin-top:10px;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:700;line-height:1.25;color:#FBF8F1;">${title}</div>
</td></tr>
<tr><td style="height:3px;line-height:3px;font-size:0;background-color:${c.gold};">&nbsp;</td></tr>
<tr><td class="nesti-pad" style="padding:32px 36px 12px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.7;color:${c.ink};">
${innerHtml}
</td></tr>
<tr><td class="nesti-pad" style="padding:20px 36px 28px;border-top:1px solid #EFE7D6;">
${footerHtml}
</td></tr>
</table>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

export function consentIsCurrent(row, now = Date.now()) {
  if (!row?.consent_basis || !row?.consent_at) return false;
  if (row.consent_basis === 'express' || row.consent_basis === 'account') return true;
  return now - new Date(row.consent_at).getTime() <= IMPLIED_CONSENT_MS;
}
