import test from 'node:test';
import assert from 'node:assert/strict';
import { reducedIndexes, campaignByKey, stepsFor } from '../services/campaign/campaignCatalog.js';
import { followingIndex } from '../services/campaign/campaignRunner.js';
import { consentIsCurrent, campaignToken, readCampaignToken, MARKETING_SOURCES, IMPLIED_CONSENT_MS } from '../services/campaign/campaignCore.js';
import { renderCampaignEmail } from '../services/campaign/campaignMail.js';
import { acquisitionFromPayload } from '../services/auth/signupService.js';
import { chargeForPlan, chargeForPlanWithPromotion } from '../services/billing/planPrices.js';
import { BILLING_PLANS } from '../services/billing/plans.js';
import { buildCredentialGate } from '../services/credentials/credentialGate.js';
import { planFromInternalNext, shouldStartClientCheckout } from '../../frontend/src/lib/emailedPlan.js';
import { canEnrollAddress, dailyCapForRates, nextWeekdayWindow, recoveryCopy, zoneForRegion } from '../services/campaign/campaignSchedule.js';
import { greetingName } from '../services/campaign/contactName.js';
import { normalizeImportRow } from '../services/campaign/prospectImport.js';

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
  assert.match(live.html, /#0a6b3a|#004b25/);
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
