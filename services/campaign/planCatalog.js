import { BILLING_PLANS } from '../billing/plans.js';
import { CLIENT_PLANS, canonicalClientTier } from '../client/plans.js';

export const PROFESSIONAL_PLAN_CARDS = [
  {
    id: 'basic',
    name: 'Basic',
    badge: '',
    tagline: 'Your Leads. Your CRM. Powered by AI.',
    description: 'Transform your existing website into an intelligent lead-capturing system. Qualify prospects, organize your contacts, and identify your most valuable opportunities.',
    features: [
      'AI lead chatbot',
      'Full CRM',
      'Lead qualification and scoring',
      'Up to 150 leads',
      'Essential lead management tools',
      'Integration with an existing website',
    ],
    featured: false,
    monthly: BILLING_PLANS.basic.display_amount,
    annual: BILLING_PLANS.basic.annual_display_amount,
  },
  {
    id: 'standard',
    name: 'Standard',
    badge: 'MOST POPULAR | BEST VALUE',
    tagline: 'Your Website. Your AI. Your Growth Engine.',
    description: 'Build your professional online presence, attract new opportunities, and manage unlimited leads with a connected AI-powered website, CRM, and automation platform.',
    features: [
      'Everything in Basic',
      'Unlimited leads',
      'Professional website builder',
      'Customizable website templates',
      'RAVI studio customization',
      'Advanced lead nurturing',
      'Professional referral network',
      'Appointment and inquiry management',
      'Enhanced analytics',
    ],
    featured: true,
    monthly: BILLING_PLANS.standard.display_amount,
    annual: BILLING_PLANS.standard.annual_display_amount,
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    badge: 'THE COMPLETE AI EXPERIENCE',
    tagline: 'Your Own AI Team. Available 24/7.',
    description: 'Combine your AI-powered website, lead chatbot, CRM, automated workflows, and intelligent AI voice agent into one complete, connected business solution.',
    features: [
      'Everything in Standard',
      'Dedicated AI voice agent',
      'Automated call assistance',
      'Call history and transcription',
      'Advanced AI-powered workflows',
      'Premium analytics and business insights',
    ],
    featured: false,
    monthly: BILLING_PLANS.enterprise.display_amount,
    annual: BILLING_PLANS.enterprise.annual_display_amount,
  },
];

export const CLIENT_PLAN_CARDS = [
  {
    id: 'essential',
    name: 'Essential',
    badge: 'ESSENTIAL',
    tagline: 'Get answers to your real estate questions.',
    description: 'Designed for clients seeking everyday real estate guidance.',
    features: [
      'Real Estate Questions & Guidance',
      'Home Buying & Selling Education',
      'Mortgage & Financing Explanations',
      'Personalized Client Dashboard',
      'Property Goal Tracking',
      'Real Estate Planning Checklists',
      'Professional Discovery & Matching',
    ],
    featured: false,
    monthly: CLIENT_PLANS.essential.display_amount,
    annual: CLIENT_PLANS.essential.annual_display_amount,
  },
  {
    id: 'plus',
    name: 'Plus',
    badge: 'MOST POPULAR',
    tagline: 'Turn your goals into a personalized action plan.',
    description: 'Designed for buyers and sellers who want structured guidance, budgeting tools, and planning assistance.',
    features: [
      'Everything in Essential',
      'Personalized AI Real Estate Planning',
      'Advanced Budget & Affordability Tools',
      'Down Payment & Savings Goal Tracking',
      'Homeownership Readiness Guidance',
      'Personalized Real Estate Action Plans',
      'Property Preference Management',
      'Buyer, Seller & Investor Planning Tools',
      'AI-Assisted Property Decision Support',
      'Professional Matching & Referral Assistance',
    ],
    featured: true,
    monthly: CLIENT_PLANS.plus.display_amount,
    annual: CLIENT_PLANS.plus.annual_display_amount,
  },
  {
    id: 'premium',
    name: 'Premium',
    badge: 'COMPLETE EXPERIENCE',
    tagline: 'Explore advanced property and investment decisions.',
    description: 'Designed for clients seeking sophisticated property comparisons, financing scenarios, and investment planning.',
    features: [
      'Everything in Plus',
      'Advanced AI Real Estate Planning',
      'Personalized Buyer, Seller & Investor Workflows',
      'Detailed Property Comparison Assistance',
      'Advanced Investment Scenario Calculators',
      'Financing Scenario Exploration',
      'Expanded AI Planning Sessions',
      'Personalized Real Estate Action Plans',
      'Priority AI Assistance',
      'Closing Milestone Tracking',
      'Professional Coordination & Communication Tools',
    ],
    featured: false,
    monthly: CLIENT_PLANS.premium.display_amount,
    annual: CLIENT_PLANS.premium.annual_display_amount,
  },
];

export function planCardsForAudience(audience) {
  return audience === 'client' ? CLIENT_PLAN_CARDS : PROFESSIONAL_PLAN_CARDS;
}

export function planCardFor(audience, planKey) {
  const key = audience === 'client' ? (canonicalClientTier(planKey) || String(planKey || '')) : String(planKey || '').toLowerCase();
  return planCardsForAudience(audience).find((plan) => plan.id === key) || null;
}
