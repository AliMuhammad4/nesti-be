import test from 'node:test';
import assert from 'node:assert/strict';
import { reducedIndexes, campaignByKey, stepsFor } from '../services/campaign/campaignCatalog.js';
import { followingIndex } from '../services/campaign/campaignRunner.js';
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
import { classifySelection, selectionEmails, selectionLimitMessage, SELECTION_LIMIT } from '../services/campaign/selectionPlan.js';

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
  const saved = acquisitionFromPayload({
    campaign_id: 'realtors',
    step_id: 'd15',
    variant: 'b',
    tier: 'standard',
    billing_period: 'year',
    campaign_token: 'tok',
  });
  assert.equal(saved.tier, 'standard');
  assert.equal(saved.billing_period, 'year');
  assert.equal(saved.token, 'tok');
  assert.ok(saved.first_touch_at instanceof Date);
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
  assert.match(opened.html, /\/email\/icon-home\.png/);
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
  assert.deepEqual(normalizeEmailStyle({ heading_size: 999, body_size: 'x', accent: 'neon', header: 'weird' }), { heading_font: 'sans', heading_size: 44, body_size: 15, accent: 'forest', header: 'band' });
});
