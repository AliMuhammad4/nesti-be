import { BILLING_PLANS } from '../billing/plans.js';
import { MATCHING_ALLOWANCES } from '../billing/entitlements.js';
import { defaultCampaignContent } from './campaignCopy.js';

const DAY = 24 * 60 * 60 * 1000;

const STEPS = [
  { day: 0, id: 'd1', subject: 'The industry has changed. Have you?', cta: 'Discover My Membership', theme: 'opener' },
  { day: 2, id: 'd3', subject: 'The cost of doing everything manually', cta: 'Compare Memberships', theme: 'manual' },
  { day: 4, id: 'd5', subject: 'Meet RAVI, the AI that never clocks out', cta: 'Unlock AI Tools', theme: 'ravi' },
  { day: 6, id: 'd7', subject: 'Your next client or professional connection', cta: 'Unlock My Matches', theme: 'matches' },
  { day: 8, id: 'd9', subject: 'Premium storefronts and property planning', cta: 'Explore Premium Features', theme: 'premium' },
  { day: 10, id: 'd11', subject: 'Compare Nesti memberships', cta: 'Choose My Membership', theme: 'compare' },
  { day: 12, id: 'd13', subject: 'See what each membership includes', cta: 'Unlock My Recommended Plan', theme: 'value' },
  { day: 14, id: 'd15', subject: 'Save 20% with annual billing', cta: 'Claim My 20% Savings', theme: 'annual' },
  { day: 16, id: 'd17', subject: 'Experience Nesti before committing', cta: 'Start My Trial', theme: 'trial' },
  { day: 18, id: 'd19', subject: 'Your questions, answered', cta: 'Find My Ideal Membership', theme: 'objections' },
  { day: 20, id: 'd21', subject: 'A personal invitation from Ravinna Raveenthiran', cta: 'Become a Nesti Member', theme: 'founder' },
];

export const CAMPAIGNS = [
  { key: 'realtors', role: 'agent', audience: 'professional', recommended: 'standard', page: '/real-estate-agents' },
  { key: 'mortgage_brokers', role: 'mortgage_broker', audience: 'professional', recommended: 'standard', page: '/mortgage-brokers' },
  { key: 'lawyers', role: 'lawyer', audience: 'professional', recommended: 'standard', page: '/real-estate-lawyers' },
  { key: 'clients', role: 'client', audience: 'client', recommended: 'plus', page: '/clients' },
];

const ROLE_LINE = {
  agent: 'You are competing for the next client every day.',
  mortgage_broker: 'Borrowers compare you in minutes.',
  lawyer: 'Clients need a lawyer they can find and trust.',
  client: 'The right professional is closer than a cold search.',
};

export function campaignByKey(key) {
  return CAMPAIGNS.find((row) => row.key === key) || null;
}

export function stepsFor(campaign) {
  return STEPS.map((step) => ({
    ...step,
    cta: campaign.audience === 'client' && step.id === 'd17' ? 'Join Free' : step.cta,
    subject: defaultCampaignContent(campaign, step, 'a').subject,
  }));
}

export function nextStepDelayMs(fromIndex, toIndex) {
  const steps = STEPS;
  const from = steps[fromIndex]?.day || 0;
  const to = steps[toIndex]?.day || from;
  return Math.max(0, (to - from) * DAY);
}

export function reducedIndexes() {
  return STEPS.map((step, index) => ({ id: step.id, index })).filter((row) => ['d7', 'd15', 'd21'].includes(row.id)).map((row) => row.index);
}

export const SUBJECT_VARIANTS = {
  a: 'The industry has changed. Have you?',
  b: 'Your next client starts with Nesti.',
};
