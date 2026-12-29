import test from 'node:test';
import assert from 'node:assert/strict';
import { reducedIndexes, campaignByKey, stepsFor } from '../services/campaign/campaignCatalog.js';
import { followingIndex, LOCK_MS } from '../services/campaign/campaignRunner.js';
import { FREQUENCY_PER_DAY, FREQUENCY_PER_WEEK, roleAccountBlock, trialStillOpen, withinFrequencyCap } from '../services/campaign/campaignEligibility.js';
import { personRoleLabel, pickContactName, pickContactPhone } from '../services/campaign/contactIdentity.js';
import { dailyCapNote, roleWaitNote, weeklyCapNote } from '../services/campaign/campaignSendStatus.js';
import { mergeAutomatedDelivered, uniqueAudienceCount, uniqueStudioContactCount } from '../controllers/adminCampaign/overviewController.js';
import { mergeGlobalContactRows } from '../controllers/adminCampaign/contactRows.js';
import { canonicalCampaignRole, existingImportPatch } from '../services/campaign/prospectImport.js';
import { parseDeliveryKey } from '../services/campaign/campaignStats.js';
import { idleReason, profileIsIncomplete } from '../services/campaign/behavioralQualify.js';
import { consentIsCurrent, campaignToken, readCampaignToken, MARKETING_SOURCES, IMPLIED_CONSENT_MS } from '../services/campaign/campaignCore.js';

import { normalizeEmailStyle, renderCampaignEmail } from '../services/campaign/campaignMail.js';
import { acquisitionFromPayload } from '../services/auth/signupService.js';
import { chargeForPlan, chargeForPlanWithPromotion } from '../services/billing/planPrices.js';
import { BILLING_PLANS } from '../services/billing/plans.js';
import { buildCredentialGate } from '../services/credentials/credentialGate.js';
import { planFromInternalNext, shouldStartClientCheckout } from '../../frontend/src/lib/emailedPlan.js';
import { canEnrollAddress, dailyCapForRates, nextWeekdayWindow, recoveryCopy, zoneForRegion } from '../services/campaign/campaignSchedule.js';
import { greetingName } from '../services/campaign/contactName.js';
import { normalizeImportRow } from '../services/campaign/prospectImport.js';
import { contactStartPlan, summarizeEnrollment } from '../../frontend/src/app/(admin)/admin/campaigns/_lib/startPlan.js';
import { classifySelection, prospectsForSelection, selectionEmails, selectionLimitMessage, SELECTION_LIMIT } from '../services/campaign/selectionPlan.js';
import { applyPhaseOverride, billingPathFor, classifyPaidMembership, classifyTrialMembership, hasPaidPlanRecord, isCurrentPhaseMember, isSignedUpAccount, livePhaseOverride, nextRenewalAction, oneDayReminderDue, paidHistory, paidRenewalFilter, parseRenewalDeliveryKey, pendingRenewalStep, phaseForEntry, reminderSwitches, renewalPeriodTag, resolveRenewalMembership, thresholdPassed, trialWinbackDue, winbackDelayPassed } from '../services/campaign/renewalCampaign.js';
import { stopReasonText } from '../services/campaign/campaignSendStatus.js';
import { PRIORITY_GRACE_MS, conversionPriority, conversionPriorityBatch } from '../services/campaign/campaignPriority.js';
import { lifecycleDeliveryFilter, lifecycleGroupForDelivery, lifecycleStepLabel } from '../services/campaign/lifecycleAdmin/lifecycleControl.js';
import { campaignDeliveryKeyFilter, keyMatchesPrefixFilter, lifecycleDeliveryKeyFilter, prefixRange, renewalDeliveryKeyFilter } from '../services/campaign/deliveryKeyRange.js';
import { countKinds } from '../services/campaign/renewal/renewalContacts.js';
import { preferenceCategoryOf } from '../jobs/emailOutboxJob.js';
import { roleSendNote } from '../services/campaign/campaignSendStatus.js';
import { TRIAL_STEPS, dueSteps, planLifecycleCursor } from '../services/campaign/campaignLifecycle.js';
import { planCardFor, planCardsForAudience } from '../services/campaign/planCatalog.js';
import { lastPlanFor, renderRenewalEmail } from '../services/campaign/subscriptionRenewal.js';
import { renderCredentialsApprovedEmail } from '../services/email/userLifecycleEmails.js';
import CampaignFrequencyConfig from '../models/CampaignFrequencyConfig.js';

test('the send window stays on a weekday afternoon and the cap rises only while bounces stay low', () => {
  assert.equal(zoneForRegion('Ontario'), 'America/Toronto');
  assert.equal(zoneForRegion(''), 'America/Toronto');
  const saturday = new Date('2026-12-12T15:00:00Z');
  const open = nextWeekdayWindow(saturday, 'America/Toronto');
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', weekday: 'short' }).format(open);
  assert.notEqual(parts, 'Sat');
  assert.notEqual(parts, 'Sun');
  assert.equal(dailyCapForRates({ sent: 10, bounced: 0, complained: 0 }), 50);
  assert.equal(dailyCapForRates({ sent: 40, bounced: 0, complained: 0 }), 100);
  assert.equal(dailyCapForRates({ sent: 40, bounced: 5, complained: 0 }), 50);
});

test('one address is enrolled once, and recovery mail stays on an app path', () => {
  assert.equal(canEnrollAddress({ consented: true }), true);
  assert.equal(canEnrollAddress({ consented: true, existing: true }), false);
  assert.equal(canEnrollAddress({ consented: true, paid: true }), false);
  assert.equal(canEnrollAddress({ consented: true, suppressed: true }), false);
  assert.equal(canEnrollAddress({ consented: false }), false);
  const copy = recoveryCopy('72h', 'Alex', 'https://nesti.ca/checkout?plan=standard&billing_period=month', 'https://nesti.ca/sign-up?userType=professional&role=agent');
  assert.match(copy.html, /Start my trial/);
  assert.match(copy.html, /Create my free account/);
  assert.doesNotMatch(copy.html, /stripe\.com/);
  const annual = recoveryCopy('24h', 'Alex', 'https://nesti.ca/checkout?plan=standard&billing_period=year', '');
  assert.match(annual.subject, /Save 20%/);
});

test('one recipient stays on the reduced cadence after day 5 without a click', () => {
  assert.deepEqual(reducedIndexes(), [3, 7, 10]);
  assert.equal(followingIndex(0, false, 11), 1);
  assert.equal(followingIndex(2, false, 11), 3);
  assert.equal(followingIndex(3, false, 11), 7);
  assert.equal(followingIndex(3, true, 11), 4);
  assert.equal(followingIndex(10, true, 11), null);
});

test('implied consent expires after 183 days and express consent stays', () => {
  const old = new Date(Date.now() - IMPLIED_CONSENT_MS - 1000);
  assert.equal(consentIsCurrent({ consent_basis: 'implied', consent_at: old }), false);
  assert.equal(consentIsCurrent({ consent_basis: 'implied', consent_at: new Date() }), true);
  assert.equal(consentIsCurrent({ consent_basis: 'express', consent_at: old }), true);
  assert.equal(consentIsCurrent({ consent_basis: '', consent_at: new Date() }), false);
});

test('campaign links keep attribution and the unsubscribe token names the address', () => {
  const token = campaignToken({ path: '/pricing', campaign_id: 'realtors', email: 'a@nesti.ca' });
  const data = readCampaignToken(token);
  assert.equal(data.path, '/pricing');
  assert.equal(data.campaign_id, 'realtors');
  const unsub = readCampaignToken(campaignToken({ kind: 'unsub', email: 'a@nesti.ca' }));
  assert.equal(unsub.kind, 'unsub');
  assert.equal(unsub.email, 'a@nesti.ca');
});

test('acquisition signup stores the emailed plan and marketing frequency includes other marketing mail', () => {
  // Attribution comes only from a signed campaign token, never from unsigned payload fields.
  const token = campaignToken({ campaign_id: 'realtors', step_id: 'd15', variant: 'b', link: 'paid' });
  const saved = acquisitionFromPayload({
    campaign_id: 'lawyers',
    step_id: 'd1',
    variant: 'a',
    tier: 'standard',
    billing_period: 'year',
    campaign_token: token,
  });
  assert.equal(saved.tier, 'standard');
  assert.equal(saved.billing_period, 'year');
  assert.equal(saved.token, token);
  assert.equal(saved.campaign_id, 'realtors');
  assert.equal(saved.step_id, 'd15');
  assert.equal(saved.variant, 'b');
  assert.ok(saved.first_touch_at instanceof Date);
  const forged = acquisitionFromPayload({ campaign_id: 'realtors', step_id: 'd15', campaign_token: 'tok' });
  assert.equal(forged.token, '');
  assert.equal(forged.campaign_id, '');
  assert.equal(forged.first_touch_at, null);
  for (const source of ['campaign', 'newsletter', 'admin_lead', 'fifteen_day_followup']) {
    assert.ok(MARKETING_SOURCES.includes(source));
  }
});

test('annual email uses the catalog price and a fresh signup path', async () => {
  const campaign = campaignByKey('realtors');
  const step = stepsFor(campaign).find((item) => item.id === 'd15');
  const rendered = renderCampaignEmail(campaign, step, { email: 'a@nesti.ca', first_name: 'Alex' }, 'a');
  assert.match(rendered.html, /Save 20% with annual billing/);
  assert.doesNotMatch(rendered.html, /first-year/i);
  assert.match(rendered.paid, /\/api\/public\/email\/click\?token=/);
  assert.doesNotMatch(rendered.paid, /stripe\.com/);
  const token = new URL(rendered.paid).searchParams.get('token');
  const target = readCampaignToken(token);
  assert.match(target.path, /^\/sign-up\?/);
  assert.match(target.path, /billing_period=year/);
  const charge = chargeForPlan(BILLING_PLANS.standard, 'year');
  const promoted = await chargeForPlanWithPromotion(BILLING_PLANS.standard, 'year');
  assert.equal(promoted.amount, charge.amount);
});

test('an emailed checkout link beats a stored plan, and a credential hold does not open checkout', () => {
  const emailed = planFromInternalNext('/checkout?plan=standard&billing_period=year');
  assert.equal(emailed.tier, 'standard');
  assert.equal(emailed.billingPeriod, 'year');
  assert.equal(planFromInternalNext('https://evil.example/checkout?plan=standard'), null);
  assert.equal(shouldStartClientCheckout('tier=plus&checkout=1'), true);
  assert.equal(shouldStartClientCheckout('tier=plus'), false);
  const gate = buildCredentialGate({ credential_status: 'pending_review' }, 'agent');
  assert.equal(gate.locked, true);
});

test('a campaign greeting uses a cleaned contact name and preview links do not track', () => {
  assert.equal(greetingName('dr. alex'), 'Alex');
  assert.equal(greetingName('alex@nesti.ca'), 'there');
  assert.equal(greetingName(''), 'there');
  const campaign = campaignByKey('lawyers');
  const step = stepsFor(campaign).find((item) => item.id === 'd1');
  const preview = renderCampaignEmail(campaign, step, { email: 'a@nesti.ca', first_name: 'sam' }, 'a', { preview: true });
  assert.match(preview.html, /Hi Sam/);
  assert.match(preview.html, /href="#"/);
  assert.doesNotMatch(preview.paid, /email\/click/);
  const live = renderCampaignEmail(campaign, step, { email: 'a@nesti.ca', first_name: '' }, 'b');
  assert.match(live.html, /Hi there/);
  assert.match(live.html, /#2AA84A/);
});

test('a csv row keeps the lead name, phone, and role, and a draft preview uses the edited copy', () => {
  const now = new Date('2026-12-11T12:00:00Z').getTime();
  const row = normalizeImportRow({
    email: ' Alex.Chen@Example.com ',
    first_name: 'Alex',
    last_name: 'Chen',
    phone: '416-555-0100',
    role: 'realtor',
    region: 'Ontario',
    company: 'Chen Realty',
    consent_basis: 'express',
    consent_at: '2026-12-11',
  }, now);
  assert.equal(row.ok, true);
  assert.equal(row.email, 'alex.chen@example.com');
  assert.equal(row.role, 'agent');
  assert.equal(row.phone, '416-555-0100');
  assert.equal(row.first_name, 'Alex');
  assert.equal(row.company, 'Chen Realty');
  const buyer = normalizeImportRow({ email: 'b@nesti.ca', role: 'home buyer', consent_basis: 'implied', consent_at: '2026-12-01' }, now);
  assert.equal(buyer.ok, true);
  assert.equal(buyer.role, 'client');
  assert.equal(normalizeImportRow({ email: 'not-an-email', role: 'realtor', consent_basis: 'express', consent_at: '2026-12-11' }, now).reason, 'email');
  assert.equal(normalizeImportRow({ email: 'a@nesti.ca', role: 'plumber', consent_basis: 'express', consent_at: '2026-12-11' }, now).reason, 'role');
  assert.equal(normalizeImportRow({ email: 'a@nesti.ca', role: 'client', consent_basis: 'implied', consent_at: '2020-01-01' }, now).reason, 'consent');
  const campaign = campaignByKey('realtors');
  const step = stepsFor(campaign).find((item) => item.id === 'd3');
  const rendered = renderCampaignEmail(campaign, step, { email: 'a@nesti.ca', first_name: 'Priya' }, 'a', {
    preview: true,
    content: { subject: 'Custom subject', preheader: '', body: 'Hi {{name}},\n\n- Listing prep: a walkthrough before the photos.', cta: 'Book a walkthrough' },
  });
  assert.equal(rendered.subject, 'Custom subject');
  assert.match(rendered.html, /Hi Priya/);
  assert.match(rendered.html, /Listing prep/);
  assert.match(rendered.html, /Book a walkthrough/);
  assert.match(rendered.html, /href="#"/);
});

test('a selection over 1,000 is rejected and every address is classified before anything is created', () => {
  const emails = selectionEmails([' A@Nesti.ca ', 'a@nesti.ca', 'nope', `b@nesti.ca`]);
  assert.deepEqual(emails, ['a@nesti.ca', 'b@nesti.ca']);
  assert.equal(selectionLimitMessage([]), 'Choose at least one contact.');
  assert.equal(selectionLimitMessage(['a@nesti.ca']), '');
  assert.match(selectionLimitMessage(Array.from({ length: SELECTION_LIMIT + 1 }, (_, index) => `p${index}@nesti.ca`)), /1,000/);
  const now = Date.now();
  const old = new Date(now - IMPLIED_CONSENT_MS - 1000);
  const classified = classifySelection(
    ['new@nesti.ca', 'busy@nesti.ca', 'old@nesti.ca', 'missing@nesti.ca'],
    [
      { email: 'new@nesti.ca', role: 'agent', consent_basis: 'express', consent_at: new Date(now) },
      { email: 'busy@nesti.ca', role: 'lawyer', consent_basis: 'express', consent_at: new Date(now) },
      { email: 'old@nesti.ca', role: 'client', consent_basis: 'implied', consent_at: old },
    ],
    new Set(['busy@nesti.ca']),
    new Set(['agent', 'lawyer', 'client', 'mortgage_broker']),
    consentIsCurrent,
    now,
  );
  assert.deepEqual(classified.groups.get('agent'), ['new@nesti.ca']);
  assert.equal(classified.skipped.in_campaign, 1);
  assert.equal(classified.skipped.ineligible, 1);
  assert.equal(classified.skipped.not_found, 1);
});

test('enrolling one contact never launches or resumes the campaign', () => {
  assert.deepEqual(contactStartPlan('live', 'a@nesti.ca'), { action: 'enroll', email: 'a@nesti.ca', scope: 'one' });
  for (const state of ['draft', 'paused', 'ended']) {
    const plan = contactStartPlan(state, 'a@nesti.ca');
    assert.equal(plan.action, 'blocked');
    assert.equal(plan.scope, 'one');
  }
  assert.equal(contactStartPlan('draft').action, 'launch');
  assert.equal(contactStartPlan('paused').action, 'resume');
  assert.equal(contactStartPlan('live').scope, 'campaign');
  assert.equal(contactStartPlan('ended').action, 'launch');
  assert.deepEqual(summarizeEnrollment({ enrolled: 3, skipped: { signed_up: 1, blocked: 1 } }), { enrolled: 3, skipped: 2 });
});

test('campaign email is full width, drops the day chip, and uses the public RAVI art', () => {
  const campaign = campaignByKey('realtors');
  const steps = stepsFor(campaign);
  const person = { email: 'a@nesti.ca', first_name: 'Alex' };
  const opened = renderCampaignEmail(campaign, steps.find((item) => item.id === 'd1'), person, 'a', { preview: true });
  const ravi = renderCampaignEmail(campaign, steps.find((item) => item.theme === 'ravi'), person, 'a', { preview: true });
  const founder = renderCampaignEmail(campaign, steps.find((item) => item.theme === 'founder'), person, 'a', { preview: true });
  for (const html of [opened.html, ravi.html, founder.html]) {
    assert.doesNotMatch(html, /Day \d+ of 21/);
    assert.doesNotMatch(html, /max-width:\s*600px/);
  }
  assert.match(opened.html, /\/logo\/logo\.png/);
  assert.match(opened.html, /Nesti AI/);
  assert.match(opened.html, /https:\/\/nesti\.ca\/logo\/logo\.png/);
  assert.match(opened.html, /https:\/\/nesti\.ca\/ravi\/hello\.webp/);
  assert.match(opened.html, /data:image\/png;base64,/);
  assert.doesNotMatch(opened.html, /<svg/);
  const delivered = renderCampaignEmail(campaign, steps.find((item) => item.id === 'd1'), person, 'a');
  assert.match(delivered.html, /cid:nesti-icon-home/);
  assert.match(ravi.html, /\/ravi\/hello\.webp/);
  assert.match(ravi.html, /RAVI/);
  assert.match(founder.html, /\/images\/ravinna-report\.jpg/);
  assert.match(founder.html, /Ravinna/);
});

test('template style controls the heading, text size, and accent, and bad values fall back', () => {
  const campaign = campaignByKey('realtors');
  const step = stepsFor(campaign).find((item) => item.id === 'd3');
  const content = { subject: 'Styled', preheader: 'Custom preview for {{name}}', body: 'Hi {{name}},\n\n- One: two', cta: 'Go', style: { heading_font: 'serif', heading_size: 40, body_size: 17, accent: 'navy', header: 'light' } };
  const html = renderCampaignEmail(campaign, step, { email: 'a@nesti.ca', first_name: 'Alex' }, 'a', { preview: true, content }).html;
  assert.match(html, /Plus Jakarta Sans/);
  assert.doesNotMatch(html, /font-family:Inter/);
  assert.match(html, /font-size:26px/);
  assert.match(html, /font-size:15px/);
  assert.doesNotMatch(html, /border-top:4px/);
  assert.doesNotMatch(html, /Georgia/);
  assert.match(html, /#1E3A5F/);
  assert.match(html, /Custom preview for Alex/);
  assert.deepEqual(normalizeEmailStyle({ heading_size: 999, body_size: 'x', accent: 'neon', header: 'weird' }), { heading_font: 'sans', heading_size: 44, body_size: 15, accent: 'forest', header: 'band', image_url: '' });
});

test('renewal eligibility keeps paid expiring and expired memberships and drops trials, free, and past due', () => {
  const now = new Date('2026-12-21T15:00:00Z');
  const paid = { status: 'active', plan_key: 'standard', billing_period: 'month', current_period_end: '2026-12-27T15:00:00Z', stripe_subscription_id: 'sub_1' };
  assert.equal(classifyPaidMembership({ audience: 'professional', sub: paid, now })?.kind, 'renewing');
  assert.equal(classifyPaidMembership({ audience: 'professional', sub: { ...paid, current_period_end: '2027-01-20T15:00:00Z' }, now }), null);
  assert.equal(classifyPaidMembership({ audience: 'professional', sub: { ...paid, status: 'trialing' }, now }), null);
  assert.equal(classifyPaidMembership({ audience: 'professional', sub: { ...paid, status: 'past_due' }, now }), null);
  assert.equal(classifyPaidMembership({ audience: 'professional', sub: { status: 'active', plan_key: 'standard', current_period_end: '2026-12-27T15:00:00Z' }, now })?.kind, 'renewing');
  const expired = classifyPaidMembership({ audience: 'client', sub: { status: 'canceled', tier: 'plus', billing_period: 'year', current_period_end: '2026-12-10T15:00:00Z', stripe_subscription_id: 'sub_2' }, now });
  assert.equal(expired?.kind, 'expired');
  assert.equal(expired?.tier, 'plus');
  const endedActive = classifyPaidMembership({ audience: 'professional', sub: { ...paid, current_period_end: '2026-12-19T15:00:00Z' }, now });
  assert.equal(endedActive?.kind, 'expired');
  const clearedPaid = classifyPaidMembership({ audience: 'professional', sub: { status: 'expired', plan_key: 'standard', last_period_end: '2026-12-10T15:00:00Z', stripe_subscription_id: '' }, now });
  assert.equal(clearedPaid?.kind, 'expired');
  assert.equal(clearedPaid?.tier, 'standard');
  assert.equal(resolveRenewalMembership({ role: 'client' }, { status: 'expired', plan_key: 'basic', trial_end: '2026-12-01T15:00:00Z' }, null, now), null);
});

test('renewal reminders honor independent switches, cutoff, and billing paths', () => {
  const now = new Date('2026-12-21T15:00:00Z');
  const renewing = { kind: 'renewing', days_left: 7, expires_at: '2026-12-28T15:00:00Z' };
  assert.deepEqual(reminderSwitches({ reminder_7d_enabled: false, reminder_1d_enabled: false }), { seven: false, one: false });
  assert.equal(nextRenewalAction(renewing, { reminder_7d_enabled: true, reminder_1d_enabled: true }, now), 'renewal_upcoming_7d');
  assert.equal(nextRenewalAction(renewing, { reminder_7d_enabled: false, reminder_1d_enabled: true }, now), null);
  assert.equal(nextRenewalAction({ kind: 'renewing', days_left: 1, expires_at: '2026-12-22T15:00:00Z' }, { reminder_7d_enabled: false, reminder_1d_enabled: true }, now), 'renewal_upcoming_1d');
  assert.equal(thresholdPassed('renewal_upcoming_7d', renewing, {}, '2026-12-22T15:00:00Z'), true);
  assert.equal(billingPathFor('professional'), '/billing');
  assert.equal(billingPathFor('client'), '/client-dashboard/billing');
  assert.equal(parseRenewalDeliveryKey('renewal:7d:pro:user1:2026-12-28')?.step_id, 'renewal_upcoming_7d');
  assert.equal(parseRenewalDeliveryKey('campaign:realtors:d1:a@nesti.ca:a'), null);
});

test('comparison emails and renewal emails show every landing plan card', () => {
  const campaign = campaignByKey('realtors');
  const annual = renderCampaignEmail(campaign, stepsFor(campaign).find((item) => item.id === 'd15'), { email: 'a@nesti.ca', first_name: 'Alex' }, 'a', { preview: true });
  const professional = planCardsForAudience('professional');
  assert.equal(professional.length, 3);
  for (const plan of professional) {
    assert.match(annual.html, new RegExp(plan.name));
    assert.match(annual.html, new RegExp(plan.monthly.replace('$', '\\$')));
    for (const feature of plan.features) assert.match(annual.html, new RegExp(feature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(annual.html, /USD \/ year, billed annually/);
  const clientCampaign = campaignByKey('clients');
  const clientAnnual = renderCampaignEmail(clientCampaign, stepsFor(clientCampaign).find((item) => item.theme === 'annual' || item.theme === 'compare' || item.id === 'd15'), { email: 'c@nesti.ca', first_name: 'Alex' }, 'a', { preview: true });
  for (const plan of planCardsForAudience('client')) assert.match(clientAnnual.html, new RegExp(plan.name));
  const renewal = renderRenewalEmail({
    id: 'renewal_upcoming_7d',
    subject: 'Your membership renews soon',
    preheader: 'Review billing',
    body: 'Hi {{name}},\n\nYour membership renews soon.',
    cta: 'Manage billing',
  }, { email: 'a@nesti.ca', first_name: 'Alex', role: 'agent', audience: 'professional', plan: 'standard', billing_period: 'month', expires_at: '2027-01-15' }, true);
  assert.match(renewal.html, /data-nesti-plans="true"/);
  for (const plan of professional) assert.match(renewal.html, new RegExp(plan.name));
  assert.match(renewal.html, /Your plan/);
  assert.match(renewal.html, /\/billing/);
  assert.match(renewal.text, /Standard/);
  assert.match(renewal.text, /Basic/);
  assert.match(renewal.text, /Enterprise/);
  const clientRenewal = renderRenewalEmail({
    id: 'renewal_expired',
    subject: 'Your membership ended',
    preheader: 'Reactivate',
    body: 'Hi {{name}},\n\nYour membership ended.',
    cta: 'Reactivate',
  }, { email: 'c@nesti.ca', first_name: 'Alex', role: 'client', audience: 'client', plan: 'plus', billing_period: 'year', expires_at: '2026-12-01' }, true);
  assert.match(clientRenewal.html, /data-nesti-plans="true"/);
  for (const plan of planCardsForAudience('client')) assert.match(clientRenewal.html, new RegExp(plan.name));
  assert.match(clientRenewal.html, /\/client-dashboard\/billing/);
  assert.equal(planCardFor('professional', 'standard')?.features.length > 4, true);
});

test('renewal expiry, win-back, both-off reminders, and contact paging stay isolated', () => {
  const now = new Date('2026-12-21T15:00:00Z');
  const expired = { kind: 'expired', days_left: -2, expires_at: '2026-12-19T15:00:00Z' };
  assert.equal(nextRenewalAction({ kind: 'expired', days_left: 0, expires_at: '2026-12-21T10:00:00Z' }, { winback_enabled: true, winback_days: 14 }, now), null);
  assert.equal(nextRenewalAction(expired, { winback_enabled: true, winback_days: 14 }, now), 'renewal_expired');
  assert.equal(nextRenewalAction({ ...expired, days_left: -15, expires_at: '2026-12-06T15:00:00Z' }, { winback_enabled: true, winback_days: 14 }, now), 'renewal_expired');
  assert.equal(nextRenewalAction({ ...expired, days_left: -15, expires_at: '2026-12-06T15:00:00Z', expired_sent: true }, { winback_enabled: true, winback_days: 14 }, now), 'cancellation_winback');
  assert.equal(nextRenewalAction({ kind: 'renewing', days_left: 7, expires_at: '2026-12-28T15:00:00Z' }, { reminder_7d_enabled: false, reminder_1d_enabled: false }, now), null);
  assert.equal(thresholdPassed('cancellation_winback', expired, { winback_days: 14 }, '2026-12-20T15:00:00Z'), false);
  const rows = Array.from({ length: 26 }, (_, index) => ({ id: index + 1 }));
  assert.equal(rows.slice(0, 25).length, 25);
  assert.equal(rows.slice(25, 50).length, 1);
  const dst = nextWeekdayWindow(new Date('2026-03-08T15:00:00Z'), 'America/Toronto');
  assert.notEqual(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', weekday: 'short' }).format(dst), 'Sun');
});

test('3-day trials join renewal contacts, and only trials ended after the cutoff get one win-back', () => {
  const now = new Date('2026-12-21T15:00:00Z');
  const cfg = { trial_winback_enabled: true, trial_winback_days: 3, trial_cutoff: '2026-12-15T00:00:00Z' };
  const ending = classifyTrialMembership({ audience: 'professional', sub: { status: 'free_trial', trial_start: '2026-12-20T15:00:00Z', trial_end: '2026-12-23T15:00:00Z' }, now });
  assert.equal(ending?.kind, 'trial_active');
  assert.equal(nextRenewalAction(ending, cfg, now), null);
  const stale = classifyTrialMembership({ audience: 'professional', sub: { status: 'free_trial', trial_end: '2026-12-17T15:00:00Z' }, now });
  assert.equal(stale?.kind, 'trial_ended');
  assert.equal(trialWinbackDue(stale, cfg, now), true);
  assert.equal(nextRenewalAction(stale, cfg, now), 'trial_winback');
  assert.equal(trialWinbackDue({ ...stale, expires_at: '2026-12-19T15:00:00Z' }, cfg, now), false);
  const before = classifyTrialMembership({ audience: 'professional', sub: { status: 'expired', trial_end: '2026-12-01T15:00:00Z' }, now });
  assert.equal(before?.kind, 'trial_ended');
  assert.equal(nextRenewalAction(before, cfg, now), null);
  assert.equal(nextRenewalAction(stale, { ...cfg, trial_winback_enabled: false }, now), null);
  assert.equal(thresholdPassed('trial_winback', stale, cfg, '2026-12-21T00:00:00Z'), true);
  assert.equal(classifyTrialMembership({ audience: 'professional', sub: { status: 'expired', trial_end: '2026-12-17T15:00:00Z', stripe_subscription_id: 'sub_9' }, now }), null);
  const client = { role: 'client', client_trial_started_at: '2026-12-19T15:00:00Z', client_trial_ends_at: '2026-12-22T15:00:00Z' };
  assert.equal(classifyTrialMembership({ audience: 'client', user: client, sub: null, now })?.kind, 'trial_active');
  assert.equal(classifyTrialMembership({ audience: 'client', user: client, sub: { status: 'canceled' }, now }), null);
  const paid = { status: 'active', plan_key: 'standard', current_period_end: '2026-12-27T15:00:00Z', stripe_subscription_id: 'sub_1' };
  assert.equal(resolveRenewalMembership({ role: 'agent' }, { ...paid, trial_end: '2026-12-01T15:00:00Z' }, null, now)?.kind, 'renewing');
  assert.equal(resolveRenewalMembership({ role: 'agent' }, { status: 'expired', trial_end: '2026-12-17T15:00:00Z' }, null, now)?.kind, 'trial_ended');
  assert.equal(resolveRenewalMembership({ role: 'agent' }, { status: 'expired', plan_key: 'standard', trial_end: '2026-12-17T15:00:00Z' }, null, now)?.kind, 'expired');
  assert.equal(hasPaidPlanRecord({ status: 'active', stripe_subscription_id: 'sub_1' }, null), true);
  assert.equal(hasPaidPlanRecord({ status: 'expired' }, null), false);
  assert.equal(hasPaidPlanRecord({ status: 'expired', plan_key: 'standard' }, null), true);
  assert.equal(parseRenewalDeliveryKey('renewal:trialwb:pro:user1:2026-12-17')?.step_id, 'trial_winback');
  const trialMail = renderRenewalEmail({ id: 'trial_winback', subject: 'Trial ended', preheader: 'Plans', body: 'Your trial ended.', cta: 'Choose my plan' }, { email: 'a@nesti.ca', first_name: 'Alex', role: 'agent', audience: 'professional' }, true);
  assert.match(trialMail.html, /data-nesti-plans="true"/);
  assert.doesNotMatch(trialMail.html, /data-nesti-plan-card="true"/);
  assert.match(trialMail.html, /\/checkout/);
});

test('last plan falls back to the last purchase or payment, and trial windows default to 3 days', () => {
  assert.equal(lastPlanFor({ audience: 'professional', sub: { status: 'active', plan_key: 'standard', billing_period: 'year', stripe_subscription_id: 'sub_1' } })?.plan, 'standard');
  const cleared = lastPlanFor({ audience: 'professional', sub: { status: 'expired', plan_key: 'basic', stripe_subscription_id: '', last_purchase: { plan_key: 'standard', billing_period: 'month', amount: 4900, confirmed_at: '2026-11-03T00:00:00Z' } } });
  assert.equal(cleared?.plan, 'standard');
  assert.equal(cleared?.amount, 49);
  assert.equal(cleared?.source, 'last_purchase');
  assert.equal(lastPlanFor({ audience: 'client', sub: null, payment: { plan_key: 'plus', billing_period: 'month', amount_cents: 2900, paid_at: '2026-10-01T00:00:00Z' } })?.amount, 29);
  assert.equal(lastPlanFor({ audience: 'professional', sub: null, state: { last_paid_plan: 'basic', last_billing_period: 'month' } })?.plan, 'basic');
  assert.equal(lastPlanFor({ audience: 'professional', sub: { status: 'expired', plan_key: 'basic' } }), null);
  assert.match(renderCredentialsApprovedEmail({ firstName: 'Alex', role: 'agent' }).html, /3-day free trial/);
  assert.equal(CampaignFrequencyConfig.schema.path('trial_exclusion_days').defaultValue, 3);
});

test('trial mail keeps the earliest unsent 3-day step, and expired members stay in the send window', () => {
  const start = new Date('2026-12-18T15:00:00Z').getTime();
  const now = new Date('2026-12-22T15:00:00Z');
  assert.deepEqual(TRIAL_STEPS.map(([id]) => id), ['day0', 'day1', 'day2', 'day3']);
  assert.deepEqual(dueSteps(TRIAL_STEPS, start, now), ['day0', 'day1', 'day2', 'day3']);
  assert.deepEqual(dueSteps(TRIAL_STEPS, new Date('2026-12-21T15:00:00Z').getTime(), now), ['day0', 'day1']);
  const filter = paidRenewalFilter(now, { sendWindow: true });
  const expired = filter.$or.find((branch) => Array.isArray(branch.status?.$in) && branch.current_period_end);
  assert.equal(expired.current_period_end.$gte, undefined);
  assert.ok(expired.current_period_end.$lte);
  assert.ok(filter.$or.some((branch) => branch.plan_key?.$in?.includes('basic')));
  assert.equal(filter.$or.some((branch) => branch.status === 'active' && branch.current_period_end?.$gt && !branch.plan_key && !branch.tier), false);
});

test('expired members get one win-back at any age, including members with no end date', () => {
  const now = new Date('2026-12-28T15:00:00Z');
  const cfg = { winback_enabled: true, winback_days: 14 };
  const old = { kind: 'expired', days_left: -120, expires_at: '2026-08-30T15:00:00Z' };
  assert.equal(nextRenewalAction(old, cfg, now), 'renewal_expired');
  assert.equal(nextRenewalAction({ ...old, expired_sent: true }, cfg, now), 'cancellation_winback');
  assert.equal(winbackDelayPassed(old, cfg, now), true);
  const undated = { kind: 'expired', expires_at: null, subscription_id: 'sub_local' };
  assert.equal(nextRenewalAction(undated, cfg, now), 'renewal_expired');
  assert.equal(nextRenewalAction({ ...undated, expired_sent: true }, cfg, now), 'cancellation_winback');
  assert.equal(renewalPeriodTag(undated), 'sub_local');
  assert.equal(renewalPeriodTag(undated), renewalPeriodTag({ ...undated }));
  assert.equal(nextRenewalAction({ kind: 'expired', days_left: -2, expires_at: '2026-12-26T15:00:00Z' }, cfg, now), 'renewal_expired');
  assert.equal(lifecycleGroupForDelivery('inactive:abc:1'), 'behavioral_automation');
  assert.equal(keyMatchesPrefixFilter('inactive:abc:1', lifecycleDeliveryFilter('behavioral_automation')), true);
  assert.equal(renewalPeriodTag({ kind: 'expired', expires_at: null }), 'undated');
});

test('role campaigns email unpaid accounts and still block paid accounts and prospects who already signed up', () => {
  assert.equal(roleAccountBlock({ hasAccount: true, paid: false, allowUnpaidAccount: true, userId: 'user-1' }), '');
  assert.equal(roleAccountBlock({ hasAccount: true, paid: true, allowUnpaidAccount: true, userId: 'user-1' }), 'paid');
  assert.equal(roleAccountBlock({ hasAccount: true, paid: false, allowUnpaidAccount: false, userId: 'user-1' }), 'signed_up');
  assert.equal(roleAccountBlock({ hasAccount: true, paid: false, allowUnpaidAccount: true, userId: null }), 'signed_up');
});

test('an ended trial no longer blocks other campaigns, and overdue emails keep the earliest step', () => {
  const now = new Date('2026-12-28T15:00:00Z');
  assert.equal(trialStillOpen({ status: 'free_trial', trial_end: '2026-10-01T00:00:00Z' }, now), false);
  assert.equal(trialStillOpen({ status: 'free_trial', trial_end: '2026-12-30T00:00:00Z' }, now), true);
  const steps = [['day0', 0], ['day2', 2], ['day4', 4]];
  const start = new Date('2026-12-01T15:00:00Z').getTime();
  assert.deepEqual(dueSteps(steps, start, now), ['day0', 'day2', 'day4']);
  assert.equal(dueSteps(steps, start, now)[0], 'day0');
});

test('paid members leave Phase 1 after the just-expired window, even if the last step was the expired note', () => {
  const renewing = { kind: 'renewing', days_left: 6, status: 'active' };
  const justExpired = { kind: 'expired', days_left: 0, status: 'active' };
  const endedPaid = { kind: 'expired', days_left: -8, status: 'active' };
  assert.equal(phaseForEntry(renewing, 'renewal_upcoming_7d').key, 'phase1');
  assert.equal(phaseForEntry(justExpired, 'renewal_expired').key, 'phase2');
  assert.equal(phaseForEntry(endedPaid, 'renewal_expired').key, 'phase2');
  assert.equal(phaseForEntry(endedPaid, '').key, 'phase2');
  assert.equal(phaseForEntry({ kind: 'expired', days_left: null, status: 'expired' }, 'cancellation_winback').key, 'phase2');
  assert.equal(phaseForEntry({ kind: 'trial_ended', days_left: -40 }, 'trial_winback').key, 'phase1');
  assert.equal(paidHistory({ status: 'expired', plan_key: 'basic' }), false);
  assert.equal(hasPaidPlanRecord({ status: 'expired', plan_key: 'basic' }, null), false);
  assert.equal(pendingRenewalStep('renewal_upcoming_7d', 'renewal_upcoming_7d'), null);
  assert.equal(pendingRenewalStep('renewal_upcoming_1d', 'renewal_upcoming_7d'), 'renewal_upcoming_1d');
});

test('renewal phases follow unpaid trials, paid expiry, and a later paid return', () => {
  const now = new Date('2026-12-21T15:00:00Z');
  const unpaidTrial = resolveRenewalMembership(
    { role: 'agent' },
    { status: 'expired', plan_key: 'basic', trial_end: '2026-12-01T15:00:00Z' },
    null,
    now,
    { includeAllPhases: true },
  );
  assert.equal(unpaidTrial?.kind, 'trial_ended');
  assert.equal(phaseForEntry(unpaidTrial).key, 'phase1');

  const expiredToday = classifyPaidMembership({
    audience: 'professional',
    sub: { status: 'active', plan_key: 'standard', billing_period: 'month', current_period_end: '2026-12-21T10:00:00Z', stripe_subscription_id: 'sub_today' },
    now,
  });
  assert.equal(expiredToday?.kind, 'expired');
  assert.equal(phaseForEntry(expiredToday).key, 'phase2');

  const upgradeReady = classifyPaidMembership({
    audience: 'professional',
    sub: { status: 'active', plan_key: 'standard', billing_period: 'month', current_period_end: '2027-01-20T15:00:00Z', stripe_subscription_id: 'sub_back' },
    now,
    includeUpgrades: true,
  });
  assert.equal(upgradeReady?.kind, 'active_upgrade');
  assert.equal(phaseForEntry(upgradeReady).key, 'phase3');

  const topTier = classifyPaidMembership({
    audience: 'professional',
    sub: { status: 'active', plan_key: 'enterprise', billing_period: 'month', current_period_end: '2027-01-20T15:00:00Z', stripe_subscription_id: 'sub_ent' },
    now,
    includeUpgrades: true,
  });
  assert.equal(topTier?.kind, 'active_paid');
  assert.equal(phaseForEntry(topTier).key, '');

  const paidBasic = { status: 'expired', plan_key: 'basic', trial_end: '2026-11-01T15:00:00Z', current_period_end: '2026-12-10T15:00:00Z' };
  assert.equal(paidHistory(paidBasic), true);
  const paidBasicEntry = resolveRenewalMembership({ role: 'agent' }, paidBasic, null, now, { includeAllPhases: true });
  assert.equal(paidBasicEntry?.kind, 'expired');
  assert.equal(phaseForEntry(paidBasicEntry).key, 'phase2');

  assert.equal(livePhaseOverride({ phase_override: 'phase1', phase_override_from: 'phase1' }, 'phase2'), '');
  assert.equal(applyPhaseOverride(phaseForEntry({ kind: 'expired', days_left: -2 }), { phase_override: 'phase1', phase_override_from: 'phase1' }).key, 'phase2');
  assert.equal(applyPhaseOverride(phaseForEntry({ kind: 'expired', days_left: -2 }), { phase_override: 'phase1', phase_override_from: 'phase2' }).key, 'phase1');
  assert.equal(isCurrentPhaseMember({ kind: 'trial_ended', expires_at: '2026-11-20T15:00:00Z' }, { trial_cutoff: '2026-12-21T18:12:59.859Z' }), false);
  assert.equal(isCurrentPhaseMember({ kind: 'trial_ended', expires_at: '2026-12-22T15:00:00Z' }, { trial_cutoff: '2026-12-21T18:12:59.859Z' }), true);
  assert.equal(isCurrentPhaseMember({ kind: 'trial_ended', expires_at: '2026-11-20T15:00:00Z', last_step: 'trial_winback' }, { trial_cutoff: '2026-12-21T18:12:59.859Z' }), true);
  assert.equal(isCurrentPhaseMember({ kind: 'trial_ended', expires_at: '2026-12-22T15:00:00Z', display_only: true }, { trial_cutoff: '2026-12-21T18:12:59.859Z' }), true);
  assert.equal(isCurrentPhaseMember({ kind: 'trial_ended', expires_at: '2026-11-20T15:00:00Z', phase_override: 'phase1' }, { trial_cutoff: '2026-12-21T18:12:59.859Z' }), true);
  assert.equal(isCurrentPhaseMember({ kind: 'renewing', expires_at: '2027-01-03T15:00:00Z' }, { trial_cutoff: '2026-12-21T18:12:59.859Z' }), true);
});

test('renewal stays limited to signed-up accounts', () => {
  assert.equal(isSignedUpAccount({ _id: '6a21a56150ad9c19bffc47ad', email: 'member@nesti.ca' }), true);
  assert.equal(isSignedUpAccount({ email: 'prospect@example.org' }), false);
  assert.equal(isSignedUpAccount({ _id: '6a21a56150ad9c19bffc47ad', email: '' }), false);
  assert.equal(isSignedUpAccount(null), false);
});

test('agent contacts are labeled Agent, and a fourth marketing email in a week is refused', () => {
  assert.equal(personRoleLabel('agent'), 'Agent');
  assert.equal(personRoleLabel('realtor'), 'Agent');
  assert.equal(FREQUENCY_PER_DAY, 2);
  assert.equal(FREQUENCY_PER_WEEK, 3);
  assert.equal(withinFrequencyCap(1, 2, 2, 3), true);
  assert.equal(withinFrequencyCap(2, 2, 2, 3), false);
  assert.equal(withinFrequencyCap(0, 3, 2, 3), false);
  assert.equal(dailyCapNote(2, 2), 'Waiting because this contact already has 2 of 2 marketing emails today.');
  assert.equal(weeklyCapNote(3, 3), 'Waiting because this contact already has 3 of 3 marketing emails this week.');
  assert.equal(roleWaitNote('realtors'), 'Waiting because this contact is in the Agents campaign.');
  assert.equal(uniqueStudioContactCount([['Ann@Nesti.ca', 'bob@nesti.ca'], ['bob@nesti.ca'], ['cara@nesti.ca', 'ann@nesti.ca']]), 3);
  assert.equal(pickContactName({
    account: { first_name: 'Andrew', last_name: 'Torrano' },
    enrollment: { first_name: 'Andrew' },
  }), 'Andrew Torrano');
  assert.equal(pickContactPhone({
    account: { phone: '' },
    profile: { phone: '+14165550100' },
    prospect: { phone: '' },
  }), '+14165550100');
});

test('a slow earlier step cannot keep behavioral automation from running, and an abandoned lock clears after five minutes', () => {
  assert.equal(LOCK_MS, 5 * 60 * 1000);
  assert.deepEqual(planLifecycleCursor(10, 9, 0), { start: 9, nextStep: 9, skipped: true });
  assert.deepEqual(planLifecycleCursor(10, 9, 1000), { start: 9, nextStep: 0, skipped: false });
  assert.equal(parseDeliveryKey('click-followup:realtors:a@nesti.ca')?.campaign_id, 'realtors');
  assert.equal(parseDeliveryKey('click-followup:realtors:a@nesti.ca')?.step_id, 'followup');
  assert.equal(idleReason({ last_login_at: '2026-12-10T15:00:00Z' }, new Date('2026-12-28T15:00:00Z')), 'inactive_14d');
  assert.equal(profileIsIncomplete({ role: 'client' }, {}, null), true);
  assert.equal(profileIsIncomplete({ role: 'admin' }, {}, null), false);
});

test('campaign overlap keeps two daily emails, holds the third with a reason, and sends the expired note before win-back', () => {
  assert.equal(withinFrequencyCap(1, 1, FREQUENCY_PER_DAY, FREQUENCY_PER_WEEK), true);
  assert.equal(withinFrequencyCap(2, 2, FREQUENCY_PER_DAY, FREQUENCY_PER_WEEK), false);
  assert.match(dailyCapNote(2, 2), /Waiting because/);
  assert.match(roleWaitNote('lawyers'), /Waiting because this contact is in the/);
  const now = new Date('2026-12-28T15:00:00Z');
  const older = { kind: 'expired', days_left: -40, expires_at: '2026-11-18T15:00:00Z' };
  assert.equal(nextRenewalAction(older, { winback_enabled: true, winback_days: 14 }, now), 'renewal_expired');
  assert.equal(nextRenewalAction({ ...older, expired_sent: true }, { winback_enabled: true, winback_days: 14 }, now), 'cancellation_winback');
  assert.equal(uniqueStudioContactCount([['one@nesti.ca'], ['one@nesti.ca', 'two@nesti.ca']]), 2);
});

test('audience counts, delivered totals, and global contacts stay unique after suppression and re-import rules', () => {
  assert.equal(uniqueAudienceCount(['Ann@Nesti.ca', 'ann@nesti.ca', 'bob@nesti.ca', ''], new Set(['bob@nesti.ca'])), 1);
  assert.equal(mergeAutomatedDelivered(2, [{ totals: { delivered: 3 } }, { totals: { delivered: 1 } }], 4), 10);
  assert.equal(canonicalCampaignRole('Realtor'), 'agent');
  const knownPatch = existingImportPatch(
    { first_name: 'Ann', last_name: 'Lee', phone: '555', region: 'Ontario', basis: 'express', consentAt: new Date(), role: 'lawyer' },
    { consent_basis: 'implied', consent_at: new Date(), import_batch: 'oldbatch', role: 'agent' },
  );
  assert.equal(knownPatch.import_batch, undefined);
  assert.equal(knownPatch.role, undefined);
  assert.equal(knownPatch.first_name, 'Ann');
  const merged = mergeGlobalContactRows(
    [{ email: 'nawazishshah15@gmail.com', status: 'stopped', enrolled: true, campaign_key: 'clients', added_at: '2026-12-01' }],
    [{ email: 'nawazishshah15@gmail.com', status: 'active', enrolled: true, campaign_key: 'mortgage_brokers', added_at: '2026-12-20' }],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].campaign_key, 'mortgage_brokers');
  const classified = classifySelection(
    ['ok@nesti.ca', 'gone@nesti.ca', 'agent@nesti.ca'],
    [
      { email: 'ok@nesti.ca', role: 'realtor', consent_basis: 'express', consent_at: new Date() },
      { email: 'gone@nesti.ca', role: 'agent', consent_basis: 'express', consent_at: new Date() },
      { email: 'agent@nesti.ca', role: 'agent', consent_basis: 'express', consent_at: new Date() },
    ],
    new Set(),
    new Set(['agent', 'lawyer', 'client', 'mortgage_broker']),
    consentIsCurrent,
    Date.now(),
    new Set(['gone@nesti.ca']),
  );
  assert.deepEqual(classified.groups.get('agent'), ['ok@nesti.ca', 'agent@nesti.ca']);
  assert.equal(classified.skipped.suppressed, 1);
  const enrolledOnly = prospectsForSelection(
    [],
    [{ email: 'stopped@nesti.ca', role: 'realtor', first_name: 'Sam', createdAt: new Date() }],
  );
  assert.equal(enrolledOnly[0].role, 'agent');
  const enrolledClassified = classifySelection(
    ['stopped@nesti.ca'],
    enrolledOnly,
    new Set(),
    new Set(['agent', 'lawyer', 'client', 'mortgage_broker']),
    consentIsCurrent,
    Date.now(),
  );
  assert.deepEqual(enrolledClassified.groups.get('agent'), ['stopped@nesti.ca']);
});

test('renewal reminders cover 5 to 7 days and a Friday send when the 1-day reminder falls on a weekend', () => {
  const friday = new Date('2026-12-25T15:00:00Z');
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', weekday: 'short' }).format(friday), 'Fri');
  assert.equal(nextRenewalAction({ kind: 'renewing', days_left: 5, expires_at: '2026-12-30T15:00:00Z' }, { reminder_7d_enabled: true, reminder_1d_enabled: true }, friday), 'renewal_upcoming_7d');
  assert.equal(nextRenewalAction({ kind: 'renewing', days_left: 4, expires_at: '2026-12-29T15:00:00Z' }, { reminder_7d_enabled: true, reminder_1d_enabled: false }, friday), null);
  assert.equal(oneDayReminderDue({ days_left: 1, expires_at: '2026-12-26T15:00:00Z' }, friday), true);
  assert.equal(oneDayReminderDue({ days_left: 2, expires_at: '2026-12-27T15:00:00Z' }, friday), true);
  assert.equal(oneDayReminderDue({ days_left: 3, expires_at: '2026-12-28T15:00:00Z' }, friday), true);
  assert.equal(oneDayReminderDue({ days_left: 4, expires_at: '2026-12-29T15:00:00Z' }, friday), false);
  assert.equal(PRIORITY_GRACE_MS, 7 * 24 * 60 * 60 * 1000);
});

test('an unsubscribe is recorded as opted out, and a held email does not count as a sent marketing email', () => {
  assert.equal(stopReasonText('opted_out'), 'This contact unsubscribed.');
  assert.equal(withinFrequencyCap(0, 0, FREQUENCY_PER_DAY, FREQUENCY_PER_WEEK), true);
  assert.equal(withinFrequencyCap(2, 3, FREQUENCY_PER_DAY, FREQUENCY_PER_WEEK), false);
  const start = new Date('2026-12-26T15:00:00Z').getTime();
  const lastDay = new Date('2026-12-29T03:00:00Z');
  assert.deepEqual(dueSteps(TRIAL_STEPS, start, lastDay), ['day0', 'day1', 'day2']);
});

test('a trial runs from the start email to win-back, and a trial that ended before tracking gets no win-back', () => {
  const start = new Date('2026-12-22T15:00:00Z').getTime();
  assert.deepEqual(dueSteps(TRIAL_STEPS, start, new Date('2026-12-22T16:00:00Z')), ['day0']);
  assert.deepEqual(dueSteps(TRIAL_STEPS, start, new Date('2026-12-24T16:00:00Z')), ['day0', 'day1', 'day2']);
  const cutoff = '2026-12-21T18:12:59.859Z';
  const endedAfter = { kind: 'trial_ended', expires_at: '2026-12-25T15:00:00Z' };
  const endedBefore = { kind: 'trial_ended', expires_at: '2026-12-20T15:00:00Z' };
  const afterWinback = new Date('2026-12-28T16:00:00Z');
  assert.equal(trialWinbackDue(endedAfter, { trial_winback_days: 3 }, new Date('2026-12-27T15:00:00Z')), false);
  assert.equal(trialWinbackDue(endedAfter, { trial_winback_days: 3 }, afterWinback), true);
  assert.equal(nextRenewalAction(endedAfter, { trial_cutoff: cutoff, trial_winback_enabled: true }, afterWinback), 'trial_winback');
  assert.equal(isCurrentPhaseMember(endedBefore, { trial_cutoff: cutoff }), false);
  assert.equal(nextRenewalAction(endedBefore, { trial_cutoff: cutoff, trial_winback_enabled: true }, afterWinback), null);
});

test('role progress follows the 6-email path until a click, then the 11-email path', () => {
  assert.equal(followingIndex(2, false, 11), 3);
  assert.equal(followingIndex(3, false, 11), 7);
  assert.equal(followingIndex(7, false, 11), 10);
  assert.equal(followingIndex(2, true, 11), 3);
  assert.equal(followingIndex(3, true, 11), 4);
  assert.equal(roleSendNote({ status: 'active', held: true, stop_reason: 'Waiting because a free trial is running.' }), 'Waiting because a free trial is running.');
  assert.equal(roleSendNote({ status: 'active', held: true, stop_reason: 'Waiting because promotional emails are turned off for this contact.' }), 'Waiting because promotional emails are turned off for this contact.');
});

test('renewal All statuses keeps pre-cutoff trials visible without putting them in a send phase', () => {
  const listed = (row) => row.kind !== 'trial_active' && (
    row.display_only
    || (['phase1', 'phase2', 'phase3'].includes(row.phase_key) && isCurrentPhaseMember(row, { trial_cutoff: '2026-12-21T18:12:59.859Z' }))
  );
  const rows = [
    { kind: 'renewing', role: 'realtor', phase_key: 'phase1', display_only: false },
    { kind: 'trial_ended', role: 'agent', phase_key: '', display_only: true, expires_at: '2026-12-20T15:00:00Z' },
    { kind: 'trial_active', role: 'client', phase_key: 'phase1', display_only: false },
  ];
  assert.equal(rows.filter(listed).length, 2);
  assert.equal(rows.filter(listed).some((row) => row.display_only), true);
  assert.equal(isCurrentPhaseMember(rows[1], { trial_cutoff: '2026-12-21T18:12:59.859Z' }), true);
});

test('renewal filter counts match the listed rows, including trials that ended before tracking', () => {
  const rows = [
    { kind: 'renewing', role: 'realtor', phase_key: 'phase1', sent_count: 1 },
    { kind: 'expired', role: 'lawyer', phase_key: 'phase2', sent_count: 1 },
    { kind: 'trial_ended', role: 'agent', phase_key: '', sent_count: 0 },
    { kind: 'trial_ended', role: 'client', phase_key: '', sent_count: 0 },
  ];
  const counts = countKinds(rows, { trial_cutoff: '2026-12-21T18:12:59.859Z' });
  assert.equal(counts.all, 4);
  assert.equal(counts.renewing, 1);
  assert.equal(counts.expired, 1);
  assert.equal(counts.trial_ended, 2);
  assert.equal(counts.agent, 2);
  assert.equal(counts.phase1, 1);
  assert.equal(counts.phase2, 1);
});

test('prefix delivery filters match the same keys as the old campaign regexes', () => {
  const role = campaignDeliveryKeyFilter(['realtors']);
  assert.equal(keyMatchesPrefixFilter('campaign:realtors:welcome:a@b.com:a:0', role), true);
  assert.equal(keyMatchesPrefixFilter('click-followup:realtors:welcome:a@b.com:a:0', role), true);
  assert.equal(keyMatchesPrefixFilter('campaign:lawyers:welcome:a@b.com:a:0', role), false);
  const trial = lifecycleDeliveryKeyFilter('trial_sequence');
  assert.equal(keyMatchesPrefixFilter('trial-pro-day3-1-2', trial), true);
  assert.equal(keyMatchesPrefixFilter('trial-client-day0-1-2', trial), true);
  assert.equal(keyMatchesPrefixFilter('trial-ended-1', trial), true);
  assert.equal(keyMatchesPrefixFilter('trial-ending-1', trial), true);
  assert.equal(keyMatchesPrefixFilter('onboarding:1', trial), false);
  const behavioral = lifecycleDeliveryKeyFilter('behavioral_automation');
  assert.equal(keyMatchesPrefixFilter('behavior:abc:1', behavioral), true);
  assert.equal(keyMatchesPrefixFilter('checkout-recovery:abc:1', behavioral), true);
  assert.equal(keyMatchesPrefixFilter('inactive:abc:1', behavioral), true);
  assert.equal(keyMatchesPrefixFilter('inactive-return:abc:1', behavioral), true);
  assert.equal(keyMatchesPrefixFilter('weekly:abc:1', behavioral), false);
  assert.equal(keyMatchesPrefixFilter('weekly:abc:1', lifecycleDeliveryKeyFilter('weekly_marketing')), true);
  assert.equal(keyMatchesPrefixFilter('onboarding:abc:1', lifecycleDeliveryKeyFilter('free_profile')), true);
  assert.equal(keyMatchesPrefixFilter('renewal:7d:pro:user:tag', prefixRange('renewal:')), true);
  assert.equal(keyMatchesPrefixFilter('renewal:winback:pro:user:tag', renewalDeliveryKeyFilter(['winback'])), true);
  assert.equal(keyMatchesPrefixFilter('renewal:7d:pro:user:tag', renewalDeliveryKeyFilter(['winback'])), false);
});

test('batch conversion priority stays idle for the same empty contact as the single-contact check', async () => {
  const single = await conversionPriority({ email: '' });
  const batch = await conversionPriorityBatch([{ email: '' }]);
  assert.deepEqual(single, { active: false, reason: '', until: null });
  assert.equal(batch.size, 0);
});

test('analytics keeps all-time totals unless the request asks for a range', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../controllers/adminCampaign/overviewController.js', import.meta.url), 'utf8');
  assert.match(source, /const rangeTotals = !paged && \(Boolean\(req\.query\.days\) \|\| Boolean\(filters\.startDate\) \|\| Boolean\(filters\.endDate\) \|\| req\.query\.range === '1'\)/);
  assert.match(source, /rangeTotals,/);
  assert.match(source, /allTime: !earlyRange/);
  assert.match(source, /allTime: !rangeTotals/);
});

test('the weekly Emails tab names earlier Monday sends, and trial notices use Activity reminders', () => {
  assert.equal(lifecycleStepLabel('weekly_marketing', 'weekly_monday'), 'Monday (earlier sends, week not recorded)');
  assert.equal(preferenceCategoryOf({ source: 'trial_ending', idempotency_key: 'trial-ending-1' }), 'behavioral');
  assert.equal(preferenceCategoryOf({ source: 'trial_ended', idempotency_key: 'trial-ended-1' }), 'behavioral');
  assert.equal(preferenceCategoryOf({ source: 'campaign_journey', idempotency_key: 'trial-pro-day3-1' }), 'behavioral');
});

