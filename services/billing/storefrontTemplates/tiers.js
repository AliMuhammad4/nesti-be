/**
 * Five-tier ladder (Free → Basic → Standard → Premium → Elite).
 * Stripe template amounts stay $0 / $25 / $75 / $99.
 * Nesti plans include storefront tiers additively (see PLAN_INCLUDED_STOREFRONT_TIER_MAX).
 * Elite stays à-la-carte at $99 — never plan-included.
 */
export const STOREFRONT_TIER_ORDER = Object.freeze({
  free: 0,
  basic: 1,
  standard: 2,
  premium: 3,
  elite: 4,
});

/** Highest storefront template tier unlocked by each Nesti plan_key. */
export const PLAN_INCLUDED_STOREFRONT_TIER_MAX = Object.freeze({
  basic: 'free',
  standard: 'standard',
  enterprise: 'premium',
});

export const STOREFRONT_TEMPLATE_TIERS = {
  'agent-newcomer': {
    template_id: 'agent-newcomer',
    name: 'Newcomer Home Guide',
    tier: 'free',
    flagship: true,
    ladder_label: 'Newcomer Welcome',
    amount: 0,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-first-home': {
    template_id: 'agent-first-home',
    name: 'First Home Specialist',
    tier: 'standard',
    flagship: true,
    ladder_label: 'Lead Generation',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-commercial': {
    template_id: 'agent-commercial',
    name: 'Commercial Property Advisor',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-premium-estate': {
    template_id: 'agent-premium-estate',
    name: 'Premium Estate',
    tier: 'elite',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-neighborhood': {
    template_id: 'agent-neighborhood',
    name: 'Neighborhood',
    tier: 'premium',
    flagship: true,
    ladder_label: 'Smart Property Experience',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-realest-prime': {
    template_id: 'agent-realest-prime',
    name: 'Realest Prime',
    tier: 'elite',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-realest-path': {
    template_id: 'agent-realest-path',
    name: 'Realest Path',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-atelier': {
    template_id: 'agent-atelier',
    name: 'Premium Real Estate Agent',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-front-door': {
    template_id: 'agent-front-door',
    name: 'Front Door',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-open-place': {
    template_id: 'agent-open-place',
    name: 'Open Place',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-northmere': {
    template_id: 'agent-northmere',
    name: 'Northmere',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-ashford': {
    template_id: 'agent-ashford',
    name: 'Ashford',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-solenne': {
    template_id: 'agent-solenne',
    name: 'Solenne',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-metro': {
    template_id: 'agent-metro',
    name: 'Metro',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-aura': {
    template_id: 'agent-aura',
    name: 'Aura',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-drift': {
    template_id: 'agent-drift',
    name: 'Drift',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-frame': {
    template_id: 'agent-frame',
    name: 'Frame',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-kova': {
    template_id: 'agent-kova',
    name: 'Kova',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-sunlit': {
    template_id: 'agent-sunlit',
    name: 'Sunlit',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-solara': {
    template_id: 'agent-solara',
    name: 'Solara',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-fresh-start': {
    template_id: 'agent-fresh-start',
    name: 'Fresh Start',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-paper-seal': {
    template_id: 'agent-paper-seal',
    name: 'Paper & Seal',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-grove': {
    template_id: 'agent-grove',
    name: 'Grove',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-brickline': {
    template_id: 'agent-brickline',
    name: 'Brickline',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-halcyon': {
    template_id: 'agent-halcyon',
    name: 'Halcyon',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'agent-paloma': {
    template_id: 'agent-paloma',
    name: 'Paloma & Co.',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'agent',
  },
  'mortgage_broker-renewal': {
    template_id: 'mortgage_broker-renewal',
    name: 'Renewal and Refinance',
    tier: 'free',
    flagship: true,
    ladder_label: 'Professional Profile',
    amount: 0,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-classic': {
    template_id: 'mortgage_broker-classic',
    name: 'Mortgage Lead Storefront',
    tier: 'basic',
    flagship: true,
    ladder_label: 'Mortgage Advisor',
    amount: 2500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-first-home': {
    template_id: 'mortgage_broker-first-home',
    name: 'First Home Financing',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-commercial': {
    template_id: 'mortgage_broker-commercial',
    name: 'Commercial Financing',
    tier: 'elite',
    flagship: true,
    ladder_label: 'Investor Wealth Studio',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-investor': {
    template_id: 'mortgage_broker-investor',
    name: 'Investor Financing',
    tier: 'premium',
    flagship: true,
    ladder_label: 'Mortgage Intelligence',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-newcomer': {
    template_id: 'mortgage_broker-newcomer',
    name: 'Newcomer Mortgage Guide',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-clarity': {
    template_id: 'mortgage_broker-clarity',
    name: 'Clarity Mortgage Landing',
    tier: 'standard',
    flagship: true,
    ladder_label: 'Mortgage Calculator Hub',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-beacon': {
    template_id: 'mortgage_broker-beacon',
    name: 'Beacon Mortgage Homepage',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-ember': {
    template_id: 'mortgage_broker-ember',
    name: 'Ember Mortgage Homepage',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-northmere': {
    template_id: 'mortgage_broker-northmere',
    name: 'Northmere',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-kinetic': {
    template_id: 'mortgage_broker-kinetic',
    name: 'Pulse',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-ashford': {
    template_id: 'mortgage_broker-ashford',
    name: 'Ashford',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-solenne': {
    template_id: 'mortgage_broker-solenne',
    name: 'Solenne',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-spotlight': {
    template_id: 'mortgage_broker-spotlight',
    name: 'Spotlight Mortgage Homepage',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-aurora': {
    template_id: 'mortgage_broker-aurora',
    name: 'Aurora Mortgage Storefront',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-harborline': {
    template_id: 'mortgage_broker-harborline',
    name: 'Harborline Broker',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-oren': {
    template_id: 'mortgage_broker-oren',
    name: 'Oren',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-almanac': {
    template_id: 'mortgage_broker-almanac',
    name: 'Almanac',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-plinth': {
    template_id: 'mortgage_broker-plinth',
    name: 'Plinth',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-herbarium': {
    template_id: 'mortgage_broker-herbarium',
    name: 'Herbarium',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-postmark': {
    template_id: 'mortgage_broker-postmark',
    name: 'Postmark',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'mortgage_broker-tempo': {
    template_id: 'mortgage_broker-tempo',
    name: 'Tempo',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'mortgage_broker',
  },
  'lawyer-newcomer': {
    template_id: 'lawyer-newcomer',
    name: 'Newcomer Counsel',
    tier: 'free',
    flagship: true,
    ladder_label: 'Professional Profile',
    amount: 0,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-investor': {
    template_id: 'lawyer-investor',
    name: 'Investor Counsel',
    tier: 'basic',
    flagship: true,
    ladder_label: 'Modern Legal Practice',
    amount: 2500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-classic': {
    template_id: 'lawyer-classic',
    name: 'Real Estate Counsel',
    tier: 'standard',
    flagship: true,
    ladder_label: 'Closing Experience',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-first-home-closing': {
    template_id: 'lawyer-first-home-closing',
    name: 'First Home Closing',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-commercial': {
    template_id: 'lawyer-commercial',
    name: 'Commercial Real Estate Lawyer',
    tier: 'elite',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-seller-refinance': {
    template_id: 'lawyer-seller-refinance',
    name: 'Seller & Refinance Lawyer',
    tier: 'standard',
    amount: 7500,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-solenne': {
    template_id: 'lawyer-solenne',
    name: 'Solenne',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-justica': {
    template_id: 'lawyer-justica',
    name: 'Justica',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-mercer': {
    template_id: 'lawyer-mercer',
    name: 'Mercer',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-brooks': {
    template_id: 'lawyer-brooks',
    name: 'Brooks',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-lin': {
    template_id: 'lawyer-lin',
    name: 'Lin',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-halstead': {
    template_id: 'lawyer-halstead',
    name: 'Halstead',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-strata': {
    template_id: 'lawyer-strata',
    name: 'Strata',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-halvorsen': {
    template_id: 'lawyer-halvorsen',
    name: 'Halvorsen',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-solis': {
    template_id: 'lawyer-solis',
    name: 'Solis',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-halstead-law': {
    template_id: 'lawyer-halstead-law',
    name: 'Halstead Law',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-reid': {
    template_id: 'lawyer-reid',
    name: 'Reid',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-vance-law': {
    template_id: 'lawyer-vance-law',
    name: 'Vance Law',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-elena-vance': {
    template_id: 'lawyer-elena-vance',
    name: 'Elena Vance',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-bennett-property': {
    template_id: 'lawyer-bennett-property',
    name: 'Bennett Property Law',
    tier: 'premium',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-chambers': {
    template_id: 'lawyer-chambers',
    name: 'Premium Law Firm',
    tier: 'elite',
    flagship: true,
    ladder_label: 'Premier Legal Experience',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
  'lawyer-counsel': {
    template_id: 'lawyer-counsel',
    name: 'Modern Legal Consultant',
    tier: 'premium',
    flagship: true,
    ladder_label: 'Smart Legal Intake',
    amount: 9900,
    currency: 'usd',
    interval: 'month',
    professional_type: 'lawyer',
  },
};

export const FREE_TEMPLATE_IDS = new Set(
  Object.values(STOREFRONT_TEMPLATE_TIERS)
    .filter((template) => template.amount <= 0)
    .map((template) => template.template_id),
);

export function normalizeTemplateId(templateId) {
  return String(templateId || '').trim().toLowerCase();
}

export function getStorefrontTemplateTier(templateId) {
  return STOREFRONT_TEMPLATE_TIERS[normalizeTemplateId(templateId)] || null;
}

export function listStorefrontTemplateTiers() {
  return Object.values(STOREFRONT_TEMPLATE_TIERS);
}

export function isStorefrontTemplateFree(templateId) {
  return FREE_TEMPLATE_IDS.has(normalizeTemplateId(templateId));
}

export function isStorefrontTemplateFlagship(templateId) {
  return Boolean(getStorefrontTemplateTier(templateId)?.flagship);
}

export function listStorefrontFlagshipTemplates() {
  return listStorefrontTemplateTiers().filter((template) => template.flagship);
}

export function storefrontTemplateSupportsProfile(template, profile) {
  return Boolean(
    template
    && profile
    && String(template.professional_type || '') === String(profile.professional_type || ''),
  );
}

export function displayAmountForTemplate(template) {
  if (!template || template.amount <= 0) return 'Free';
  return `$${Math.round(template.amount / 100)}/mo`;
}

export function storefrontTierRank(tier) {
  const key = String(tier || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STOREFRONT_TIER_ORDER, key)
    ? STOREFRONT_TIER_ORDER[key]
    : 99;
}

export function maxStorefrontTierForPlan(planKey) {
  const key = String(planKey || '').trim().toLowerCase();
  return PLAN_INCLUDED_STOREFRONT_TIER_MAX[key] || 'free';
}

export function planIncludesStorefrontTemplateTier(planKey, templateTier) {
  return storefrontTierRank(templateTier) <= storefrontTierRank(maxStorefrontTierForPlan(planKey));
}

export function planLabelForStorefrontInclusion(planKey) {
  const key = String(planKey || '').trim().toLowerCase();
  if (key === 'enterprise') return 'Enterprise';
  if (key === 'standard') return 'Standard';
  if (key === 'basic') return 'Basic';
  return '';
}

export function lockedTemplateMessage(template) {
  if (String(template?.tier || '').toLowerCase() === 'elite') {
    return `${template.name} is an Elite template. Subscribe for ${template.amount / 100} USD/month before publishing. Elite is not included in Nesti plans.`;
  }
  return `${template.name} is a ${template.tier} template. Subscribe for ${template.amount / 100} USD/month before publishing, or upgrade your Nesti plan if this tier is included.`;
}
