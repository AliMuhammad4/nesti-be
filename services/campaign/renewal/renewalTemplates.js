import CampaignTemplate from '../../../models/CampaignTemplate.js';
import { absoluteAppUrl } from '../../email/publicAppOrigin.js';
import { BILLING_PLANS } from '../../billing/plans.js';
import { clickUrl } from '../campaignCore.js';
import {
  planLineupText,
  renderBrandedContentEmail,
  renderPlanLineupHtml,
  themeFor as emailThemeFor,
} from '../campaignMail.js';
import { planCardFor } from '../planCatalog.js';
import {
  RENEWAL_CAMPAIGN_KEY,
  RENEWAL_STEP_IDS,
  ROLE_PERSONALIZATION,
  phaseMetaFor,
} from './renewalConstants.js';
import { billingPathFor } from './renewalMembership.js';

export function renewalSteps() {
  const standard = BILLING_PLANS.standard;
  const enterprise = BILLING_PLANS.enterprise;
  return [
    {
      id: 'trial_winback',
      phase: 1,
      phase_label: phaseMetaFor(1).label,
      group: 'phase1',
      audience: 'all',
      label: 'Trial win-back (3 days)',
      subject: 'Your Nesti trial ended. Your workspace is still here',
      preheader: 'Pick a plan and keep everything you set up during your free trial.',
      body: 'Your 3-day Nesti free trial has ended.\n\nYour profile, settings, and anything you started are still saved. Choose a plan below to unlock your full workspace again and pick up where you left off.',
      cta: 'Choose my plan',
      path: '/checkout',
    },
    {
      id: 'renewal_upcoming_7d',
      phase: 1,
      phase_label: phaseMetaFor(1).label,
      group: 'phase1',
      audience: 'all',
      label: 'Renewal reminder (7 days)',
      subject: 'Your Nesti membership renews in 7 days',
      preheader: 'Review your active plan and billing details before renewal.',
      body: 'Your Nesti membership is scheduled to renew in 7 days.\n\nEverything in your workspace stays active with no interruption. You can review your plan, switch to annual billing to save 20%, or update payment details anytime from Billing.',
      cta: 'Review my membership',
      path: '/billing',
    },
    {
      id: 'renewal_upcoming_1d',
      phase: 1,
      phase_label: phaseMetaFor(1).label,
      group: 'phase1',
      audience: 'all',
      label: 'Renewal reminder (1 day)',
      subject: 'Your Nesti membership renews tomorrow',
      preheader: 'Your renewal is scheduled for tomorrow — no action needed unless you want to change plans.',
      body: 'This is a quick heads-up that your Nesti membership renews tomorrow.\n\nIf you want to review your plan tier or switch to annual billing before renewal, you can do that right from your Billing page.',
      cta: 'Manage my billing',
      path: '/billing',
    },
    {
      id: 'renewal_past_due',
      phase: 1,
      phase_label: phaseMetaFor(1).label,
      group: 'phase1',
      audience: 'all',
      label: 'Payment past due recovery',
      subject: 'Action needed to keep your Nesti membership active',
      preheader: 'Your latest subscription payment did not go through.',
      body: 'We could not process your most recent Nesti subscription payment.\n\nUpdate your payment method to keep your AI tools, matches, and workspace running without interruption.',
      cta: 'Update payment method',
      path: '/billing',
    },
    {
      id: 'renewal_expired',
      phase: 2,
      phase_label: phaseMetaFor(2).label,
      group: 'phase2',
      audience: 'all',
      label: 'Membership expired',
      subject: 'Your Nesti membership has ended',
      preheader: 'Your paid access has ended. You can reactivate from Billing.',
      body: 'Your Nesti membership has ended.\n\nYour profile, settings, and past activity are still preserved. Reactivate whenever you are ready from Billing.',
      cta: 'Reactivate my membership',
      path: '/billing',
    },
    {
      id: 'cancellation_feedback',
      phase: 2,
      phase_label: phaseMetaFor(2).label,
      group: 'phase2',
      audience: 'all',
      label: 'Cancellation feedback & retention',
      subject: 'We’d love to hear from you.',
      preheader: 'We’d love to learn more about your experience and what we could improve.',
      body: 'We’re sorry to see you leave.\n\nAt Nesti, we’re continuously improving our experience, and your feedback helps us understand how we can do better.\n\nWe’d love to learn more about your experience and what we could improve.',
      cta: 'Share My Feedback',
      path: '/contact',
      secondary_cta: 'Explore Available Subscription Options',
      secondary_path: '/billing',
    },
    {
      id: 'cancellation_winback',
      phase: 2,
      phase_label: phaseMetaFor(2).label,
      group: 'phase2',
      audience: 'all',
      label: 'Cancellation win-back (14 days)',
      subject: 'Your Nesti workspace is still here when you are ready',
      preheader: 'Pick up right where you left off with your data and history intact.',
      body: 'It has been two weeks since your Nesti subscription ended.\n\nYour profile, settings, and past activity are still preserved. Reactivate whenever you are ready to get back to RAVI, lead matching, and your workspace.',
      cta: 'Reactivate my membership',
      path: '/billing',
    },
    {
      id: 'pro_upgrade_basic_to_standard',
      phase: 3,
      phase_label: phaseMetaFor(3).label,
      group: 'phase3',
      audience: 'professional',
      label: `Pro upgrade: Basic to Standard (${standard.display_amount}/mo)`,
      subject: 'Your brand deserves its own intelligent website.',
      preheader: `Upgrade to Standard (${standard.display_amount}/month USD) for a customizable storefront, lead generation and CRM.`,
      body: 'You’re already building your business with Nesti.\n\nTake your professional presence further with the Standard subscription, combining a customizable storefront with intelligent lead generation and CRM capabilities.\n\nCreate a digital experience that reflects your expertise.',
      cta: 'Upgrade to Standard',
      path: '/checkout?plan=standard&billing_period=month',
    },
    {
      id: 'pro_upgrade_standard_to_enterprise',
      phase: 3,
      phase_label: phaseMetaFor(3).label,
      group: 'phase3',
      audience: 'professional',
      label: `Pro upgrade: Standard to Enterprise (${enterprise.display_amount}/mo)`,
      subject: 'What if your business had its own AI voice agent?',
      preheader: `Scale with AI voice-agent capabilities on Nesti Enterprise (${enterprise.display_amount}/month USD).`,
      body: 'Discover the next level of intelligent automation with Nesti Enterprise.\n\nUnlock AI voice-agent capabilities designed to help engage inquiries and support your lead nurturing process.\n\nGive your business the technology to operate more efficiently.',
      cta: 'Explore Enterprise',
      path: '/checkout?plan=enterprise&billing_period=month',
    },
    {
      id: 'client_upgrade',
      phase: 3,
      phase_label: phaseMetaFor(3).label,
      group: 'phase3',
      audience: 'client',
      label: 'Client subscription upgrade',
      subject: 'Your real estate goals deserve more possibilities.',
      preheader: 'Discover expanded AI capabilities, personalized resources, and higher subscription tiers.',
      body: 'Your real estate journey is unique.\n\nDiscover expanded AI capabilities, personalized resources and additional tools available through Nesti’s higher subscription tiers.\n\nChoose an experience that evolves alongside your goals.',
      cta: 'Explore My Upgrade',
      path: '/pricing',
    },
  ];
}

export function renewalStepById(stepId) {
  return renewalSteps().find((item) => item.id === stepId) || null;
}

export function activeRenewalSteps() {
  return renewalSteps().filter((step) => RENEWAL_STEP_IDS.includes(step.id));
}

function renewalStyleOf(style) {
  return style && typeof style === 'object' ? style : null;
}

export function renewalTemplateDefaults(step) {
  return {
    subject: step.subject,
    preheader: step.preheader || '',
    body: step.body,
    cta: step.cta,
    path: step.path || '/billing',
    cta_path: '',
    schedule_days: null,
    schedule_note: '',
    style: null,
    revision: 0,
  };
}

function renewalContentOf(row, step) {
  if (!row) return renewalTemplateDefaults(step);
  return {
    subject: row.subject || step.subject,
    preheader: row.preheader || step.preheader || '',
    body: row.body || step.body,
    cta: row.cta || step.cta,
    path: step.path || '/billing',
    cta_path: row.cta_path || '',
    schedule_days: row.schedule_days ?? null,
    schedule_note: row.schedule_note || '',
    style: renewalStyleOf(row.style),
    revision: row.revision || 0,
  };
}

export async function renewalTemplateFor(stepId) {
  const step = renewalStepById(stepId);
  if (!step) return null;
  const saved = await CampaignTemplate.findOne({
    campaign_key: RENEWAL_CAMPAIGN_KEY,
    step_id: stepId,
    status: 'published',
  }).sort({ revision: -1 }).lean();
  return {
    ...step,
    subject: saved?.subject || step.subject,
    preheader: saved?.preheader || step.preheader,
    body: saved?.body || step.body,
    cta: saved?.cta || step.cta,
    path: step.path,
    cta_path: saved?.cta_path || '',
    schedule_days: saved?.schedule_days ?? null,
    schedule_note: saved?.schedule_note || '',
    style: saved?.style || null,
    revision: saved?.revision || 0,
    customized: Boolean(saved),
    updated_at: saved?.updatedAt || null,
  };
}

export async function listRenewalTemplates() {
  const saved = await CampaignTemplate.find({
    campaign_key: RENEWAL_CAMPAIGN_KEY,
    status: 'published',
  }).sort({ revision: -1 }).lean();
  const latest = new Map();
  for (const row of saved) {
    if (!latest.has(row.step_id)) latest.set(row.step_id, row);
  }
  return activeRenewalSteps().map((step) => {
    const row = latest.get(step.id);
    return {
      ...step,
      subject: row?.subject || step.subject,
      preheader: row?.preheader || step.preheader,
      body: row?.body || step.body,
      cta: row?.cta || step.cta,
      path: step.path,
      cta_path: row?.cta_path || '',
      schedule_days: row?.schedule_days ?? null,
      schedule_note: row?.schedule_note || '',
      revision: row?.revision || 0,
      customized: Boolean(row),
      updated_at: row?.updatedAt || null,
    };
  });
}

export async function renewalEditorTemplate(stepId) {
  const step = renewalStepById(stepId);
  if (!step) return null;
  const [published, draft] = await Promise.all([
    CampaignTemplate.findOne({ campaign_key: RENEWAL_CAMPAIGN_KEY, step_id: step.id, status: 'published' }).sort({ revision: -1 }).lean(),
    CampaignTemplate.findOne({ campaign_key: RENEWAL_CAMPAIGN_KEY, step_id: step.id, status: 'draft' }).sort({ revision: -1 }).lean(),
  ]);
  const live = renewalContentOf(published, step);
  return {
    step,
    defaults: renewalTemplateDefaults(step),
    published: live,
    draft: draft ? { ...renewalContentOf(draft, step) } : live,
    draftRevision: draft?.revision || 0,
  };
}

export function rolePersonalizationFor(person = {}) {
  const role = String(person.role || '').trim().toLowerCase();
  if (ROLE_PERSONALIZATION[role]) return ROLE_PERSONALIZATION[role];
  if (person.audience === 'client') return ROLE_PERSONALIZATION.client;
  return ROLE_PERSONALIZATION.agent;
}

export function renewalDestination(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) return raw.startsWith('//') || raw.includes('\\') ? '' : raw;
  try {
    const url = new URL(raw);
    const hosts = [absoluteAppUrl(''), 'https://nesti.ca', 'https://www.nesti.ca'].filter(Boolean).map((item) => new URL(item).host);
    return hosts.includes(url.host) ? `${url.pathname}${url.search}${url.hash}` : '';
  } catch {
    return '';
  }
}

function resolveStepPath(template, audience) {
  const saved = renewalDestination(template.cta_path);
  if (saved) return saved;
  if (template.id === 'trial_winback') return audience === 'client' ? '/pricing' : '/checkout';
  if (template.id === 'pro_upgrade_basic_to_standard') return template.path || '/checkout?plan=standard&billing_period=month';
  if (template.id === 'pro_upgrade_standard_to_enterprise') return template.path || '/checkout?plan=enterprise&billing_period=month';
  if (template.id === 'client_upgrade') return template.path || '/pricing';
  if (template.id === 'cancellation_feedback') return template.path || '/contact';
  return billingPathFor(audience);
}

export function renderRenewalEmail(template, person = {}, preview = false) {
  const email = String(person.email || 'alex@example.com').trim().toLowerCase();
  const audience = template.audience === 'client' || person.role === 'client' || person.audience === 'client' ? 'client' : 'professional';
  const trialWinback = template.id === 'trial_winback';
  const path = resolveStepPath(template, audience);
  const link = preview
    ? (absoluteAppUrl(path) || `https://www.nesti.ca${path}`)
    : clickUrl({ email, campaign_id: RENEWAL_CAMPAIGN_KEY, step_id: template.id, variant: 'a' }, path);
  const rawBody = String(template.body || '').trim();
  const cancelAtEnd = Boolean(person.cancel_at_period_end);
  let body = /^Hi\s/.test(rawBody) ? rawBody : `Hi {{name}},\n\n${rawBody}`;
  const defaultStep = renewalStepById(template.id);
  const defaultBody = String(defaultStep?.body || '').trim();
  const untouched = !rawBody || rawBody === defaultBody || rawBody === 'Hi {{name}},\n\n' + defaultBody;
  const dateValue = person.expires_at ? new Date(person.expires_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : (preview ? 'Jan 15, 2027' : '');
  if ((template.id === 'renewal_upcoming_7d' || template.id === 'renewal_upcoming_1d') && untouched) {
    body = cancelAtEnd
      ? `Hi {{name}},\n\nYour Nesti membership is scheduled to end ${dateValue || (template.id === 'renewal_upcoming_1d' ? 'tomorrow' : 'in 7 days')}.\n\nYou can review your current plan and billing details before that date.`
      : body;
  }
  const roleLine = untouched && person.role ? rolePersonalizationFor(person) : '';
  if (roleLine && !body.includes(roleLine)) {
    body = `${body}\n\n${roleLine}`;
  }
  const upgradeTargetPlan = template.id === 'pro_upgrade_basic_to_standard'
    ? 'standard'
    : template.id === 'pro_upgrade_standard_to_enterprise'
      ? 'enterprise'
      : template.id === 'client_upgrade'
        ? (person.plan === 'plus' || person.tier === 'plus' ? 'premium' : 'plus')
        : null;
  const plan = planCardFor(audience, upgradeTargetPlan || person.plan || person.tier || '');
  const period = person.billing_period === 'year' ? 'year' : 'month';
  if ((template.id === 'renewal_upcoming_7d' || template.id === 'renewal_upcoming_1d') && untouched && dateValue && !cancelAtEnd) {
    body = body.replace(/in 7 days/g, `on ${dateValue}`).replace(/tomorrow/g, `on ${dateValue}`);
  }
  const dateLabel = template.id === 'renewal_expired' || template.id === 'cancellation_winback' || template.id === 'cancellation_feedback' ? 'Ended' : (cancelAtEnd ? 'Ends' : 'Renews');
  const t = emailThemeFor(template.style);
  t.embedIcons = !preview;
  const currentCard = upgradeTargetPlan ? null : plan;
  const planNote = currentCard
    ? `${currentCard.name} · ${period === 'year' ? currentCard.annual : currentCard.monthly} ${period === 'year' ? 'USD / year' : 'USD / month'}${dateValue ? ` · ${dateLabel} ${dateValue}` : ''}`
    : '';
  let extraHtml = `${planNote ? `<p style="margin:18px 0 0;font-size:13px;line-height:1.5;color:${t.body};">${planNote}</p>` : ''}${renderPlanLineupHtml(t, audience, 20, currentCard?.id || '')}`;
  let extraText = `${planNote ? `${planNote}\n\n` : ''}${planLineupText(audience)}`;
  const secondaryCta = template.secondary_cta || defaultStep?.secondary_cta || '';
  const secondaryPath = template.secondary_path || defaultStep?.secondary_path || billingPathFor(audience);
  if (secondaryCta) {
    const secHref = preview
      ? (absoluteAppUrl(secondaryPath) || `https://www.nesti.ca${secondaryPath}`)
      : clickUrl({ email, campaign_id: RENEWAL_CAMPAIGN_KEY, step_id: template.id, variant: 'secondary' }, secondaryPath);
    extraHtml += `<div style="margin:16px 0 4px;text-align:center;"><a href="${secHref}" style="font-size:13px;font-weight:600;color:${t.primary};text-decoration:underline;">${secondaryCta}</a></div>`;
    extraText += `\n${secondaryCta}: ${secHref}`;
  }
  return renderBrandedContentEmail({
    subject: template.subject,
    preheader: template.preheader,
    body,
    cta: template.cta || 'Review my membership',
    style: template.style,
    ctaHref: link,
    email,
    firstName: person.first_name,
    preview,
    extraHtml,
    extraText,
  });
}
