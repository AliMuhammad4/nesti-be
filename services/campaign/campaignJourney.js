import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';

export async function stopJourneys(email, { paid = false } = {}) {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return;
  const open = { $in: ['active', 'paused'] };
  const filter = paid
    ? { email: address, status: open }
    : { email: address, status: open, journey: 'acquisition' };
  await EmailCampaignEnrollment.updateMany(filter, { $set: { status: 'stopped' } });
}

export async function recordPaidInvoice(invoice) {
  const invoiceId = String(invoice?.id || '').trim();
  if (!invoiceId) return null;
  const customerId = String(invoice.customer || '').trim();
  const professional = customerId
    ? await Subscription.findOne({ stripe_customer_id: customerId }).select('user_id plan_key billing_period').lean()
    : null;
  const client = !professional && customerId
    ? await ClientSubscription.findOne({ stripe_customer_id: customerId }).select('user_id tier billing_period').lean()
    : null;
  const userId = professional?.user_id || client?.user_id;
  const user = userId ? await User.findById(userId).select('email acquisition role').lean() : null;
  await SubscriptionPayment.updateOne(
    { stripe_invoice_id: invoiceId },
    {
      $setOnInsert: {
        stripe_invoice_id: invoiceId,
        user_id: userId || null,
        amount_cents: Number(invoice.amount_paid || invoice.amount_due || 0),
        currency: invoice.currency || 'usd',
        billing_period: professional?.billing_period || client?.billing_period || '',
        plan_key: professional?.plan_key || client?.tier || '',
        audience: professional ? 'professional' : 'client',
        campaign_id: user?.acquisition?.campaign_id || '',
        step_id: user?.acquisition?.step_id || '',
        variant: user?.acquisition?.variant || '',
        paid_at: new Date(),
        billing_reason: String(invoice.billing_reason || ''),
      },
    },
    { upsert: true },
  );
  if (userId) {
    await CheckoutIntent.updateMany({ user_id: userId, status: 'open' }, { $set: { status: 'paid' } });
  }
  if (user?.email) await stopJourneys(user.email, { paid: true });
  return true;
}

export async function openCheckoutIntent(user, { planKey, billingPeriod, audience }) {
  if (!user?._id) return null;
  return CheckoutIntent.findOneAndUpdate(
    { user_id: user._id, status: 'open' },
    {
      $set: {
        plan_key: planKey || '',
        billing_period: billingPeriod || 'month',
        audience: audience || 'professional',
        campaign_id: user.acquisition?.campaign_id || '',
        step_id: user.acquisition?.step_id || '',
        variant: user.acquisition?.variant || '',
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
}
