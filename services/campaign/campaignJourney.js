import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import { readCampaignToken } from './campaignCore.js';
import { paymentCredit } from './campaignCredit.js';
import { invoiceIsStorefrontTemplate } from '../billing/storefrontTemplates/unlock.js';

const ID_PATTERN = /^[a-f0-9]{24}$/i;
const PLAN_RANK = { basic: 1, essential: 1, standard: 2, plus: 2, enterprise: 3, premium: 3, pro: 3 };

function planRank(plan) {
  return PLAN_RANK[String(plan || '').toLowerCase().replace(/^client_/, '')] || 0;
}

/** A refund cannot take more than the payment itself. */
export function refundedCentsFor(amountCents, charge) {
  return Math.min(Number(amountCents || 0), Math.max(0, Number(charge?.amount_refunded || 0)));
}

/** An open or lost dispute holds the disputed amount; a won dispute holds nothing. */
export function disputedCentsFor(amountCents, dispute, { closed = false } = {}) {
  const status = String(dispute?.status || '');
  const lost = closed && status !== 'won' && status !== 'warning_closed';
  const open = !closed && !['won', 'warning_closed'].includes(status);
  return open || lost ? Math.min(Number(amountCents || 0), Number(dispute?.amount || 0)) : 0;
}

/** The invoice's real paid time, falling back to when the invoice was created. */
export function invoicePaidAt(invoice, fallback = new Date()) {
  const seconds = Number(invoice?.status_transitions?.paid_at || 0) || Number(invoice?.created || 0);
  return seconds > 0 ? new Date(seconds * 1000) : fallback;
}

function invoiceChargeId(invoice) {
  const raw = invoice?.charge || invoice?.payments?.data?.[0]?.payment?.charge || '';
  return String(typeof raw === 'object' ? raw?.id || '' : raw || '');
}

export async function stopJourneys(email, { paid = false, userId = null, reason = '' } = {}) {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return;
  const open = { $in: ['active', 'paused'] };
  const filter = paid || reason
    ? { email: address, status: open }
    : { email: address, status: open, journey: { $in: ['acquisition', '', null] } };
  const patch = { status: 'stopped', stop_reason: reason || (paid ? 'paid' : 'signed_up') };
  if (userId) patch.user_id = userId;
  await EmailCampaignEnrollment.updateMany(filter, { $set: patch });
}

export function touchFromToken(token) {
  const data = token ? readCampaignToken(String(token)) : null;
  if (!data?.campaign_id) return null;
  return {
    campaign_id: String(data.campaign_id),
    step_id: String(data.step_id || ''),
    variant: String(data.variant || ''),
    link: data.link === 'free' ? 'free' : data.link === 'paid' ? 'paid' : '',
  };
}

function invoiceMetadata(invoice) {
  const candidates = [
    invoice?.subscription_details?.metadata,
    invoice?.parent?.subscription_details?.metadata,
    ...(invoice?.lines?.data || []).map((line) => line?.metadata),
    invoice?.metadata,
  ];
  return candidates.find((meta) => meta && (meta.user_id || meta.campaign_id)) || {};
}

function invoiceSubscriptionId(invoice) {
  const raw = invoice?.subscription || invoice?.parent?.subscription_details?.subscription || invoice?.lines?.data?.[0]?.subscription || '';
  return String(typeof raw === 'object' ? raw?.id || '' : raw || '');
}

async function payerFor(customerId, meta = {}) {
  const professional = customerId
    ? await Subscription.findOne({ stripe_customer_id: customerId }).select('user_id plan_key billing_period').lean()
    : null;
  const client = !professional && customerId
    ? await ClientSubscription.findOne({ stripe_customer_id: customerId }).select('user_id tier billing_period').lean()
    : null;
  let userId = professional?.user_id || client?.user_id || null;
  if (!userId && ID_PATTERN.test(String(meta.user_id || ''))) {
    userId = (await User.exists({ _id: String(meta.user_id) }))?._id || null;
  }
  return { userId, professional, client };
}

async function paymentTouch(userId, before, firstPayment) {
  return paymentCredit({ userId, paidAt: before, firstPayment });
}

async function settlePaidUser(userId, amountCents) {

  if (!userId) return;
  await CheckoutIntent.updateMany({ user_id: userId, status: 'open' }, { $set: { status: amountCents > 0 ? 'paid' : 'closed' } });
  if (amountCents <= 0) return;
  const user = await User.findById(userId).select('email').lean();
  if (user?.email) {
    await stopJourneys(user.email, { paid: true });
    const { stopAcquisitionOnConversion } = await import('../admin/salesCallQueueService.js');
    await stopAcquisitionOnConversion(user.email, 'paid').catch(() => {});
    const EnterpriseInquiry = (await import('../../models/EnterpriseInquiry.js')).default;
    const normAddr = String(user.email).trim().toLowerCase();
    await EnterpriseInquiry.updateMany(
      { email: new RegExp('^\\s*' + normAddr.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '\\s*$', 'i'), close_outcome: { $ne: 'won' } },
      { $set: { close_outcome: 'won', closed_at: new Date(), status: 'resolved', 'call_queue.status': 'cancelled' } },
    ).catch(() => {});
    await import('../admin/salesPipelineVersion.js').then((mod) => mod.bumpSalesPipelineVersion()).catch(() => {});
    await import('../admin/adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  }
}

async function earlierPaid(userId, paidAt, invoiceId) {
  if (!userId) return null;
  return SubscriptionPayment.findOne({
    user_id: userId,
    amount_cents: { $gt: 0 },
    paid_at: { $lt: paidAt },
    stripe_invoice_id: { $ne: invoiceId },
    purchase_type: { $ne: 'storefront_template' },
  }).sort({ paid_at: -1 }).select('plan_key').lean();
}

export function revenueKindFor({ amountCents, billingReason, planKey, previous }) {
  if (amountCents <= 0) return 'trial';
  if (!previous) return 'first';
  if (billingReason !== 'subscription_cycle' && planRank(planKey) > planRank(previous.plan_key) && previous.plan_key) return 'upgrade';
  return 'renewal';
}

async function revenueKind(userId, amountCents, billingReason, paidAt, planKey, invoiceId) {
  const previous = amountCents > 0 ? await earlierPaid(userId, paidAt, invoiceId) : null;
  return revenueKindFor({ amountCents, billingReason, planKey, previous });
}

export async function recordPaidInvoice(invoice) {
  const invoiceId = String(invoice?.id || '').trim();
  if (!invoiceId) return null;
  if (invoiceIsStorefrontTemplate(invoice)) return null;
  const customerId = String(typeof invoice.customer === 'object' ? invoice.customer?.id || '' : invoice.customer || '').trim();
  const meta = invoiceMetadata(invoice);
  if (meta.purchase_type === 'storefront_template') return null;
  const { userId, professional, client } = await payerFor(customerId, meta);
  if (!professional && !client && customerId) {
    const known = await SubscriptionPayment.exists({ stripe_customer_id: customerId });
    if (!known && !meta.plan_key && !meta.tier) return null;
  }
  const paidAt = invoicePaidAt(invoice);
  const amountCents = Number(invoice.amount_paid || 0);
  const billingReason = String(invoice.billing_reason || '');
  const planKey = professional?.plan_key || client?.tier || String(meta.plan_key || meta.tier || '');
  const kind = await revenueKind(userId, amountCents, billingReason, paidAt, planKey, invoiceId);
  const touch = await paymentTouch(userId, paidAt, kind === 'first' || kind === 'trial');
  const audience = professional ? 'professional' : client ? 'client' : meta.audience === 'client' || meta.tier ? 'client' : meta.plan_key ? 'professional' : 'client';
  const row = await SubscriptionPayment.findOneAndUpdate(
    { stripe_invoice_id: invoiceId },
    {
      $setOnInsert: {
        stripe_invoice_id: invoiceId,
        stripe_customer_id: customerId,
        stripe_subscription_id: invoiceSubscriptionId(invoice),
        stripe_charge_id: invoiceChargeId(invoice),
        user_id: userId || null,
        amount_cents: amountCents,
        currency: invoice.currency || 'usd',
        billing_period: professional?.billing_period || client?.billing_period || String(meta.billing_period || ''),
        plan_key: planKey,
        audience,
        campaign_id: touch?.campaign_id || '',
        original_campaign_id: touch?.original_campaign_id || '',
        step_id: touch?.step_id || '',
        variant: touch?.variant || '',
        link: touch?.link || '',
        revenue_kind: kind,
        paid_at: paidAt,
        billing_reason: billingReason,
        attribution_checked_at: userId ? paidAt : null,
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean();
  if (row && !row.user_id && userId) {
    await SubscriptionPayment.updateOne({ _id: row._id, user_id: null }, { $set: { user_id: userId, stripe_customer_id: row.stripe_customer_id || customerId } });
  }
  if (row && !row.stripe_charge_id && invoiceChargeId(invoice)) {
    await SubscriptionPayment.updateOne({ _id: row._id }, { $set: { stripe_charge_id: invoiceChargeId(invoice) } });
  }
  await settlePaidUser(userId, Number(row?.amount_cents ?? amountCents));
  return true;
}

async function paymentForCharge({ invoiceId = '', chargeId = '', customerId = '' }) {
  if (invoiceId) {
    const byInvoice = await SubscriptionPayment.findOne({ stripe_invoice_id: invoiceId }).lean();
    if (byInvoice) return byInvoice;
  }
  if (chargeId) {
    const byCharge = await SubscriptionPayment.findOne({ stripe_charge_id: chargeId }).lean();
    if (byCharge) return byCharge;
  }
  if (customerId && !invoiceId) {
    return SubscriptionPayment.findOne({ stripe_customer_id: customerId, amount_cents: { $gt: 0 } }).sort({ paid_at: -1 }).lean();
  }
  return null;
}

function idOf(value) {
  return String(typeof value === 'object' ? value?.id || '' : value || '').trim();
}

/** A refund lowers the payment's net amount. Returns false when the charge is not a plan payment. */
export async function recordChargeRefund(charge) {
  const payment = await paymentForCharge({ invoiceId: idOf(charge?.invoice), chargeId: idOf(charge?.id) });
  if (!payment) return false;
  const refunded = refundedCentsFor(payment.amount_cents, charge);
  await SubscriptionPayment.updateOne(
    { _id: payment._id },
    { $set: { refunded_cents: refunded, refunded_at: refunded ? new Date() : null, stripe_charge_id: payment.stripe_charge_id || idOf(charge?.id) } },
  );
  return true;
}

/** An open or lost dispute holds back the disputed amount; a won dispute releases it. */
export async function recordDispute(dispute, { closed = false } = {}) {
  const chargeId = idOf(dispute?.charge);
  let invoiceId = '';
  if (chargeId && !await SubscriptionPayment.exists({ stripe_charge_id: chargeId })) {
    try {
      const { getStripeClient } = await import('../billing/stripeClient.js');
      const charge = await getStripeClient().charges.retrieve(chargeId);
      invoiceId = idOf(charge?.invoice);
    } catch {
      invoiceId = '';
    }
  }
  const payment = await paymentForCharge({ invoiceId, chargeId });
  if (!payment) return false;
  const status = String(dispute?.status || '');
  await SubscriptionPayment.updateOne(
    { _id: payment._id },
    { $set: { dispute_status: status, disputed_cents: disputedCentsFor(payment.amount_cents, dispute, { closed }), stripe_charge_id: payment.stripe_charge_id || chargeId } },
  );
  return true;
}

export async function backfillPaymentAttribution({ customerId = '', limit = 50 } = {}) {
  const scope = customerId ? { stripe_customer_id: String(customerId) } : {};
  const rows = await SubscriptionPayment.find({
    ...scope,
    $or: [
      { user_id: null, stripe_customer_id: { $gt: '' } },
      { user_id: { $ne: null }, campaign_id: '', attribution_checked_at: null },
    ],
  })
    .sort({ paid_at: -1 })
    .limit(limit)
    .lean();
  let filled = 0;
  for (const row of rows) {
    let userId = row.user_id;
    const payer = userId ? null : await payerFor(row.stripe_customer_id);
    if (!userId) userId = payer?.userId || null;
    if (!userId) continue;
    const set = { attribution_checked_at: new Date() };
    if (!row.user_id) {
      set.user_id = userId;
      if (!row.plan_key) set.plan_key = payer?.professional?.plan_key || payer?.client?.tier || '';
      if (!row.billing_period) set.billing_period = payer?.professional?.billing_period || payer?.client?.billing_period || '';
      if (payer?.professional) set.audience = 'professional';
    }
    const paidAt = row.paid_at || row.createdAt || new Date();
    const kind = row.revenue_kind || await revenueKind(userId, Number(row.amount_cents || 0), row.billing_reason || '', paidAt, row.plan_key, row.stripe_invoice_id);
    if (!row.revenue_kind) set.revenue_kind = kind;
    if (!row.campaign_id) {
      const touch = await paymentTouch(userId, paidAt, kind === 'first' || kind === 'trial');
      if (touch) Object.assign(set, { campaign_id: touch.campaign_id, original_campaign_id: touch.original_campaign_id || '', step_id: touch.step_id, variant: touch.variant, link: touch.link });
    }
    const result = await SubscriptionPayment.updateOne({ _id: row._id, campaign_id: row.campaign_id || '', user_id: row.user_id || null }, { $set: set });
    if (!result.modifiedCount) continue;
    filled += 1;
    if (!row.user_id) await settlePaidUser(userId, Number(row.amount_cents || 0));
  }
  return filled;
}

/** Checkout credit: the last campaign clicked in the last 30 days, else a signed token whose campaign was clicked. */
export async function checkoutTouch(user, token) {
  const fromToken = touchFromToken(token);
  const credit = await paymentCredit({ userId: user?._id, email: user?.email, paidAt: new Date(), firstPayment: true }).catch(() => null);
  if (credit?.campaign_id) return { campaign_id: credit.campaign_id, step_id: credit.step_id || '', variant: credit.variant || '', link: credit.link || '' };
  if (!fromToken) return null;
  const { lastClickCredit } = await import('./campaignCredit.js');
  const click = await lastClickCredit({ email: user?.email, campaignIds: [fromToken.campaign_id] }).catch(() => null);
  return click ? fromToken : null;
}

export async function openCheckoutIntent(user, { planKey, billingPeriod, audience, touch = null }) {
  if (!user?._id) return null;
  const clicked = await paymentCredit({ userId: user._id, email: user.email, paidAt: new Date(), firstPayment: true }).catch(() => null);
  const source = clicked?.campaign_id ? clicked : touch?.campaign_id ? touch : null;
  const set = {
    plan_key: planKey || '',
    billing_period: billingPeriod || 'month',
    audience: audience || 'professional',
  };
  if (source) Object.assign(set, { campaign_id: source.campaign_id || '', step_id: source.step_id || '', variant: source.variant || '', link: source.link || '' });
  return CheckoutIntent.findOneAndUpdate(
    { user_id: user._id, status: 'open' },
    { $set: set },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
}
