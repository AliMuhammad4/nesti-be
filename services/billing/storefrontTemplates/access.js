import PublicProfile from '../../../models/PublicProfile.js';
import { getEffectivePlan } from '../entitlements.js';
import { hasPaidProfessionalAccess } from '../subscriptionShared.js';
import {
  FREE_TEMPLATE_IDS,
  displayAmountForTemplate,
  getStorefrontTemplateTier,
  isStorefrontTemplateFree,
  listStorefrontTemplateTiers,
  lockedTemplateMessage,
  normalizeTemplateId,
  planIncludesStorefrontTemplateTier,
  planLabelForStorefrontInclusion,
  storefrontTemplateSupportsProfile,
} from './tiers.js';

const ACTIVE_TEMPLATE_SUBSCRIPTION_STATUSES = new Set([
  'active',
  'trialing',
]);

export function uniqueTemplateIds(ids = []) {
  return [...new Set((Array.isArray(ids) ? ids : []).map(normalizeTemplateId).filter(Boolean))];
}

export function isActiveTemplateSubscriptionStatus(status) {
  return ACTIVE_TEMPLATE_SUBSCRIPTION_STATUSES.has(String(status || '').trim().toLowerCase());
}

function addOneMonth(date) {
  const end = new Date(date);
  end.setMonth(end.getMonth() + 1);
  return end;
}

export function templatePurchasePeriodEnd(purchase = {}) {
  const start = purchase?.purchased_at ? new Date(purchase.purchased_at) : null;
  const startValid = start && !Number.isNaN(start.getTime());
  const explicit = purchase?.current_period_end ? new Date(purchase.current_period_end) : null;
  const explicitValid = explicit && !Number.isNaN(explicit.getTime());
  // A stored end that matches purchase time is not a billing cycle; treat it as monthly from purchase.
  if (explicitValid && startValid && (explicit.getTime() - start.getTime()) < 12 * 60 * 60 * 1000) {
    return addOneMonth(start);
  }
  if (explicitValid) return explicit;
  if (startValid) return addOneMonth(start);
  return null;
}

function latestPurchaseForTemplate(profile, templateId) {
  const purchases = Array.isArray(profile?.storefront?.template_purchases)
    ? profile.storefront.template_purchases
    : [];
  return purchases.reduce((latest, purchase) => {
    if (normalizeTemplateId(purchase?.template_id) !== templateId) return latest;
    if (!latest) return purchase;
    const purchasedAt = new Date(purchase.purchased_at || 0).getTime();
    const latestAt = new Date(latest.purchased_at || 0).getTime();
    return purchasedAt >= latestAt ? purchase : latest;
  }, null);
}

export function planGrantsStorefrontTemplateAccess(subscription, template) {
  if (!template || !subscription) return false;
  if (!hasPaidProfessionalAccess(subscription)) return false;
  const planKey = getEffectivePlan(subscription);
  return planIncludesStorefrontTemplateTier(planKey, template.tier);
}

export function serializePaidTemplateSubscriptions(profile, subscription = null) {
  const { templates } = serializeStorefrontTemplateEntitlements(profile, subscription);
  return templates
    .filter((template) => {
      if (Number(template.amount || 0) <= 0 || !template.subscription) return false;
      if (template.unlocked) return true;
      const status = String(template.subscription.status || '').trim().toLowerCase();
      if (status !== 'past_due' && status !== 'unpaid') return false;
      const purchase = latestPurchaseForTemplate(profile, template.template_id);
      return Boolean(String(purchase?.stripe_subscription_id || '').trim());
    })
    .map((template) => {
      const purchase = latestPurchaseForTemplate(profile, template.template_id);
      return {
        template_id: template.template_id,
        name: template.name,
        display_amount: template.display_amount,
        billing_interval: template.billing_interval || template.subscription.billing_interval || 'month',
        status: template.subscription.status,
        cancel_at_period_end: Boolean(template.subscription.cancel_at_period_end),
        current_period_end: template.subscription.current_period_end,
        manageable: Boolean(template.subscription.manageable),
        access_source: template.access_source,
        included_by_plan: Boolean(template.included_by_plan),
        plan_overlap: Boolean(template.plan_overlap),
        stripe_subscription_id: String(purchase?.stripe_subscription_id || '').trim(),
        stripe_invoice_id: String(purchase?.stripe_invoice_id || '').trim(),
      };
    });
}

export function templatePurchaseGrantsAccess(purchase = {}) {
  const subscriptionId = String(purchase.stripe_subscription_id || '').trim();
  if (!subscriptionId) return false;
  const status = String(purchase.subscription_status || '').trim().toLowerCase();
  const periodEnd = templatePurchasePeriodEnd(purchase);
  const now = Date.now();

  if (['past_due', 'unpaid', 'incomplete', 'canceled', 'cancelled', 'incomplete_expired', 'expired'].includes(status)) {
    return false;
  }
  if (periodEnd && periodEnd.getTime() <= now) return false;
  if (isActiveTemplateSubscriptionStatus(status || 'active')) return true;
  if (purchase.cancel_at_period_end && periodEnd && periodEnd.getTime() > now) return true;
  return false;
}

export function userHasStorefrontTemplateAccess(profile, templateId, subscription = null) {
  const normalizedTemplateId = normalizeTemplateId(templateId);
  if (!normalizedTemplateId) return false;
  const template = getStorefrontTemplateTier(normalizedTemplateId);
  if (!storefrontTemplateSupportsProfile(template, profile)) return false;
  if (isStorefrontTemplateFree(normalizedTemplateId)) return true;

  const purchases = Array.isArray(profile?.storefront?.template_purchases)
    ? profile.storefront.template_purchases
    : [];
  const purchased = purchases.some((purchase) => (
    normalizeTemplateId(purchase.template_id) === normalizedTemplateId
    && templatePurchaseGrantsAccess(purchase)
  ));
  if (purchased) return true;

  // Plan inclusion is additive — never revokes an active template purchase.
  return planGrantsStorefrontTemplateAccess(subscription, template);
}

export function serializeStorefrontTemplateEntitlements(profile, subscription = null) {
  const compatibleFreeTemplateIds = [...FREE_TEMPLATE_IDS].filter((templateId) => (
    storefrontTemplateSupportsProfile(getStorefrontTemplateTier(templateId), profile)
  ));
  const purchases = Array.isArray(profile?.storefront?.template_purchases)
    ? profile.storefront.template_purchases
    : [];
  const unlockedFromPurchases = uniqueTemplateIds(
    purchases
      .filter((purchase) => templatePurchaseGrantsAccess(purchase))
      .map((purchase) => purchase.template_id),
  );
  const planKey = subscription && hasPaidProfessionalAccess(subscription)
    ? getEffectivePlan(subscription)
    : '';
  const planLabel = planLabelForStorefrontInclusion(planKey);
  const unlockedFromPlan = uniqueTemplateIds(
    listStorefrontTemplateTiers()
      .filter((template) => (
        storefrontTemplateSupportsProfile(template, profile)
        && planIncludesStorefrontTemplateTier(planKey, template.tier)
        && !isStorefrontTemplateFree(template.template_id)
      ))
      .map((template) => template.template_id),
  );
  const unlockedTemplateIds = uniqueTemplateIds([
    ...compatibleFreeTemplateIds,
    ...unlockedFromPurchases,
    ...unlockedFromPlan,
  ]);

  const latestPurchaseByTemplate = new Map();
  purchases.forEach((purchase) => {
    const templateId = normalizeTemplateId(purchase.template_id);
    if (!templateId) return;
    const existing = latestPurchaseByTemplate.get(templateId);
    const purchasedAt = new Date(purchase.purchased_at || 0).getTime();
    const existingAt = new Date(existing?.purchased_at || 0).getTime();
    if (!existing || purchasedAt >= existingAt) {
      latestPurchaseByTemplate.set(templateId, purchase);
    }
  });

  return {
    packaging: {
      plan_key: planKey || null,
      included_through_tier: planKey ? (
        planKey === 'enterprise' ? 'premium'
          : planKey === 'standard' ? 'standard'
            : 'free'
      ) : 'free',
      elite_a_la_carte: true,
      elite_note: 'Elite templates stay $99/mo and are never included in Nesti plans.',
    },
    templates: listStorefrontTemplateTiers().map((template) => {
      const purchase = latestPurchaseByTemplate.get(template.template_id) || null;
      const hasSubscription = Boolean(String(purchase?.stripe_subscription_id || '').trim());
      const hasCheckout = Boolean(String(purchase?.stripe_checkout_session_id || '').trim());
      const rawStatus = String(purchase?.subscription_status || '').toLowerCase();
      const status = rawStatus === 'lifetime' ? 'active' : (rawStatus || (hasSubscription || hasCheckout ? 'active' : ''));
      const periodEnd = purchase ? templatePurchasePeriodEnd(purchase) : null;
      const purchaseUnlocks = unlockedFromPurchases.includes(template.template_id);
      const planUnlocks = unlockedFromPlan.includes(template.template_id);
      const freeUnlocks = compatibleFreeTemplateIds.includes(template.template_id);
      const unlocked = (
        storefrontTemplateSupportsProfile(template, profile)
        && unlockedTemplateIds.includes(template.template_id)
      );
      let accessSource = 'locked';
      if (freeUnlocks) accessSource = 'free';
      else if (purchaseUnlocks) accessSource = 'purchase';
      else if (planUnlocks) accessSource = 'plan';
      const planOverlap = Boolean(purchaseUnlocks && planUnlocks && hasSubscription);
      return {
        ...template,
        unlocked,
        access_source: accessSource,
        included_by_plan: planUnlocks,
        included_plan_label: planUnlocks ? planLabel : '',
        plan_overlap: planOverlap,
        display_amount: displayAmountForTemplate(template),
        billing_interval: template.interval || 'month',
        subscription: purchase && (hasSubscription || hasCheckout) ? {
          status,
          cancel_at_period_end: purchase.cancel_at_period_end === true,
          current_period_end: periodEnd,
          billing_interval: purchase.billing_interval || template.interval || 'month',
          legacy_lifetime: false,
          manageable: hasSubscription && isActiveTemplateSubscriptionStatus(status || 'active'),
        } : null,
      };
    }),
    unlocked_template_ids: unlockedTemplateIds,
  };
}

export async function ensureFreeStorefrontTemplateUnlock(profile) {
  profile.storefront = profile.storefront || {};
  const unlocked = uniqueTemplateIds(profile.storefront.unlocked_template_ids);
  let changed = false;
  FREE_TEMPLATE_IDS.forEach((templateId) => {
    if (!storefrontTemplateSupportsProfile(getStorefrontTemplateTier(templateId), profile)) return;
    if (!unlocked.includes(templateId)) {
      unlocked.push(templateId);
      changed = true;
    }
  });
  // Drop paid templates that no longer have an active monthly period or plan grant.
  // Callers that know the platform subscription should re-check with userHasStorefrontTemplateAccess(..., subscription).
  const nextUnlocked = unlocked.filter((templateId) => {
    if (isStorefrontTemplateFree(templateId)) return true;
    return userHasStorefrontTemplateAccess(profile, templateId);
  });
  if (nextUnlocked.length !== unlocked.length) changed = true;
  if (changed) {
    profile.storefront.unlocked_template_ids = nextUnlocked;
  }
  return changed;
}

export async function assertStorefrontTemplateAccess(userId, templateId, subscription = null) {
  const profile = await PublicProfile.findOne({ user_id: userId }).lean();
  if (!profile) return { ok: false, code: 404, message: 'Public profile not found.' };
  const template = getStorefrontTemplateTier(templateId);
  if (!template) return { ok: false, code: 400, message: 'Unsupported storefront template.' };
  if (!storefrontTemplateSupportsProfile(template, profile)) {
    return { ok: false, code: 400, message: 'This template is not available for your professional type.' };
  }
  if (userHasStorefrontTemplateAccess(profile, template.template_id, subscription)) return { ok: true };
  return {
    ok: false,
    code: 402,
    message: lockedTemplateMessage(template),
    template,
  };
}
