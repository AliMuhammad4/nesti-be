const DAY1 = {
  agent: {
    a: 'The open house is over. The follow-up should not be.',
    b: 'Your next client should not wait until morning for a reply.',
  },
  mortgage_broker: {
    a: 'Borrowers compare brokers before the first call.',
    b: 'Answer the evening inquiry before another broker does.',
  },
  lawyer: {
    a: 'A calmer first week with every new client.',
    b: 'Make the referral easy for the realtor sending it.',
  },
  client: {
    a: 'Buying or selling is easier with a plan, not a pile of tabs.',
    b: 'Find the right realtor, broker, or lawyer without the cold calls.',
  },
};

const SUBJECTS = {
  agent: {
    manual: 'What manual follow-up is really costing you',
    ravi: 'Meet RAVI, the assistant that answers while you show homes',
    matches: 'Your next client or referral partner is already looking',
    premium: 'A storefront worth sending before the listing appointment',
    compare: 'Compare Nesti memberships for realtors',
    value: 'Which Nesti membership fits the way you sell',
    annual: 'Save 20% with annual billing',
    trial: 'Try Nesti for 3 days once your credentials are approved',
    objections: 'Your questions about Nesti, answered',
    founder: 'A personal invitation from Ravinna Raveenthiran',
  },
  mortgage_broker: {
    manual: 'Paper intake breaks the moment two files move at once',
    ravi: 'Meet RAVI, your after-hours intake assistant',
    matches: 'Realtors need a broker they can introduce with confidence',
    premium: 'A storefront realtors can forward to their buyers',
    compare: 'Compare Nesti memberships for mortgage brokers',
    value: 'Which Nesti membership fits your brokerage',
    annual: 'Save 20% with annual billing',
    trial: 'Try Nesti for 3 days once your credentials are approved',
    objections: 'Your questions about Nesti, answered',
    founder: 'A personal invitation from Ravinna Raveenthiran',
  },
  lawyer: {
    manual: 'Chasing the same documents by email does not scale',
    ravi: 'Meet RAVI, the intake assistant for your practice',
    matches: 'Be the lawyer realtors and brokers refer first',
    premium: 'A storefront where every referral lands well',
    compare: 'Compare Nesti memberships for real estate lawyers',
    value: 'Which Nesti membership fits your practice',
    annual: 'Save 20% with annual billing',
    trial: 'Try Nesti for 3 days once your credentials are approved',
    objections: 'Your questions about Nesti, answered',
    founder: 'A personal invitation from Ravinna Raveenthiran',
  },
  client: {
    manual: 'Stop comparing professionals across ten browser tabs',
    ravi: 'Meet RAVI, your real estate planning assistant',
    matches: 'Professionals matched to your goal, area, and timing',
    premium: 'Planning tools that remember your goal',
    compare: 'Compare Nesti client memberships',
    value: 'Which Nesti membership fits your move',
    annual: 'Save 20% with annual billing',
    trial: 'Start with a free Nesti account',
    objections: 'Your questions about Nesti, answered',
    founder: 'A personal invitation from Ravinna Raveenthiran',
  },
};

const BODIES = {
  agent: {
    opener: `Hi {{name}},\n\nAn open house can produce a dozen good conversations and no written next step. By Monday the warmest names have gone quiet, and the follow-up you meant to send is still in your head.\n\n- Same-day follow-up: RAVI replies while the visit is still fresh and asks what each buyer wants to see next.\n- One pipeline: every inquiry, lead score, and booking stays on the lead instead of in a notebook or a text thread.\n- A page you can share: your Nesti storefront shows your services and reviews before the second meeting.\n\nNesti is the workspace that keeps that follow-up moving while you get back to showing homes. The next email looks at what doing all of this by hand is really costing you.`,
    manual: `Hi {{name}},\n\nManual follow-up looks free until you count the evenings it takes. Most of that time goes to work a system could carry for you.\n\n- Missed replies: an inquiry that lands at 8 pm waits until you see it, and the buyer keeps searching.\n- Scattered notes: the same buyer lives in your email, your texts, and a spreadsheet that is never current.\n- Guesswork bookings: a showing with no confirmation or reminder is a maybe, not an appointment.\n\nNesti takes the repetitive part so you keep the judgment calls: pricing, negotiating, and advising. Compare the memberships when you want those hours back.`,
    ravi: `Hi {{name}},\n\nRAVI is the AI assistant inside Nesti. It does not replace your advice. It makes sure every new inquiry gets a useful first answer, even when you are in a showing or asleep.\n\n- After hours: new inquiries get a clear, friendly reply before morning instead of silence.\n- Qualification: budget, timing, and preferred neighbourhoods are captured before you pick up the phone.\n- Bookings: buyers and sellers can choose a time with you instead of trading messages.\n- Handoff: you see which conversations are ready to move, with the summary already on the lead.\n\nThat is how an open-house sign-in sheet turns into booked appointments instead of names you never called.`,
    matches: `Hi {{name}},\n\nYour next client is often already looking for a realtor. Your next referral is often a mortgage broker or real estate lawyer you would happily work with again.\n\n- Client matching: buyers and sellers on Nesti can find a realtor profile that fits their area and goal.\n- Peer referrals: send and receive introductions with brokers and lawyers without a side spreadsheet.\n- A clear record: every introduction stays attached to the lead, so nothing depends on memory.\n\nMatching is included with every membership. The monthly allowance depends on your plan, and Enterprise does not cap client opportunities.`,
    premium: `Hi {{name}},\n\nA premium Nesti storefront is the page you send before a listing appointment: your photo, your services, your reviews, and a simple way to book or inquire.\n\n- One polished link: a professional storefront on Nesti instead of a PDF bio or a crowded brokerage page.\n- Premium templates: designs built for realtors, so the page looks considered without hiring a designer.\n- Built-in inquiries: every booking and message lands in your Nesti pipeline, with RAVI ready to reply.\n\nStandard and Enterprise include the Nesti website and storefront. Basic adds the chatbot and CRM to a website you already have.`,
    compare: `Hi {{name}},\n\nThere are three Nesti memberships for realtors. The right one depends on how you work today, and you can change plans as your business grows.\n\n- Basic: the RAVI chatbot and the Nesti CRM added to the website you already use.\n- Standard: your Nesti website and storefront, the chatbot, the CRM, and room to grow your lead list.\n- Enterprise: everything in Standard plus the RAVI voice agent for inbound calls.\n\nThe prices below come straight from the current catalog, in USD.`,
    value: `Hi {{name}},\n\nHere is what each membership is really for, in plain terms, so you can pick with confidence.\n\n- Solo follow-up: Basic keeps new inquiries from sitting overnight on the site you already have.\n- A full front door: Standard is the plan most realtors choose for the website, storefront, CRM, and nurturing in one place.\n- Calls covered: Enterprise adds the voice agent when the phone is a big part of how clients reach you.\n\nStart with the plan that fits this quarter, then upgrade when the work grows.`,
    annual: `Hi {{name}},\n\nIf Nesti is already part of how you follow up, annual billing is the simplest way to lower the cost. You save 20%, and the annual price renews at that same amount every year.\n\n- Monthly: useful while you are still proving the workflow for your business.\n- Annual: the lower price continues at renewal, not only for the first term.\n- Flexible terms: monthly memberships can be cancelled from Settings at any time.\n\nThe cards below use the current catalog, in USD. If a limited promotion is active, checkout shows that price.`,
    trial: `Hi {{name}},\n\nRealtors get a 3-day Nesti trial once their credentials are approved. That review keeps the network trustworthy for clients, and checkout opens as soon as it is done.\n\n- Upload credentials: add your licence details from Settings in a few minutes.\n- Review: your selected plan stays saved while the team finishes the check.\n- Trial starts: once approved, you can watch RAVI handle real inquiries for 3 days.\n\nPrefer to look around first? You can keep a free account and upgrade when the trial is the right next step.`,
    objections: `Hi {{name}},\n\nThese are the questions realtors ask most before they join. If yours is not here, reply to this email and we will answer it.\n\n- Can I try it first?: Yes. A 3-day trial starts once your credentials are approved.\n- Will this replace my brokerage CRM?: Many agents use Nesti as the CRM for new inquiries. It can also sit beside a system your brokerage requires.\n- Does RAVI speak for me?: RAVI answers first questions and books time with you. Advice, pricing, and negotiation stay with you.\n- Can I cancel?: Yes. Monthly memberships can be cancelled from Settings.\n- Is annual billing worth it?: Annual billing saves 20%, and it renews at that same annual amount.`,
    founder: `Hello {{name}},\n\nI am Ravinna Raveenthiran, Founder and CEO of Nesti.\n\nI kept watching great realtors lose the hour after an open house to manual follow-up. Nesti is the workspace I built so that hour becomes a booked next step, with your storefront, RAVI, matching, and your pipeline working together.\n\n- Your storefront: a premium page that presents you well before the first meeting.\n- RAVI: a first reply for every inquiry, day or night.\n- Your pipeline: every lead, booking, and referral in one place.\n\nThis is my personal invitation to become a Nesti member. I would love to have you with us.`,
  },
  mortgage_broker: {
    opener: `Hi {{name}},\n\nA borrower who inquires at night often goes with the first broker who replies with a clear next step. Being that broker should not depend on checking your phone at 10 pm.\n\n- Smart intake: employment, purchase price, down payment, and timing captured before the first call.\n- A real pipeline: every file has a stage and a next action instead of a sticky note.\n- Referral visibility: realtors on Nesti can find you when their buyer needs financing.\n\nNesti is built for that first reply and every follow-up after it. The next email looks at where the hours go today.`,
    manual: `Hi {{name}},\n\nPaper intake and inbox reminders work until two files move at once. After that, small gaps start costing you borrowers.\n\n- After-hours gaps: an application started in the evening sits untouched until morning.\n- Repeated questions: the same details and documents get requested twice from the same borrower.\n- Silent referrals: the realtor who sent the client never hears where the file stands.\n\nRAVI asks the intake questions and keeps the borrower moving. You review the files that are ready for advice.`,
    ravi: `Hi {{name}},\n\nRAVI handles the first conversation with a new borrower, so your calendar stays free for advice and approvals.\n\n- Qualification: budget, property type, purchase timeline, and financing goals in one thread.\n- Booking: the borrower picks a time with you instead of playing phone tag.\n- Notes ready: the conversation summary is on the lead before you join the call.\n- Always on: evening and weekend inquiries get a helpful answer right away.\n\nYou stay the expert. RAVI makes sure every borrower reaches you ready to talk.`,
    matches: `Hi {{name}},\n\nRealtors on Nesti need a mortgage broker they can introduce to buyers with confidence. Your profile is how they find you.\n\n- Your profile: services, specialties, and reviews in one place realtors can trust.\n- Introductions: peer referral requests stay counted and separate from client opportunities.\n- Client fit: buyers looking for financing can be matched directly to you.\n\nMatching is included with every membership. Your monthly allowance depends on your plan, and Enterprise does not cap client opportunities.`,
    premium: `Hi {{name}},\n\nYour Nesti storefront is the page a realtor forwards to a buyer: what you help with, who you serve, and exactly how to get started.\n\n- One polished link: a premium storefront instead of a long email signature or a dated website.\n- Premium templates: professional designs made for mortgage brokers, ready in minutes.\n- Inquiries that stick: every booking and question flows into your Nesti pipeline with RAVI ready to reply.\n\nStandard and Enterprise include the Nesti website and storefront. Basic adds the chatbot and CRM to a website you already have.`,
    compare: `Hi {{name}},\n\nThere are three Nesti memberships for mortgage brokers. Each one builds on the last, and you can change plans later.\n\n- Basic: the RAVI chatbot and Nesti CRM added to the website you already have.\n- Standard: your Nesti website and storefront, intake, CRM, and referral tracking together.\n- Enterprise: everything in Standard plus the RAVI voice agent to answer inbound calls.\n\nThe prices below come from the current catalog, in USD.`,
    value: `Hi {{name}},\n\nHere is how brokers usually choose, so you can match the plan to your workload.\n\n- Adding intake: Basic puts RAVI and the CRM on your existing site so no inquiry waits overnight.\n- Website and referrals: Standard is the usual fit when you want your storefront, intake, and referral record together.\n- Phones answered: Enterprise fits when calls should be answered while you are with a borrower.\n\nStart where your business is today, then upgrade when volume grows.`,
    annual: `Hi {{name}},\n\nIf Nesti is already handling your intake, annual billing is the easiest way to lower the cost. You save 20%, and the annual price renews at that same amount.\n\n- Monthly: a good fit while you are setting up your workflow.\n- Annual: the same savings at every renewal, not only for the first term.\n- Flexible terms: monthly memberships can be cancelled from Settings.\n\nThe cards below use the current catalog, in USD. If a limited promotion is active, checkout shows that price.`,
    trial: `Hi {{name}},\n\nMortgage brokers get a 3-day Nesti trial once their credentials are approved. Checkout opens as soon as that review is finished, and your chosen plan stays selected.\n\n- Upload credentials: add your licence details from Settings.\n- Review: the team confirms your credentials to keep the network trustworthy.\n- Trial starts: watch RAVI take real borrower inquiries for 3 days.\n\nYou can also keep a free account and upgrade whenever the timing is right.`,
    objections: `Hi {{name}},\n\nThese are the questions brokers ask most before joining. If yours is not here, just reply and we will answer it.\n\n- Can I try it first?: Yes. A 3-day trial starts once your credentials are approved.\n- Does RAVI give financial advice?: No. RAVI gathers intake details and books time with you. Advice stays with you.\n- Can realtors refer clients to me?: Yes. Peer referrals and client matching are included with membership.\n- Can I cancel?: Monthly memberships can be cancelled from Settings.\n- Is annual billing worth it?: Annual billing saves 20%, and it renews at that same annual amount.`,
    founder: `Hello {{name}},\n\nI am Ravinna Raveenthiran, Founder and CEO of Nesti.\n\nBrokers told us the first borrower reply was the one they kept missing, and that referrals from realtors were hard to track. Nesti puts that first reply, the file behind it, and your referral partners in one place.\n\n- Your storefront: a premium page realtors are proud to forward.\n- RAVI: intake and booking for every borrower, day or night.\n- Your pipeline: every file, stage, and referral in one view.\n\nThis is my personal invitation to become a Nesti member. I would love to welcome you.`,
  },
  lawyer: {
    opener: `Hi {{name}},\n\nClosing week is the wrong time to hunt for a missing intake answer. A calmer file starts with a clear first reply and a record everyone can follow.\n\n- A clear first reply: new clients know exactly what to send and when to talk.\n- A storefront: referring realtors and brokers can see how you work before they send a client.\n- One record: every inquiry, booking, and document request stays on the matter.\n\nNesti keeps the logistics organised so your time goes to the legal work. The next email looks at where those hours go today.`,
    manual: `Hi {{name}},\n\nChasing the same documents by email works for a few files. Past that, the follow-up starts to crowd out the review.\n\n- Repeated requests: the same ID, agreement, and closing details get requested more than once.\n- No shared status: the realtor who referred the client keeps calling to ask where things stand.\n- Scheduling drift: evenings disappear into finding times instead of reviewing files.\n\nNesti takes the logistical follow-up so you can stay on the legal questions.`,
    ravi: `Hi {{name}},\n\nRAVI is the AI assistant inside Nesti. It collects the matter basics and the client's preferred time to talk, so you join when the questions are legal, not logistical.\n\n- Intake: property address, transaction type, and closing date gathered in one conversation.\n- Booking: clients choose a consultation time without back-and-forth emails.\n- Summaries: the conversation notes are on the lead before your first call.\n- Boundaries: RAVI never gives legal advice. It routes every legal question to you.\n\nYour clients get a fast, professional first response. You get a cleaner start to every file.`,
    matches: `Hi {{name}},\n\nRealtors and mortgage brokers refer the lawyer they can explain in one sentence. Your Nesti profile is that sentence, with a simple way to inquire.\n\n- Your profile: practice areas, services, and reviews in one trusted place.\n- Peer referrals: realtors and brokers can introduce clients to you directly.\n- Client matching: buyers and sellers who need a real estate lawyer can find you.\n\nMatching is included with every membership. The monthly allowance depends on your plan, and Enterprise does not cap client opportunities.`,
    premium: `Hi {{name}},\n\nYour Nesti storefront is where a referral lands: your services, your reviews, and a next step that is better than a generic contact form.\n\n- A polished first impression: premium templates designed for real estate lawyers.\n- Clear services: buyers and sellers see what you handle before they reach out.\n- Organised inquiries: every consultation request flows into your Nesti pipeline.\n\nStandard and Enterprise include the Nesti website and storefront. Basic adds the chatbot and CRM to a website you already have.`,
    compare: `Hi {{name}},\n\nThere are three Nesti memberships for real estate lawyers. Standard is the usual recommendation when you want the website and CRM together.\n\n- Basic: the RAVI chatbot and Nesti CRM added to the website you already have.\n- Standard: your Nesti website and storefront, intake, CRM, and referral tracking.\n- Enterprise: everything in Standard plus the RAVI voice agent for inbound calls.\n\nThe prices below come from the current catalog, in USD.`,
    value: `Hi {{name}},\n\nHere is how practices usually choose, so the plan matches your caseload.\n\n- Intake on your site: Basic adds RAVI and the CRM to your existing website.\n- Website and CRM: Standard gives you the Nesti storefront and a single place for every matter.\n- Calls answered: Enterprise fits when calls should be answered and summarised while you are with a client.\n\nStart with the plan that fits today, then upgrade as referrals grow.`,
    annual: `Hi {{name}},\n\nIf Nesti is already part of your intake, annual billing is the simplest way to lower the cost. You save 20%, and the annual price renews at that same amount.\n\n- Monthly: a good fit while you are setting up your workflow.\n- Annual: the same savings at every renewal, not only the first term.\n- Flexible terms: monthly memberships can be cancelled from Settings.\n\nThe cards below use the current catalog, in USD. If a limited promotion is active, checkout shows that price.`,
    trial: `Hi {{name}},\n\nReal estate lawyers get a 3-day Nesti trial once their credentials are approved. Until then, checkout explains the review and keeps your selected plan visible.\n\n- Upload credentials: add your practice details from Settings.\n- Review: the team confirms your credentials to keep the network trustworthy.\n- Trial starts: see RAVI handle real client inquiries for 3 days.\n\nYou can also keep a free account and upgrade when you are ready.`,
    objections: `Hi {{name}},\n\nThese are the questions lawyers ask most before joining. If yours is not here, reply and we will answer it.\n\n- Can I try it first?: Yes. A 3-day trial starts once your credentials are approved.\n- Does RAVI give legal advice?: No. RAVI gathers intake details and books consultations. Legal advice always stays with you.\n- Can realtors refer clients to me?: Yes. Peer referrals and client matching are included with membership.\n- Can I cancel?: Monthly memberships can be cancelled from Settings.\n- Is annual billing worth it?: Annual billing saves 20%, and it renews at that same annual amount.`,
    founder: `Hello {{name}},\n\nI am Ravinna Raveenthiran, Founder and CEO of Nesti.\n\nReal estate lawyers asked us for a calmer first week with every new client and an easier way to work with the realtors who refer them. Nesti brings your storefront, intake, and referral partners together in one workspace.\n\n- Your storefront: a premium page that makes every referral easy.\n- RAVI: organised intake and booking for every new client.\n- Your pipeline: every matter, booking, and referral in one place.\n\nThis is my personal invitation to become a Nesti member. I would be glad to have you with us.`,
  },
  client: {
    opener: `Hi {{name}},\n\nHouse hunting gets noisy when every answer lives in a different tab. Nesti brings your questions, your shortlist, and your next steps into one calm place.\n\n- Clear answers: what a condition, a rate, or a closing step actually means for you.\n- A short list: realtors, mortgage brokers, and lawyers whose work matches what you are trying to do.\n- A plan: your next step, written down and easy to come back to.\n\nWhether you are buying, selling, or investing, Nesti helps you move forward with confidence.`,
    manual: `Hi {{name}},\n\nCalling three strangers and comparing their websites is a slow way to choose the people who will guide one of your biggest decisions.\n\n- Profiles in one place: compare professionals side by side instead of across tabs.\n- A record: see who you contacted and what they said.\n- Room to grow: upgrade when you want deeper planning tools.\n\nNesti keeps the search organised so you can focus on the decision itself.`,
    ravi: `Hi {{name}},\n\nRAVI is the AI assistant inside Nesti. It can walk you through a comparison and the questions worth asking a realtor, mortgage broker, or lawyer. You stay in charge of every decision.\n\n- Plain answers: real estate terms explained without the jargon.\n- Better questions: know what to ask before your first meeting.\n- Next steps: a simple checklist for where you are in the process.\n\nThink of RAVI as a knowledgeable friend who is available whenever a question comes up.`,
    matches: `Hi {{name}},\n\nTell Nesti your goal, the area, and your timing. Matching suggests professionals who fit, and you choose who to contact.\n\n- Your goal first: buying, selling, or investing, matched to the right specialists.\n- Real profiles: see services and reviews before you reach out.\n- Your choice: you decide who to contact, with no obligation.\n\nProfessional discovery and matching are included in every client membership.`,
    premium: `Hi {{name}},\n\nPaid memberships add planning tools on top of the free account, so your dashboard remembers your goal and helps you work toward it.\n\n- Affordability tools: budget and savings goal tracking in one place.\n- Personal planning: AI planning for buyers, sellers, and investors.\n- Deeper help: property comparisons and closing milestone tracking on Premium.\n\nStart free, then upgrade when you want more structure around your move.`,
    compare: `Hi {{name}},\n\nEssential, Plus, and Premium are the Nesti client memberships. Each builds on the one before it.\n\n- Essential: real estate guidance, your personal dashboard, and professional matching.\n- Plus: everything in Essential with AI planning and budget and affordability tools.\n- Premium: everything in Plus with property comparisons, investment calculators, and closing milestones.\n\nThe prices below come from the current catalog, in USD, monthly and annual.`,
    value: `Hi {{name}},\n\nHere is how most people choose, depending on where they are in the process.\n\n- Just exploring: Essential covers everyday questions and helps you find the right professionals.\n- Actively moving: Plus is the usual next step when you are buying or selling soon.\n- Planning deeply: Premium adds comparisons, investment scenarios, and closing tracking.\n\nStart with the plan that fits today. You can change plans anytime.`,
    annual: `Hi {{name}},\n\nIf Nesti is part of your plan for the year, annual billing saves 20%. The annual price renews at that same amount.\n\n- Monthly: start small while you explore.\n- Annual: the same savings at every renewal.\n- Flexible: monthly memberships can be cancelled from your billing page.\n\nThe cards below use the current catalog, in USD. If a limited promotion is active, checkout shows that price.`,
    trial: `Hi {{name}},\n\nCreate a free Nesti account and look around before you choose a membership. There is nothing to pay to get started.\n\n- Free account: ask questions and explore professional profiles.\n- Your dashboard: keep track of your goal and the people you contact.\n- Upgrade anytime: add planning tools from your billing page when you are ready.\n\nIt takes a minute to set up, and it is yours to keep.`,
    objections: `Hi {{name}},\n\nThese are the questions people ask most before joining. If yours is not here, just reply and we will help.\n\n- Can I start for free?: Yes. A free account lets you explore and ask questions.\n- Do I have to work with a matched professional?: No. Matching suggests people who fit. You choose who to contact.\n- Can I cancel?: Monthly memberships can be cancelled from your billing page.\n- Is annual billing worth it?: Annual billing saves 20%, and it renews at that same annual amount.`,
    founder: `Hello {{name}},\n\nI am Ravinna Raveenthiran, Founder and CEO of Nesti.\n\nI built Nesti so buyers, sellers, and investors could see their next step clearly and find professionals they trust without starting over each time.\n\n- Guidance: clear answers whenever a question comes up.\n- The right people: realtors, brokers, and lawyers matched to your goal.\n- A plan: tools that keep your move organised from first search to closing.\n\nThis is my personal invitation to become a Nesti member. I would love to help you on your journey.`,
  },
};

const CTAS = {
  agent: {},
  mortgage_broker: { ravi: 'See RAVI Handle Intake' },
  lawyer: { ravi: 'See RAVI Handle Intake' },
  client: { opener: 'Start My Plan', ravi: 'Meet RAVI', matches: 'Find My Professionals', premium: 'Explore Planning Tools' },
};

const LABELS = {
  opener: 'What changes with Nesti',
  manual: 'Where the hours go',
  ravi: 'What RAVI handles',
  matches: 'How matching works',
  premium: 'What you get',
  compare: 'The three memberships',
  value: 'Which plan fits',
  annual: 'Monthly or annual',
  trial: 'How it works',
  objections: 'Common questions',
  founder: 'What membership includes',
};

export function campaignLabel(step) {
  return LABELS[step?.theme] || 'How Nesti helps';
}

function preheaderFrom(body) {
  const blocks = String(body || '').split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  const line = blocks.find((block, index) => index > 0 && !block.startsWith('-')) || blocks[0] || '';
  const flat = line.replace(/\s+/g, ' ').replace(/\{\{name\}\}/g, '').trim();
  return flat.length > 140 ? `${flat.slice(0, 137).trimEnd()}...` : flat;
}

export function campaignPreheader(body) {
  return preheaderFrom(body);
}

export function defaultCampaignContent(campaign, step, variant = 'a') {
  const role = campaign.role;
  const day1 = DAY1[role] || DAY1.agent;
  const subjects = SUBJECTS[role] || SUBJECTS.agent;
  const subject = step.id === 'd1' ? (day1[variant] || day1.a) : (subjects[step.theme] || step.subject);
  const body = (BODIES[role] || BODIES.agent)[step.theme] || BODIES.agent.opener;
  const roleCta = (CTAS[role] || {})[step.theme];
  const cta = campaign.audience === 'client' && step.id === 'd17' ? 'Create my free account' : (roleCta || step.cta || 'Continue');
  return {
    subject,
    preheader: preheaderFrom(body),
    body,
    cta,
  };
}
