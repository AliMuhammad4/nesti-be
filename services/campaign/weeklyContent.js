export const WEEKLY_SLOTS = [
  { id: 'monday', weekday: 1, hour: 10, label: 'Monday · 10:00 AM' },
  { id: 'wednesday', weekday: 3, hour: 12, label: 'Wednesday · 12:00 PM' },
  { id: 'friday', weekday: 5, hour: 10, label: 'Friday · 10:00 AM' },
];

export const WEEKLY_PERSONAS = ['realtor', 'mortgage_broker', 'lawyer', 'buyer', 'seller', 'investor'];

const PERSONA_ANGLES = {
  realtor: 'Built for realtors: attract qualified buyer and seller leads, showcase listings on your customizable storefront, and automate referrals and client nurturing.',
  mortgage_broker: 'Built for mortgage brokers: streamline borrower qualification, capture mortgage inquiries, simplify client intake, and grow professional partnerships.',
  lawyer: 'Built for real estate lawyers: simplify documentation, organize client intake and appointments, and receive direct professional referrals.',
  buyer: 'Built for buyers: discover properties, strengthen your financial readiness, match with trusted professionals, and get personalized guidance.',
  seller: 'Built for sellers: connect with the right professionals, access property evaluations, and prepare your sale with confidence.',
  investor: 'Built for investors: evaluate investment opportunities with NestPlan, expand your financial education, and act on clear property insights.',
};

const WEEKS = [
  {
    monday: {
      subject: 'The future of real estate isn’t waiting.',
      intro: 'The real estate industry is evolving.\n\nClients increasingly expect personalized experiences, faster communication and seamless access to the professionals they need.\n\nNesti was built to bring these experiences together through one intelligent real estate ecosystem.\n\nDiscover a smarter way to navigate the future of real estate.',
      cta: 'Discover Nesti',
      target: 'dashboard',
    },
    wednesday: {
      subject: 'Meet the AI assistant built for real estate.',
      intro: 'Imagine having intelligent technology that helps manage inquiries, nurture relationships and support meaningful conversations.\n\nMeet RAVI.\n\nDesigned specifically for the real estate ecosystem, RAVI brings personalized AI capabilities to your everyday experience.\n\nThe future of real estate is intelligent.',
      cta: 'Meet RAVI',
      target: 'ravi',
    },
    friday: {
      subject: 'What is one additional client worth to you?',
      intro: 'One meaningful client relationship can create lasting professional opportunities.\n\nNesti helps professionals build their presence, engage inquiries and discover relevant connections through one intelligent platform.\n\nMake the technology behind your business work smarter.',
      cta: 'Compare Subscription Plans',
      target: 'plans',
    },
  },
  {
    monday: {
      subject: 'Great professionals deserve better technology.',
      intro: 'Expertise is what makes you exceptional. Technology should help amplify it.\n\nFrom intelligent matching to automated workflows, Nesti is designed to help real estate professionals spend more time doing what they do best.\n\nYour expertise deserves an ecosystem built around it.',
      cta: 'Explore Professional Tools',
      target: 'dashboard',
    },
    wednesday: {
      subject: 'Your website should do more than look beautiful.',
      intro: 'A beautiful website creates a first impression. An intelligent website helps turn that impression into an opportunity.\n\nDiscover Nesti’s customizable storefronts, designed specifically for realtors, mortgage brokers and real estate lawyers.\n\nCombine your unique brand identity with intelligent client engagement tools.',
      cta: 'Explore Premium Storefronts',
      target: 'storefront',
    },
    friday: {
      subject: 'Your next client could be one connection away.',
      intro: 'Meaningful connections are at the heart of real estate.\n\nNesti’s intelligent matching system helps connect clients and professionals based on relevant goals, expertise and preferences.\n\nDiscover a more personalized approach to professional networking and client discovery.',
      cta: 'Unlock Intelligent Matching',
      target: 'matches',
    },
  },
  {
    monday: {
      subject: 'The hidden cost of doing everything yourself.',
      intro: 'How much time do you spend responding to inquiries, following up with potential clients and managing repetitive tasks?\n\nYour time is one of your most valuable resources.\n\nNesti brings intelligent automation and client management tools together to help you reclaim it.',
      cta: 'Discover Intelligent Automation',
      target: 'dashboard',
    },
    wednesday: {
      subject: 'What happens to your leads when you’re busy?',
      intro: 'Potential clients don’t always reach out during convenient hours.\n\nNesti’s AI-powered lead-generation chatbots and voice agents are designed to help engage inquiries, collect relevant information and support your client nurturing process.\n\nStay connected to opportunities, even when your schedule is full.',
      cta: 'Explore AI Chatbots & Voice Agents',
      target: 'ravi',
    },
    friday: {
      subject: 'Stop paying for disconnected platforms.',
      intro: 'Your CRM, website, lead generation and professional network shouldn’t feel like separate businesses to manage.\n\nNesti brings these capabilities into one connected ecosystem.\n\nSimplify your workflow, strengthen your professional presence and choose technology designed around your goals.',
      cta: 'Find My Nesti Subscription',
      target: 'plans',
    },
  },
  {
    monday: {
      subject: 'Building wealth begins with better decisions.',
      intro: 'Real estate is about more than transactions. It’s about creating opportunities, building financial foundations and making informed decisions.\n\nNesti connects people with relevant professionals, intelligent tools and personalized resources to support their real estate journey.\n\nYour next chapter begins with knowledge.',
      cta: 'Explore the Nesti Ecosystem',
      target: 'dashboard',
    },
    wednesday: {
      subject: 'Imagine having your entire business in one place.',
      intro: 'Your clients. Your professional network. Your website. Your leads. Your AI assistant.\n\nImagine managing these experiences within one connected platform.\n\nThat’s the vision behind Nesti.\n\nDiscover a more intelligent, streamlined approach to growing your business.',
      cta: 'Explore Nesti’s Features',
      target: 'dashboard',
    },
    friday: {
      subject: 'Your next chapter starts with Nesti.',
      intro: 'The future belongs to those who embrace better ways of working.\n\nWhether you’re building your professional brand, expanding your network or navigating your personal real estate journey, Nesti is designed to support your next step.\n\nDiscover the subscription that aligns with your goals.',
      cta: 'Choose My Subscription',
      target: 'plans',
    },
  },
];

export function weeklyStepId(weekIndex, slotId) {
  const week = (weekIndex % WEEKS.length) + 1;
  return `w${week}_${slotId}`;
}

export function weeklyTopic(weekIndex, slotId) {
  const week = WEEKS[weekIndex % WEEKS.length] || WEEKS[0];
  return week[slotId] || week.monday;
}

export function weeklyPersonaContent(weekIndex, slotId, persona) {
  const topic = weeklyTopic(weekIndex, slotId);
  const angle = PERSONA_ANGLES[persona] || PERSONA_ANGLES.realtor;
  return {
    step_id: weeklyStepId(weekIndex, slotId),
    subject: topic.subject,
    intro: topic.intro,
    angle,
    cta: topic.cta,
    target: topic.target,
  };
}

export function founderContent(persona) {
  const angle = PERSONA_ANGLES[persona] || PERSONA_ANGLES.realtor;
  return {
    step_id: 'monthly_founder',
    subject: 'A personal message from our founder — Why I built Nesti.',
    intro: 'When I started building Nesti, I wanted to solve a fundamental problem within real estate: fragmentation.\n\nProfessionals were managing disconnected platforms, clients were struggling to find the right guidance, and meaningful opportunities were being lost between systems.\n\nI believed there could be a better way.',
    middle: `Nesti was created to bring realtors, mortgage brokers, real estate lawyers, buyers, sellers and investors together within one intelligent ecosystem.\n\nOur mission is to make real estate more connected, accessible and intelligent.\n\n${angle}`,
    closing: 'We’re building more than software. We’re building a better way to experience real estate.\n\nThank you for being part of our journey.\n\nWarm regards,\nRavinna Raveenthiran\nFounder & CEO, Nesti',
    cta: 'Discover the Nesti Ecosystem',
    target: 'dashboard',
  };
}
