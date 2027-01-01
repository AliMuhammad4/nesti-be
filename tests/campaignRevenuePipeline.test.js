import test from 'node:test';
import assert from 'node:assert/strict';
import { invoicePaidAt, revenueKindFor, refundedCentsFor, disputedCentsFor } from '../services/campaign/campaignJourney.js';
import { netCents, clickedBeforeSignup } from '../services/campaign/campaignStats.js';
import { lastClickFromRows, firstPaymentCredit, laterPaymentCredit, CREDIT_WINDOW_MS } from '../services/campaign/campaignCredit.js';
import { invoiceIsStorefrontTemplate } from '../services/billing/storefrontTemplates/unlock.js';
import { PLAN_PAID_STATUSES } from '../services/campaign/leadSubscriptionSync.js';
import { isFailedDial, phonesMatch } from '../services/admin/salesCallQueueService.js';
import { complaintStopsCalls } from '../services/campaign/campaignLedger.js';
import { zoneForRegionKnown } from '../services/campaign/campaignSchedule.js';
import { isRoleCampaignKey } from '../services/campaign/campaignLeadSync.js';

const DAY = 24 * 60 * 60 * 1000;

test('a plan invoice keeps Stripe’s paid date, and a storefront template invoice is not plan revenue', () => {
  const paidAt = 1_735_689_600;
  const invoice = {
    id: 'in_plan_1',
    amount_paid: 9900,
    billing_reason: 'subscription_create',
    created: paidAt - 60,
    status_transitions: { paid_at: paidAt },
    metadata: { plan_key: 'standard' },
  };
  assert.equal(invoicePaidAt(invoice).toISOString(), new Date(paidAt * 1000).toISOString());
  assert.equal(invoiceIsStorefrontTemplate(invoice), false);
  assert.equal(invoiceIsStorefrontTemplate({ metadata: { purchase_type: 'storefront_template' } }), true);
});

test('click, signup, trial, payment, renewal, upgrade, refund and cancel follow the credit rules', () => {
  const signupAt = new Date('2026-12-20T12:00:00Z');
  const paidAt = new Date('2026-12-22T12:00:00Z');
  const clicks = [
    { campaign_id: 'realtors', email: 'pat@example.com', step_id: 'd1', variant: 'a', link: 'paid', createdAt: new Date(signupAt.getTime() - 2 * DAY) },
    { campaign_id: 'lawyers', email: 'pat@example.com', step_id: 'd3', variant: 'b', link: 'paid', createdAt: new Date(signupAt.getTime() - DAY) },
  ];
  const last = lastClickFromRows(clicks, signupAt);
  assert.equal(last.campaign_id, 'lawyers');

  const emailedOnly = clickedBeforeSignup(
    [{ campaign_id: 'lawyers', email: 'other@example.com', user_id: 'u2' }],
    clicks,
    new Map([['u2', signupAt.getTime()]]),
  );
  assert.equal(emailedOnly.length, 0);

  const signed = clickedBeforeSignup(
    [{ campaign_id: 'lawyers', email: 'pat@example.com', user_id: 'u1' }],
    clicks,
    new Map([['u1', signupAt.getTime()]]),
  );
  assert.equal(signed.length, 1);

  assert.equal(PLAN_PAID_STATUSES.includes('free_trial'), false);
  assert.equal(PLAN_PAID_STATUSES.includes('trialing'), true);

  const first = firstPaymentCredit({ click: last, paidAt });
  assert.equal(first.campaign_id, 'lawyers');
  assert.equal(revenueKindFor({ amountCents: 9900, billingReason: 'subscription_create', planKey: 'standard', previous: null }), 'first');

  const renewal = laterPaymentCredit({ won: first, renewalClick: null });
  assert.equal(renewal.campaign_id, 'lawyers');
  assert.equal(revenueKindFor({ amountCents: 9900, billingReason: 'subscription_cycle', planKey: 'standard', previous: { plan_key: 'standard' } }), 'renewal');

  const renewalClick = { campaign_id: 'subscription_renewal', step_id: 'r1', variant: 'a', link: 'paid' };
  const creditedRenewal = laterPaymentCredit({ won: first, renewalClick });
  assert.equal(creditedRenewal.campaign_id, 'subscription_renewal');
  assert.equal(creditedRenewal.original_campaign_id, 'lawyers');

  assert.equal(revenueKindFor({ amountCents: 19900, billingReason: 'subscription_update', planKey: 'enterprise', previous: { plan_key: 'standard' } }), 'upgrade');

  const refunded = refundedCentsFor(9900, { amount_refunded: 9900 });
  assert.equal(netCents({ amount_cents: 9900, refunded_cents: refunded, disputed_cents: 0 }), 0);
  assert.equal(disputedCentsFor(9900, { status: 'needs_response', amount: 9900 }, { closed: false }), 9900);
  assert.equal(disputedCentsFor(9900, { status: 'won', amount: 9900 }, { closed: true }), 0);

  const staleSignup = firstPaymentCredit({
    acquisition: { campaign_id: 'lawyers', first_touch_at: new Date(paidAt.getTime() - CREDIT_WINDOW_MS - DAY) },
    paidAt,
  });
  assert.equal(staleSignup, null);
});

test('call rules run: failed dials, permission, phones, regions, bounce and do-not-call scope', () => {
  assert.equal(isFailedDial({ voice_outcome: 'dial_failed' }), true);
  assert.equal(isFailedDial({ started_at: null, transcription_error_message: 'Twilio trial account can only call verified numbers' }), true);
  assert.equal(isFailedDial({ started_at: new Date(), transcription_error_message: 'rang without an answer' }), false);
  assert.equal(phonesMatch('+1 (416) 555-0100', '4165550100'), true);
  assert.equal(phonesMatch('4165550100', '6475550100'), false);
  assert.equal(zoneForRegionKnown(''), '');
  assert.equal(zoneForRegionKnown('Atlantis'), '');
  assert.equal(complaintStopsCalls('bounce'), false);
  assert.equal(complaintStopsCalls('complaint'), true);
  assert.equal(isRoleCampaignKey('realtors'), true);
  assert.equal(isRoleCampaignKey('subscription_renewal'), false);
});
