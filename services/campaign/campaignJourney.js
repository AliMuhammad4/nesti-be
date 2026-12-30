import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { readCampaignToken } from './campaignCore.js';

const ID_PATTERN = /^[a-f0-9]{24}$/i;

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

async function touchForUser(userId, before, meta = {}) {
  const intent = userId
    ? await CheckoutIntent.findOne({ user_id: userId, campaign_id: { $gt: '' }, createdAt: { $lte: before } })
      .sort({ updatedAt: -1 })
      .select('campaign_id step_id variant link')
      .lean()
    : null;
  if (intent) return { campaign_id: intent.campaign_id, step_id: intent.step_id || '', variant: intent.variant || '', link: intent.link || '' };
  if (meta.campaign_id) {
    return { campaign_id: String(meta.campaign_id), step_id: String(meta.step_id || ''), variant: String(meta.variant || ''), link: '' };
  }
  if (!userId) return null;
  const user = await User.findById(userId).select('acquisition').lean();
  const acquisition = user?.acquisition;
  if (!acquisition?.campaign_id) return null;
  return { campaign_id: acquisition.campaign_id, step_id: acquisition.step_id || '', variant: acquisition.variant || '', link: acquisition.link || '' };
}

const RENEWAL_ATTRIBUTION_MS = 30 * 24 * 60 * 60 * 1000;

async function recentRenewalTouch(userId, before) {
  if (!userId) return null;
  const end = new Date(before);
  if (Number.isNaN(end.getTime())) return null;
  const user = await User.findById(userId).select('email').lean();
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) return null;
  const since = new Date(end.getTime() - RENEWAL_ATTRIBUTION_MS);
  const event = await CampaignEvent.findOne({
    campaign_id: 'subscription_renewal',
    email,
    kind: { $in: ['sent', 'clicked', 'queued'] },
    createdAt: { $gte: since, $lte: end },
  }).sort({ createdAt: -1 }).select('step_id variant createdAt occurred_at').lean();
  if (!event) return null;
  return { step_id: event.step_id || '', variant: event.variant || 'a', at: new Date(event.createdAt || event.occurred_at) };
}

async function paymentTouch(userId, before, meta = {}) {
  const renewal = await recentRenewalTouch(userId, before);
  if (renewal) {
    const intent = userId
      ? await CheckoutIntent.findOne({ user_id: userId, campaign_id: { $gt: '' }, createdAt: { $lte: before } })
        .sort({ updatedAt: -1 })
        .select('campaign_id updatedAt createdAt')
        .lean()
      : null;
    const intentAt = intent ? new Date(intent.updatedAt || intent.createdAt || 0).getTime() : 0;
    const fresherAcquisition = intent && intent.campaign_id !== 'subscription_renewal' && intentAt > renewal.at.getTime();
    if (!fresherAcquisition) {
      return { campaign_id: 'subscription_renewal', step_id: renewal.step_id, variant: renewal.variant, link: '' };
    }
  }
  return touchForUser(userId, before, meta);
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

async function revenueKind(userId, amountCents, billingReason, paidAt) {
  if (amountCents <= 0) return 'trial';
  if (billingReason === 'subscription_cycle') return 'renewal';
  if (!userId) return 'first';
  const earlier = await SubscriptionPayment.exists({ user_id: userId, amount_cents: { $gt: 0 }, paid_at: { $lt: paidAt } });
  return earlier ? 'renewal' : 'first';
}

export async function recordPaidInvoice(invoice) {
  const invoiceId = String(invoice?.id || '').trim();
  if (!invoiceId) return null;
  const customerId = String(typeof invoice.customer === 'object' ? invoice.customer?.id || '' : invoice.customer || '').trim();
  const meta = invoiceMetadata(invoice);
  const { userId, professional, client } = await payerFor(customerId, meta);
  const paidAt = new Date();
  const amountCents = Number(invoice.amount_paid || 0);
  const billingReason = String(invoice.billing_reason || '');
  const touch = await paymentTouch(userId, paidAt, meta);
  const audience = professional ? 'professional' : client ? 'client' : meta.audience === 'client' || meta.tier ? 'client' : meta.plan_key ? 'professional' : 'client';
  const row = await SubscriptionPayment.findOneAndUpdate(
    { stripe_invoice_id: invoiceId },
    {
      $setOnInsert: {
        stripe_invoice_id: invoiceId,
        stripe_customer_id: customerId,
        stripe_subscription_id: invoiceSubscriptionId(invoice),
        user_id: userId || null,
        amount_cents: amountCents,
        currency: invoice.currency || 'usd',
        billing_period: professional?.billing_period || client?.billing_period || String(meta.billing_period || ''),
        plan_key: professional?.plan_key || client?.tier || String(meta.plan_key || meta.tier || ''),
        audience,
        campaign_id: touch?.campaign_id || '',
        step_id: touch?.step_id || '',
        variant: touch?.variant || '',
        link: touch?.link || '',
        revenue_kind: await revenueKind(userId, amountCents, billingReason, paidAt),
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
  await settlePaidUser(userId, Number(row?.amount_cents ?? amountCents));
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
    if (!row.campaign_id) {
      const touch = await paymentTouch(userId, row.paid_at || row.createdAt || new Date());
      if (touch) Object.assign(set, { campaign_id: touch.campaign_id, step_id: touch.step_id, variant: touch.variant, link: touch.link });
    }
    if (!row.revenue_kind) set.revenue_kind = await revenueKind(userId, Number(row.amount_cents || 0), row.billing_reason || '', row.paid_at || row.createdAt || new Date());
    const result = await SubscriptionPayment.updateOne({ _id: row._id, campaign_id: row.campaign_id || '', user_id: row.user_id || null }, { $set: set });
    if (!result.modifiedCount) continue;
    filled += 1;
    if (!row.user_id) await settlePaidUser(userId, Number(row.amount_cents || 0));
  }
  return filled;
}

export async function openCheckoutIntent(user, { planKey, billingPeriod, audience, touch = null }) {
  if (!user?._id) return null;
  const source = touch?.campaign_id ? touch : user.acquisition?.campaign_id ? user.acquisition : null;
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
