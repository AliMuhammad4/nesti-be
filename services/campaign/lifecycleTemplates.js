import CampaignTemplate from '../../models/CampaignTemplate.js';
import { absoluteAppUrl, publicAppOrigin } from '../email/publicAppOrigin.js';
import { clickUrl } from './campaignCore.js';
import { renderBrandedContentEmail } from './campaignMail.js';

export const LIFECYCLE_GROUP_KEYS = [
  'trial_sequence',
  'free_profile',
  'weekly_marketing',
  'behavioral_automation',
];

export const LIFECYCLE_GROUP_NAMES = {
  trial_sequence: 'Free trial conversion',
  free_profile: 'Free profile conversion',
  weekly_marketing: 'Weekly & founder emails',
  behavioral_automation: 'Behavioral automation',
};

export const ROLE_BENEFITS = {
  realtor: [
    'AI-powered buyer and seller lead generation and intelligent matching',
    'Customizable professional storefront showcasing your listings and expertise',
    'Automated client nurturing, referrals, and CRM pipeline management',
  ],
  mortgage_broker: [
    'Automated borrower qualification and structured mortgage inquiry intake',
    'Direct referral partnerships with realtors and real estate lawyers',
    '24/7 RAVI follow-up so no borrower inquiry goes unanswered',
  ],
  lawyer: [
    'Streamlined documentation collection and structured client intake',
    'Appointment scheduling and transaction workflow organization',
    'Direct professional referrals from realtors and mortgage brokers',
  ],
  buyer: [
    'Personalized property discovery aligned with your goals and budget',
    'Financial readiness tools and intelligent matching with vetted professionals',
    'Step-by-step guidance from RAVI throughout your buying journey',
  ],
  seller: [
    'Intelligent matching with experienced realtors and real estate lawyers',
    'Property evaluation insights and structured selling preparation tools',
    'Guided support from listing preparation through closing',
  ],
  investor: [
    'Curated investment opportunities and property performance insights',
    'NestPlan financial scenario modeling and investment education',
    'Direct access to investment-savvy realtors, brokers, and lawyers',
  ],
};

export const ROLE_FOCUS_LINE = {
  realtor: 'Built for realtors: attract qualified buyer and seller leads, showcase your listings on a customizable storefront, and automate referrals and client nurturing.',
  mortgage_broker: 'Built for mortgage brokers: streamline borrower qualification, capture mortgage inquiries, simplify client intake, and grow professional partnerships.',
  lawyer: 'Built for real estate lawyers: simplify documentation, organize client intake and appointments, and receive direct professional referrals.',
  buyer: 'Built for buyers: discover properties, strengthen your financial readiness, match with trusted professionals, and get personalized guidance.',
  seller: 'Built for sellers: connect with the right professionals, access property evaluations, and prepare your sale with confidence.',
  investor: 'Built for investors: evaluate investment opportunities with NestPlan, expand your financial education, and act on clear property insights.',
};

const CATALOG = {
  trial_sequence: [
    {
      id: 'day0',
      day: 0,
      timing: 'Immediately upon trial activation',
      schedule_days: 0,
      schedule_note: 'Immediately upon trial activation',
      subject: 'Welcome to Nesti. Your next chapter starts here.',
      preheader: 'Welcome to Nesti — where real estate meets intelligence.',
      body: 'Welcome to Nesti — where real estate meets intelligence.\n\nYou’ve taken the first step towards a smarter, more connected way of growing your business.\n\nDiscover AI-powered lead generation, intelligent matching, customizable storefronts, automated client nurturing and a powerful CRM, all within one connected ecosystem.\n\nYour AI assistant, RAVI, is ready to meet you.\n\nLet’s build something extraordinary.',
      cta: 'Explore My Dashboard',
      cta_path: '/dashboard',
    },
    {
      id: 'day1',
      day: 1,
      timing: 'Day 1',
      schedule_days: 1,
      schedule_note: 'Day 1 of free trial',
      subject: 'What if your business never missed another opportunity?',
      preheader: 'Meet RAVI, your AI assistant designed specifically for the real estate ecosystem.',
      body: 'Imagine having an intelligent assistant that helps engage potential clients, qualify inquiries and nurture relationships, even when you’re busy.\n\nMeet RAVI, your AI assistant designed specifically for the real estate ecosystem.\n\nSpend less time managing repetitive tasks and more time building meaningful client relationships.\n\nYour time is valuable. Make every opportunity count.',
      cta: 'Meet RAVI',
      cta_path: '/meet-ravi',
    },
    {
      id: 'day2',
      day: 2,
      timing: 'Day 2',
      schedule_days: 2,
      schedule_note: 'Day 2 of free trial',
      subject: 'Why pay for five different platforms when you could use Nesti?',
      preheader: 'One connected real estate ecosystem built around your professional goals.',
      body: 'A website. A CRM. Lead generation. Client nurturing. Professional networking.\n\nWhy manage disconnected platforms when your business could operate within one intelligent ecosystem?\n\nNesti brings these capabilities together through subscription options designed around your professional goals.\n\nBuild your brand. Discover opportunities. Strengthen relationships.\n\nOne platform. Greater possibilities.',
      cta: 'Compare Subscription Plans',
      cta_path: '/pricing',
    },
    {
      id: 'day3',
      day: 3,
      timing: 'Day 3',
      schedule_days: 3,
      schedule_note: 'Day 3 — free trial ends today',
      subject: 'Your Nesti free trial ends today.',
      preheader: 'Choose a subscription that aligns with your goals and keep building with Nesti.',
      body: 'Your Nesti free trial is ending today, but your journey towards a smarter business doesn’t have to.\n\nContinue exploring intelligent tools designed to help you attract clients, expand your network and streamline your professional workflow.\n\nChoose a subscription that aligns with your goals and keep building your future with Nesti.',
      cta: 'Activate My Subscription',
      cta_path: '/billing',
    },
  ],
  free_profile: [
    {
      id: 'now',
      day: 0,
      timing: 'Day 0',
      schedule_days: 0,
      schedule_note: 'Immediately upon free profile creation',
      subject: 'You’re officially part of the Nesti ecosystem.',
      preheader: 'Welcome to a new era of real estate.',
      body: 'Welcome to a new era of real estate.\n\nYour free Nesti profile is the beginning of a more connected professional experience.\n\nDiscover new connections, explore opportunities and build your presence within our growing ecosystem.\n\nThere’s an entire world of possibilities waiting for you.',
      cta: 'Explore My Profile',
      cta_path: '/dashboard',
    },
    {
      id: 'day2',
      day: 2,
      timing: 'Day 2',
      schedule_days: 2,
      schedule_note: 'Day 2 after profile creation',
      subject: 'Make your first impression unforgettable.',
      preheader: 'Complete your profile so Nesti can identify relevant connections for you.',
      body: 'Your Nesti profile is more than a digital introduction. It’s an opportunity to showcase your expertise, experience and professional identity.\n\nComplete your profile to help Nesti better understand your goals and identify relevant connections.\n\nThe right opportunities begin with the right introduction.',
      cta: 'Complete My Profile',
      cta_path: '/dashboard',
    },
    {
      id: 'day4',
      day: 4,
      timing: 'Day 4',
      schedule_days: 4,
      schedule_note: 'Day 4 after profile creation',
      subject: 'The right connection could change everything.',
      preheader: 'Discover a smarter way to build meaningful relationships within real estate.',
      body: 'What if discovering the right clients and professional partners didn’t depend entirely on cold outreach?\n\nNesti’s intelligent matching technology is designed to connect people based on their goals, preferences and professional needs.\n\nDiscover a smarter way to build meaningful relationships within real estate.',
      cta: 'Discover My Matches',
      cta_path: '/leads',
    },
    {
      id: 'day7',
      day: 7,
      timing: 'Day 7',
      schedule_days: 7,
      schedule_note: 'Day 7 after profile creation',
      subject: 'Your ambition shouldn’t have limits.',
      preheader: 'Unlock expanded matching opportunities, premium features and intelligent tools.',
      body: 'Your free Nesti profile is only the beginning.\n\nUnlock expanded client and professional matching opportunities, discover premium features and access intelligent tools designed to support your growth.\n\nThe bigger your goals, the more important it becomes to have the right technology supporting them.',
      cta: 'Unlock More Opportunities',
      cta_path: '/pricing',
    },
    {
      id: 'day10',
      day: 10,
      timing: 'Day 10',
      schedule_days: 10,
      schedule_note: 'Day 10 after profile creation',
      subject: 'Meet the AI assistant that works alongside you.',
      preheader: 'Discover how RAVI helps simplify conversations, engagement and daily workflows.',
      body: 'Growing your business shouldn’t mean spending every waking hour managing it.\n\nRAVI helps simplify conversations, client engagement and everyday workflows through intelligent AI capabilities.\n\nDiscover how Nesti can help you work smarter rather than simply working harder.',
      cta: 'Discover RAVI',
      cta_path: '/meet-ravi',
    },
    {
      id: 'day14',
      day: 14,
      timing: 'Day 14',
      schedule_days: 14,
      schedule_note: 'Day 14 after profile creation',
      subject: 'Free is a beginning. Discover what’s beyond it.',
      preheader: 'Compare free and paid Nesti subscriptions tailored to your role.',
      body: 'You’ve already taken the first step by joining Nesti.\n\nNow discover what you could unlock with a paid subscription:\n[Dynamic subscription benefits based on user role]\n\nChoose the experience that aligns with your ambition.',
      cta: 'Compare Free & Paid Plans',
      cta_path: '/pricing',
    },
    {
      id: 'day21',
      day: 21,
      timing: 'Day 21',
      schedule_days: 21,
      schedule_note: 'Day 21 — 20% first-year savings offer',
      subject: 'Unlock your next chapter with 20% savings.',
      preheader: 'Enjoy 20% savings on an eligible first-year Nesti subscription.',
      body: 'We’re excited to have you as part of the Nesti community.\n\nWhen you’re ready to take your experience further, enjoy 20% savings on an eligible first-year subscription.\n\nMore possibilities. More intelligent tools. A more connected real estate experience.',
      cta: 'Claim My First-Year Savings',
      cta_path: '/checkout?plan=standard&billing_period=year',
    },
    {
      id: 'day30',
      day: 30,
      timing: 'Day 30',
      schedule_days: 30,
      schedule_note: 'Day 30 — monthly activity summary',
      subject: '[First Name], here’s your month with Nesti.',
      preheader: 'A personalized look at your Nesti activity this month.',
      body: 'Here’s a personalized look at your Nesti activity this month:\n\n- Profile views: [Actual Profile Views]\n- Connections: [Actual Connections]\n- Matching activity: [Actual Matching Activity]\n- Remaining matching requests: [Actual Remaining Requests]\n\nYou’ve started building your presence within Nesti. Discover how upgrading could help you take your experience further.',
      cta: 'Explore My Upgrade Options',
      cta_path: '/pricing',
    },
  ],
  weekly_marketing: [
    {
      id: 'w1_monday',
      day: 1,
      timing: 'Week 1 · Monday 10 AM',
      schedule_days: 1,
      schedule_note: 'Week 1 · Monday 10:00 AM',
      subject: 'The future of real estate isn’t waiting.',
      preheader: 'Discover a smarter way to navigate the future of real estate.',
      body: 'The real estate industry is evolving.\n\nClients increasingly expect personalized experiences, faster communication and seamless access to the professionals they need.\n\nNesti was built to bring these experiences together through one intelligent real estate ecosystem.\n\nDiscover a smarter way to navigate the future of real estate.',
      cta: 'Discover Nesti',
      cta_path: '/dashboard',
    },
    {
      id: 'w1_wednesday',
      day: 3,
      timing: 'Week 1 · Wednesday 12 PM',
      schedule_days: 3,
      schedule_note: 'Week 1 · Wednesday 12:00 PM',
      subject: 'Meet the AI assistant built for real estate.',
      preheader: 'RAVI brings personalized AI capabilities to your everyday real estate experience.',
      body: 'Imagine having intelligent technology that helps manage inquiries, nurture relationships and support meaningful conversations.\n\nMeet RAVI.\n\nDesigned specifically for the real estate ecosystem, RAVI brings personalized AI capabilities to your everyday experience.\n\nThe future of real estate is intelligent.',
      cta: 'Meet RAVI',
      cta_path: '/meet-ravi',
    },
    {
      id: 'w1_friday',
      day: 5,
      timing: 'Week 1 · Friday 10 AM',
      schedule_days: 5,
      schedule_note: 'Week 1 · Friday 10:00 AM',
      subject: 'What is one additional client worth to you?',
      preheader: 'Make the technology behind your business work smarter.',
      body: 'One meaningful client relationship can create lasting professional opportunities.\n\nNesti helps professionals build their presence, engage inquiries and discover relevant connections through one intelligent platform.\n\nMake the technology behind your business work smarter.',
      cta: 'Compare Subscription Plans',
      cta_path: '/pricing',
    },
    {
      id: 'w2_monday',
      day: 8,
      timing: 'Week 2 · Monday 10 AM',
      schedule_days: 8,
      schedule_note: 'Week 2 · Monday 10:00 AM',
      subject: 'Great professionals deserve better technology.',
      preheader: 'Your expertise deserves an ecosystem built around it.',
      body: 'Expertise is what makes you exceptional. Technology should help amplify it.\n\nFrom intelligent matching to automated workflows, Nesti is designed to help real estate professionals spend more time doing what they do best.\n\nYour expertise deserves an ecosystem built around it.',
      cta: 'Explore Professional Tools',
      cta_path: '/dashboard',
    },
    {
      id: 'w2_wednesday',
      day: 10,
      timing: 'Week 2 · Wednesday 12 PM',
      schedule_days: 10,
      schedule_note: 'Week 2 · Wednesday 12:00 PM',
      subject: 'Your website should do more than look beautiful.',
      preheader: 'Discover Nesti’s customizable storefronts for real estate professionals.',
      body: 'A beautiful website creates a first impression. An intelligent website helps turn that impression into an opportunity.\n\nDiscover Nesti’s customizable storefronts, designed specifically for realtors, mortgage brokers and real estate lawyers.\n\nCombine your unique brand identity with intelligent client engagement tools.',
      cta: 'Explore Premium Storefronts',
      cta_path: '/dashboard/public-profile',
    },
    {
      id: 'w2_friday',
      day: 12,
      timing: 'Week 2 · Friday 10 AM',
      schedule_days: 12,
      schedule_note: 'Week 2 · Friday 10:00 AM',
      subject: 'Your next client could be one connection away.',
      preheader: 'Discover a more personalized approach to networking and client discovery.',
      body: 'Meaningful connections are at the heart of real estate.\n\nNesti’s intelligent matching system helps connect clients and professionals based on relevant goals, expertise and preferences.\n\nDiscover a more personalized approach to professional networking and client discovery.',
      cta: 'Unlock Intelligent Matching',
      cta_path: '/leads',
    },
    {
      id: 'w3_monday',
      day: 15,
      timing: 'Week 3 · Monday 10 AM',
      schedule_days: 15,
      schedule_note: 'Week 3 · Monday 10:00 AM',
      subject: 'The hidden cost of doing everything yourself.',
      preheader: 'Reclaim your time with intelligent automation and client management tools.',
      body: 'How much time do you spend responding to inquiries, following up with potential clients and managing repetitive tasks?\n\nYour time is one of your most valuable resources.\n\nNesti brings intelligent automation and client management tools together to help you reclaim it.',
      cta: 'Discover Intelligent Automation',
      cta_path: '/dashboard',
    },
    {
      id: 'w3_wednesday',
      day: 17,
      timing: 'Week 3 · Wednesday 12 PM',
      schedule_days: 17,
      schedule_note: 'Week 3 · Wednesday 12:00 PM',
      subject: 'What happens to your leads when you’re busy?',
      preheader: 'Stay connected to opportunities even when your schedule is full.',
      body: 'Potential clients don’t always reach out during convenient hours.\n\nNesti’s AI-powered lead-generation chatbots and voice agents are designed to help engage inquiries, collect relevant information and support your client nurturing process.\n\nStay connected to opportunities, even when your schedule is full.',
      cta: 'Explore AI Chatbots & Voice Agents',
      cta_path: '/meet-ravi',
    },
    {
      id: 'w3_friday',
      day: 19,
      timing: 'Week 3 · Friday 10 AM',
      schedule_days: 19,
      schedule_note: 'Week 3 · Friday 10:00 AM',
      subject: 'Stop paying for disconnected platforms.',
      preheader: 'Bring your CRM, website, lead generation and network into one ecosystem.',
      body: 'Your CRM, website, lead generation and professional network shouldn’t feel like separate businesses to manage.\n\nNesti brings these capabilities into one connected ecosystem.\n\nSimplify your workflow, strengthen your professional presence and choose technology designed around your goals.',
      cta: 'Find My Nesti Subscription',
      cta_path: '/pricing',
    },
    {
      id: 'w4_monday',
      day: 22,
      timing: 'Week 4 · Monday 10 AM',
      schedule_days: 22,
      schedule_note: 'Week 4 · Monday 10:00 AM',
      subject: 'Building wealth begins with better decisions.',
      preheader: 'Your next real estate chapter begins with knowledge and the right connections.',
      body: 'Real estate is about more than transactions. It’s about creating opportunities, building financial foundations and making informed decisions.\n\nNesti connects people with relevant professionals, intelligent tools and personalized resources to support their real estate journey.\n\nYour next chapter begins with knowledge.',
      cta: 'Explore the Nesti Ecosystem',
      cta_path: '/dashboard',
    },
    {
      id: 'w4_wednesday',
      day: 24,
      timing: 'Week 4 · Wednesday 12 PM',
      schedule_days: 24,
      schedule_note: 'Week 4 · Wednesday 12:00 PM',
      subject: 'Imagine having your entire business in one place.',
      preheader: 'Discover a more intelligent, streamlined approach to growing your business.',
      body: 'Your clients. Your professional network. Your website. Your leads. Your AI assistant.\n\nImagine managing these experiences within one connected platform.\n\nThat’s the vision behind Nesti.\n\nDiscover a more intelligent, streamlined approach to growing your business.',
      cta: 'Explore Nesti’s Features',
      cta_path: '/dashboard',
    },
    {
      id: 'w4_friday',
      day: 26,
      timing: 'Week 4 · Friday 10 AM',
      schedule_days: 26,
      schedule_note: 'Week 4 · Friday 10:00 AM',
      subject: 'Your next chapter starts with Nesti.',
      preheader: 'Discover the Nesti subscription that aligns with your goals.',
      body: 'The future belongs to those who embrace better ways of working.\n\nWhether you’re building your professional brand, expanding your network or navigating your personal real estate journey, Nesti is designed to support your next step.\n\nDiscover the subscription that aligns with your goals.',
      cta: 'Choose My Subscription',
      cta_path: '/pricing',
    },
    {
      id: 'monthly_founder',
      day: 28,
      timing: 'Monthly Founder Email',
      schedule_days: 28,
      schedule_note: 'Sent once per month replacing one weekly email',
      subject: 'A personal message from our founder — Why I built Nesti.',
      preheader: 'Why I built Nesti to solve fragmentation across real estate.',
      body: 'When I started building Nesti, I wanted to solve a fundamental problem within real estate: fragmentation.\n\nProfessionals were managing disconnected platforms, clients were struggling to find the right guidance, and meaningful opportunities were being lost between systems.\n\nI believed there could be a better way.\n\nNesti was created to bring realtors, mortgage brokers, real estate lawyers, buyers, sellers and investors together within one intelligent ecosystem.\n\nOur mission is to make real estate more connected, accessible and intelligent.\n\nWe’re building more than software. We’re building a better way to experience real estate.\n\nThank you for being part of our journey.\n\nWarm regards,\nRavinna Raveenthiran\nFounder & CEO, Nesti',
      cta: 'Discover the Nesti Ecosystem',
      cta_path: '/dashboard',
    },
  ],
  behavioral_automation: [
    {
      id: 'incomplete_profile',
      day: 0,
      timing: 'Incomplete profile',
      schedule_days: 1,
      schedule_note: 'Triggered when profile setup remains incomplete',
      subject: 'Let’s make your Nesti profile stand out.',
      preheader: 'You’re a few steps away from completing your Nesti profile.',
      body: 'You’re a few steps away from completing your Nesti profile.\n\nAdd your remaining information to help us better understand your goals and personalize your experience.',
      cta: 'Complete My Profile',
      cta_path: '/dashboard',
    },
    {
      id: 'limit_reached',
      day: 0,
      timing: 'Matching allowance reached',
      schedule_days: 0,
      schedule_note: 'Triggered when matching allowance is reached',
      subject: 'Ready to unlock more connections?',
      preheader: 'You’ve reached your current matching allowance.',
      body: 'You’ve reached your current matching allowance.\n\nDiscover subscriptions with expanded matching capabilities and continue building meaningful relationships within the Nesti ecosystem.',
      cta: 'Unlock More Matches',
      cta_path: '/pricing',
    },
    {
      id: 'new_potential_match',
      day: 0,
      timing: 'New potential match',
      schedule_days: 0,
      schedule_note: 'Triggered when a new potential connection is identified',
      subject: 'A new potential connection is waiting for you.',
      preheader: 'Nesti has identified a new potential connection based on your profile.',
      body: 'Nesti has identified a new potential connection based on your profile and preferences.\n\nVisit your dashboard to explore your matching activity and discover your next opportunity.',
      cta: 'View My Match',
      cta_path: '/leads',
    },
    {
      id: 'storefront_viewed',
      day: 0,
      timing: 'Premium storefront viewed',
      schedule_days: 0,
      schedule_note: 'Triggered after viewing a premium storefront design',
      subject: 'Imagine this website with your name on it.',
      preheader: 'Make Nesti’s premium storefront your own with personalized branding.',
      body: 'You recently explored one of Nesti’s premium storefront designs.\n\nMake it your own with personalized branding, customizable sections and intelligent tools designed to support your professional presence.',
      cta: 'Explore My Storefront',
      cta_path: '/dashboard/public-profile',
    },
    {
      id: 'frequent_ravi',
      day: 0,
      timing: 'Frequent RAVI usage',
      schedule_days: 0,
      schedule_note: 'Triggered after repeated RAVI usage',
      subject: 'Get even more from RAVI.',
      preheader: 'Discover subscription options with expanded AI capabilities.',
      body: 'You’ve been exploring RAVI, and there’s even more you could unlock.\n\nDiscover subscription options with expanded AI capabilities and intelligent features designed around your needs.',
      cta: 'Unlock More AI Features',
      cta_path: '/pricing',
    },
    {
      id: 'abandoned_checkout',
      day: 0,
      timing: 'Abandoned checkout',
      schedule_days: 0,
      schedule_note: 'Triggered when checkout is started and not completed',
      subject: 'You’re one step away from unlocking Nesti.',
      preheader: 'Return to your selected Nesti subscription whenever you’re ready.',
      body: 'You recently explored a Nesti subscription but didn’t complete your purchase.\n\nYour next step towards a smarter real estate experience is waiting.\n\nReturn to your selected subscription whenever you’re ready.',
      cta: 'Complete My Subscription',
      cta_path: '/billing',
    },
    {
      id: 'approaching_allowance',
      day: 0,
      timing: 'Allowance approaching limit',
      schedule_days: 0,
      schedule_note: 'Triggered when approaching a subscription allowance limit',
      subject: 'Your growth deserves room to continue.',
      preheader: 'Explore available upgrades to discover expanded capabilities.',
      body: 'You’re approaching one of the allowances included in your current Nesti subscription.\n\nExplore available upgrades to discover expanded capabilities and choose the experience that best supports your needs.',
      cta: 'Explore My Upgrade Options',
      cta_path: '/pricing',
    },
    {
      id: 'inactive_14d',
      day: 14,
      timing: 'Inactive for 14 days',
      schedule_days: 14,
      schedule_note: 'Triggered after 14 days of inactivity',
      subject: 'There’s more waiting for you at Nesti.',
      preheader: 'Return to Nesti to explore your dashboard and relevant connections.',
      body: 'It’s been a little while since your last visit.\n\nReturn to Nesti to explore your dashboard, discover relevant connections and continue building your real estate experience.',
      cta: 'Return to Nesti',
      cta_path: '/dashboard',
    },
    {
      id: 'inactive_30d',
      day: 30,
      timing: 'Inactive for 30 days',
      schedule_days: 30,
      schedule_note: 'Triggered after 30 days of inactivity',
      subject: '[First Name], let’s reconnect.',
      preheader: 'Rediscover Nesti’s intelligent tools, network and personalized capabilities.',
      body: 'Your goals matter to us, and we’d love to help you continue your journey.\n\nRediscover Nesti’s intelligent tools, professional network and personalized capabilities.\n\nYour next chapter is waiting.',
      cta: 'Rediscover Nesti',
      cta_path: '/dashboard',
    },
    {
      id: 'subscription_cancellation',
      day: 0,
      timing: 'Subscription cancellation',
      schedule_days: 0,
      schedule_note: 'Triggered upon subscription cancellation',
      subject: 'We’d love to hear from you.',
      preheader: 'We’d love to learn more about your experience and what we could improve.',
      body: 'We’re sorry to see you leave.\n\nAt Nesti, we’re continuously improving our experience, and your feedback helps us understand how we can do better.\n\nWe’d love to learn more about your experience and what we could improve.',
      cta: 'Share My Feedback',
      cta_path: '/contact',
      secondary_cta: 'Explore Available Subscription Options',
      secondary_path: '/billing',
    },
  ],
};

export function isLifecycleGroupKey(key) {
  return LIFECYCLE_GROUP_KEYS.includes(String(key || ''));
}

export function lifecycleStepsFor(groupKey) {
  return CATALOG[String(groupKey || '')] || [];
}

export function lifecycleStepById(groupKey, stepId) {
  return lifecycleStepsFor(groupKey).find((s) => s.id === stepId) || null;
}

export function lifecycleCatalogGroups() {
  return LIFECYCLE_GROUP_KEYS.map((key) => ({
    key,
    name: LIFECYCLE_GROUP_NAMES[key],
    type: 'lifecycle',
    status: 'live',
    steps: lifecycleStepsFor(key).map((s) => ({
      id: s.id,
      day: s.day,
      timing: s.timing,
      subject: s.subject,
    })),
  }));
}

function contentFromRow(row, step) {
  if (!row) {
    return {
      subject: step.subject,
      preheader: step.preheader || '',
      body: step.body,
      cta: step.cta,
      cta_path: step.cta_path || '/dashboard',
      schedule_days: step.schedule_days ?? null,
      schedule_note: step.schedule_note || '',
      style: null,
      revision: 0,
    };
  }
  return {
    subject: row.subject || step.subject,
    preheader: row.preheader || step.preheader || '',
    body: row.body || step.body,
    cta: row.cta || step.cta,
    cta_path: row.cta_path || step.cta_path || '/dashboard',
    schedule_days: row.schedule_days != null ? row.schedule_days : (step.schedule_days ?? null),
    schedule_note: row.schedule_note || step.schedule_note || '',
    style: row.style && typeof row.style === 'object' ? row.style : null,
    revision: row.revision || 0,
  };
}

export async function lifecycleTemplateFor(groupKey, stepId) {
  const step = lifecycleStepById(groupKey, stepId);
  if (!step) return null;
  const saved = await CampaignTemplate.findOne({
    campaign_key: groupKey,
    step_id: stepId,
    status: 'published',
  }).sort({ revision: -1 }).lean().catch(() => null);
  return {
    ...step,
    ...contentFromRow(saved, step),
    customized: Boolean(saved),
    updated_at: saved?.updatedAt || null,
  };
}

const MOVED_PATHS = {
  '/ravi': '/meet-ravi',
  '/dashboard/matching': '/leads',
  '/dashboard/storefront': '/dashboard/public-profile',
  '/dashboard/profile': '/profile',
};
const CLIENT_PATHS = {
  '/dashboard': '/client-dashboard',
  '/leads': '/client-dashboard/properties',
  '/billing': '/client-dashboard/billing',
  '/profile': '/client-dashboard',
  '/dashboard/public-profile': '/client-dashboard',
};
const CLIENT_PERSONAS = ['buyer', 'seller', 'investor'];
const FOUNDER_SIGN_OFF = /\n+\s*(?:warm regards|warmly|best regards),?\s*\n+\s*Ravinna Raveenthiran\s*\n+\s*Founder\s*&\s*CEO,\s*Nesti\s*$/i;

export function lifecycleAppPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) return raw.startsWith('//') ? '' : raw;
  try {
    const url = new URL(raw);
    const origin = publicAppOrigin();
    const hosts = ['nesti.ca', 'www.nesti.ca', origin ? new URL(origin).host : ''];
    if (!/^https?:$/.test(url.protocol) || !hosts.includes(url.host)) return '';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '';
  }
}

function landingPath(value, persona) {
  const path = lifecycleAppPath(value) || '/dashboard';
  const [base, ...rest] = path.split('?');
  const moved = MOVED_PATHS[base] || base;
  const target = CLIENT_PERSONAS.includes(persona) ? CLIENT_PATHS[moved] || moved : moved;
  return [target, ...rest].join('?');
}

export function lifecycleCustomPath(groupKey, template) {
  if (!template?.customized || !template.cta_path) return '';
  const standard = lifecycleStepById(groupKey, template.id)?.cta_path || '/dashboard';
  return template.cta_path === standard ? '' : template.cta_path;
}

export async function lifecycleStepDays(groupKey, steps) {
  const published = await CampaignTemplate.find({ campaign_key: groupKey, status: 'published' })
    .sort({ revision: 1 })
    .select('step_id schedule_days')
    .lean()
    .catch(() => []);
  const days = new Map(published.map((row) => [row.step_id, row.schedule_days]));
  return steps
    .map(([id, day]) => {
      const saved = days.get(id) ?? NaN;
      return [id, Number.isInteger(saved) && saved >= 0 ? saved : day];
    })
    .sort((a, b) => a[1] - b[1]);
}

export async function lifecyclePublishedSubjects(groupKey) {
  const rows = await CampaignTemplate.find({ campaign_key: groupKey, status: 'published' })
    .sort({ revision: 1 })
    .select('step_id subject')
    .lean()
    .catch(() => []);
  return new Map(rows.filter((row) => row.subject).map((row) => [row.step_id, row.subject]));
}

export async function lifecycleEditorTemplate(groupKey, stepId) {
  const step = lifecycleStepById(groupKey, stepId);
  if (!step) return null;
  const [published, draft] = await Promise.all([
    CampaignTemplate.findOne({ campaign_key: groupKey, step_id: step.id, status: 'published' }).sort({ revision: -1 }).lean(),
    CampaignTemplate.findOne({ campaign_key: groupKey, step_id: step.id, status: 'draft' }).sort({ revision: -1 }).lean(),
  ]);
  const live = contentFromRow(published, step);
  return {
    step,
    defaults: contentFromRow(null, step),
    published: live,
    draft: draft ? contentFromRow(draft, step) : live,
    draftRevision: draft?.revision || 0,
  };
}

export function clientFacingBody(body, persona) {
  if (!['buyer', 'seller', 'investor'].includes(persona)) return body;
  return String(body || '')
    .replace(/growing your business/gi, 'achieving your real estate goals')
    .replace(/move your business forward/gi, 'move your real estate journey forward')
    .replace(/your business/gi, 'your real estate journey')
    .replace(/your professional workflow/gi, 'your property journey')
    .replace(/your professional goals/gi, 'your real estate goals');
}

function resolveFirstName(firstName) {
  const clean = String(firstName || '').trim().split(/\s+/)[0] || '';
  return clean || 'there';
}

function applySubjectTokens(subject, firstName) {
  const clean = String(firstName || '').trim().split(/\s+/)[0] || '';
  const fallback = clean || 'Hi there';
  return String(subject || '')
    .replace(/\[First Name\]/gi, clean || fallback)
    .replace(/\{\{\s*name\s*\}\}/gi, clean || 'there');
}

export function renderLifecycleBrandedEmail({
  groupKey,
  stepId,
  template,
  email,
  firstName = '',
  persona = 'realtor',
  ctaPath = '',
  extraHtml = '',
  extraText = '',
  preview = false,
  appendPersonaFocus = true,
  keepSubjectTokens = false,
}) {
  const resolvedPath = landingPath(ctaPath || template.cta_path, persona);
  const href = preview
    ? (absoluteAppUrl(resolvedPath) || `https://www.nesti.ca${resolvedPath}`)
    : clickUrl({ email, campaign_id: groupKey, step_id: stepId, variant: 'a' }, resolvedPath);
  const rawBody = clientFacingBody(String(template.body || '').trim().replace(FOUNDER_SIGN_OFF, ''), persona)
    .replace(/\[First Name\]/gi, '{{name}}');
  let body = /^Hi\s/.test(rawBody) ? rawBody : `Hi {{name}},\n\n${rawBody}`;
  if (appendPersonaFocus && !template.customized && ROLE_FOCUS_LINE[persona] && !body.includes(ROLE_FOCUS_LINE[persona])) {
    body = `${body}\n\n${ROLE_FOCUS_LINE[persona]}`;
  }
  let secHtml = extraHtml;
  let secText = extraText;
  if (template.secondary_cta) {
    const secPath = landingPath(template.secondary_path || '/billing', persona);
    const secHref = preview
      ? (absoluteAppUrl(secPath) || `https://www.nesti.ca${secPath}`)
      : clickUrl({ email, campaign_id: groupKey, step_id: stepId, variant: 'secondary' }, secPath);
    secHtml += `<div style="margin:16px 0 4px;text-align:center;"><a href="${secHref}" style="font-size:13px;font-weight:600;color:#2AA84A;text-decoration:underline;">${template.secondary_cta}</a></div>`;
    secText += `\n${template.secondary_cta}: ${secHref}`;
  }
  const safeName = resolveFirstName(firstName);
  const subject = keepSubjectTokens ? String(template.subject || '') : applySubjectTokens(template.subject, firstName);
  return renderBrandedContentEmail({
    subject,
    preheader: String(template.preheader || '').replace(/\[First Name\]/gi, safeName),
    body,
    cta: template.cta || 'Explore My Dashboard',
    style: template.style || null,
    ctaHref: href,
    email,
    firstName,
    preview,
    extraHtml: secHtml,
    extraText: secText,
  });
}
