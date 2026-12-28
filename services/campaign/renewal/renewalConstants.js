export const RENEWAL_CAMPAIGN_KEY = 'subscription_renewal';
export const DAY = 24 * 60 * 60 * 1000;
export const ACTIVE_PAID_STATUS = 'active';
export const ACTIVE_STATUSES = ['active', 'trialing'];
export const EXPIRED_STATUSES = ['canceled', 'expired', 'incomplete_expired'];
export const CANCELED_STATUSES = ['canceled', 'expired', 'incomplete_expired'];
export const PAST_DUE_STATUSES = ['past_due', 'unpaid'];
export const TRIAL_KINDS = ['trial_active', 'trial_ended'];
export const TRIAL_DAYS = 3;
export const DEFAULT_TRIAL_WINBACK_DAYS = 3;

export const RENEWAL_STEP_IDS = [
  'trial_winback',
  'renewal_upcoming_7d',
  'renewal_upcoming_1d',
  'renewal_past_due',
  'renewal_expired',
  'cancellation_feedback',
  'cancellation_winback',
  'pro_upgrade_basic_to_standard',
  'pro_upgrade_standard_to_enterprise',
  'client_upgrade',
];

export const STEP_KEY = {
  trial_winback: 'trialwb',
  renewal_upcoming_7d: '7d',
  renewal_upcoming_1d: '1d',
  renewal_past_due: 'past_due',
  renewal_expired: 'expired',
  cancellation_feedback: 'cancel_feedback',
  cancellation_winback: 'winback',
  pro_upgrade_basic_to_standard: 'upgrade_pro_standard',
  pro_upgrade_standard_to_enterprise: 'upgrade_pro_enterprise',
  client_upgrade: 'upgrade_client',
};

export const STEP_FROM_KEY = {
  trialwb: 'trial_winback',
  '7d': 'renewal_upcoming_7d',
  '1d': 'renewal_upcoming_1d',
  past_due: 'renewal_past_due',
  expired: 'renewal_expired',
  cancel_feedback: 'cancellation_feedback',
  winback: 'cancellation_winback',
  upgrade_pro_standard: 'pro_upgrade_basic_to_standard',
  upgrade_pro_enterprise: 'pro_upgrade_standard_to_enterprise',
  upgrade_client: 'client_upgrade',
  upgrade: 'pro_upgrade_basic_to_standard',
};

export const STEP_PHASE = {
  trial_winback: 1,
  renewal_upcoming_7d: 1,
  renewal_upcoming_1d: 1,
  renewal_past_due: 1,
  renewal_expired: 2,
  cancellation_feedback: 2,
  cancellation_winback: 2,
  pro_upgrade_basic_to_standard: 3,
  pro_upgrade_standard_to_enterprise: 3,
  client_upgrade: 3,
  retired_upgrade: 3,
};

export const PHASE_META = {
  1: { phase: 1, key: 'phase1', label: 'Phase 1 · Trial & Renewal' },
  2: { phase: 2, key: 'phase2', label: 'Phase 2 · Retention & Win-Back' },
  3: { phase: 3, key: 'phase3', label: 'Phase 3 · Paid Upgrades' },
};

export const STEP_LABELS = {
  trial_winback: 'Trial win-back (3 days)',
  renewal_upcoming_7d: 'Renewal reminder (7 days)',
  renewal_upcoming_1d: 'Renewal reminder (1 day)',
  renewal_past_due: 'Payment past due recovery',
  renewal_expired: 'Membership expired',
  cancellation_feedback: 'Cancellation feedback & retention',
  cancellation_winback: 'Cancellation win-back (14 days)',
  pro_upgrade_basic_to_standard: 'Pro upgrade: Basic to Standard',
  pro_upgrade_standard_to_enterprise: 'Pro upgrade: Standard to Enterprise',
  client_upgrade: 'Client subscription upgrade',
  retired_upgrade: 'Retired Free to Basic upgrade',
};

export const LEGACY_STEPS = {
  pro_upgrade_free_to_basic: 'retired_upgrade',
  client_upgrade_free_to_basic: 'client_upgrade',
};

export const ROLE_LABELS = {
  agent: 'Agent',
  realtor: 'Agent',
  mortgage_broker: 'Broker',
  lawyer: 'Lawyer',
  client: 'Client',
  buyer: 'Buyer',
  seller: 'Seller',
  investor: 'Investor',
};

export const ROLE_PERSONALIZATION = {
  agent: 'Keep your buyer and seller leads, listings, storefront, referrals, and automated client nurturing working without interruption.',
  realtor: 'Keep your buyer and seller leads, listings, storefront, referrals, and automated client nurturing working without interruption.',
  mortgage_broker: 'Keep borrower qualification, mortgage inquiries, client intake, and professional partnerships moving smoothly.',
  lawyer: 'Keep documentation workflows, client intake, appointments, and professional referrals running seamlessly.',
  buyer: 'Keep your property discovery, financial readiness tools, professional matching, and personalized guidance active.',
  seller: 'Keep access to top professionals, property evaluations, and selling preparation tools.',
  investor: 'Keep your investment opportunities, NestPlan analytics, financial education, and property insights ready.',
  client: 'Keep your personalized property discovery, financial readiness tools, professional matching, and guidance active.',
};

export const PRO_SUB_FIELDS = 'user_id status plan_key billing_period current_period_end last_period_end cancel_at_period_end trial_start trial_end stripe_subscription_id last_purchase updatedAt';
export const CLIENT_SUB_FIELDS = 'user_id status tier billing_period current_period_end cancel_at_period_end stripe_subscription_id last_purchase updatedAt';
export const NO_STRIPE_SUBSCRIPTION = { $or: [{ stripe_subscription_id: { $in: [null, ''] } }, { stripe_subscription_id: { $exists: false } }] };

export function stepLabelFor(value) {
  const key = String(value || '').trim();
  if (STEP_LABELS[key]) return STEP_LABELS[key];
  const mapped = STEP_FROM_KEY[key];
  if (mapped && STEP_LABELS[mapped]) return STEP_LABELS[mapped];
  return key || 'Renewal email';
}

export function phaseMetaFor(stepIdOrPhase) {
  const num = typeof stepIdOrPhase === 'number' ? stepIdOrPhase : (STEP_PHASE[stepIdOrPhase] || 1);
  return PHASE_META[num] || PHASE_META[1];
}
