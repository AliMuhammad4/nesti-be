/** Server-owned recurring amounts. Checkout does not read a Stripe product catalog. */

export function normalizeBillingPeriod(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'year' || raw === 'annual' || raw === 'yearly') return 'year';
  return 'month';
}

export function chargeForPlan(plan, billingPeriod) {
  const period = normalizeBillingPeriod(billingPeriod);
  const monthly = Number(plan?.amount);
  const annual = Number(plan?.annual_amount);
  const amount = period === 'year' && Number.isFinite(annual) ? annual : monthly;
  return {
    billingPeriod: period,
    amount,
    interval: period === 'year' ? 'year' : 'month',
    currency: String(plan?.currency || 'usd').trim().toLowerCase() || 'usd',
  };
}

export async function chargeForPlanWithPromotion(plan, billingPeriod) {
  const charge = chargeForPlan(plan, billingPeriod);
  if (charge.billingPeriod !== 'year') return charge;
  const { default: CampaignPromotion } = await import('../../models/CampaignPromotion.js');
  if (CampaignPromotion.db?.readyState !== 1) return charge;
  const row = await CampaignPromotion.findOne({ key: 'annual', active: true }).lean();
  const percent = Number(row?.annual_percent_off);
  if (!row || !Number.isFinite(percent) || percent === 20) return charge;
  const now = Date.now();
  if (row.starts_at && new Date(row.starts_at).getTime() > now) return charge;
  if (row.ends_at && new Date(row.ends_at).getTime() < now) return charge;
  const monthly = Number(plan?.amount);
  if (!Number.isFinite(monthly)) return charge;
  return { ...charge, amount: Math.round(monthly * 12 * (100 - percent) / 100) };
}

export function recurringPriceData({ name, amount, currency, interval, description }) {
  return {
    currency: currency || 'usd',
    unit_amount: amount,
    recurring: { interval: interval === 'year' ? 'year' : 'month' },
    product_data: {
      name,
      ...(description ? { description } : {}),
    },
  };
}

/** Stripe rejects a trial end that is less than about 48 hours away. */
export function trialEndUnix(trialEnd) {
  const end = trialEnd ? new Date(trialEnd) : null;
  if (!end || Number.isNaN(end.getTime()) || end.getTime() <= Date.now()) return null;
  const unix = Math.floor(end.getTime() / 1000);
  // Stripe rejects trial_end values sooner than 48 hours. Do not extend a short
  // remaining trial; convert to paid immediately instead.
  const minimum = Math.floor(Date.now() / 1000) + 48 * 60 * 60;
  return unix >= minimum ? unix : null;
}

export async function createRecurringPrice(stripe, { name, amount, currency, interval, metadata }) {
  return stripe.prices.create({
    currency: currency || 'usd',
    unit_amount: amount,
    active: true,
    recurring: { interval: interval === 'year' ? 'year' : 'month' },
    product_data: { name },
    metadata: metadata || {},
  });
}
