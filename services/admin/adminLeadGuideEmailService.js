import OpenAI from 'openai';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import ChatConversation from '../../models/ChatConversation.js';
import ChatMessage from '../../models/ChatMessage.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import ProfessionalCallMinutes from '../../models/ProfessionalCallMinutes.js';
import ProfessionalCallTranscriptSegment from '../../models/ProfessionalCallTranscriptSegment.js';
import { fail, ok } from './adminCommon.js';
import logger from '../../utils/logger.js';
import { guideForAudience, landingChatPlanCards, loadLandingChatSettings } from '../chat/nestiLanding/landingChatConfig.js';

const AI_TIMEOUT_MS = 45_000;

function text(value) {
  return String(value || '').trim();
}

function plainText(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '[object Object]' ? '' : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(plainText).filter(Boolean).join('. ');
  if (typeof value === 'object') {
    const ordered = ['name', 'plan', 'title', 'price', 'period', 'reason', 'why', 'description', 'summary', 'text']
      .map((key) => plainText(value[key]))
      .filter(Boolean);
    return ordered.length ? ordered.join(' ') : Object.values(value).map(plainText).filter(Boolean).join(' ');
  }
  return '';
}

function audienceKey(role) {
  const raw = text(role).toLowerCase();
  if (raw === 'investor') return 'investor';
  if (raw === 'agent' || raw === 'lawyer' || raw === 'mortgage_broker' || raw === 'broker') {
    return raw === 'broker' ? 'broker' : raw;
  }
  return 'client';
}

function planLines(audience) {
  const cards = landingChatPlanCards();
  const list = audience === 'client' || audience === 'investor' ? cards.client : cards.professional;
  return list.map((plan) => `${plan.name} ${plan.price}${plan.period}: ${plan.description}`).join('\n');
}

const PROFESSIONAL_SERVICE_CARDS = [
  {
    title: /chatbot/i,
    phrase: /any page|anywhere|any website|own site|integrat/i,
    extra: 'You can place it on your own site or any page you choose.',
    line: 'Chatbot: You create and customize your own chatbot, then place it on your website or any page you choose so people can start a conversation from anywhere.',
  },
  {
    title: /storefront/i,
    phrase: /web page|own page|your own website/i,
    extra: 'It is your own web page, with your brand and your services in one place.',
    line: 'Storefront: Your storefront is your own web page. Clients see your brand, your services, and what you offer in one place.',
  },
  {
    title: /voice/i,
    phrase: /call|phone|speak/i,
    extra: 'It answers calls and speaks with people when you are away.',
    line: 'Voice agent: The voice agent answers calls and speaks with people when you are away, so a new inquiry is never left waiting.',
  },
  {
    title: /pipeline/i,
    phrase: /follow-up|next step|every lead/i,
    extra: 'It keeps every lead in view from the first message through each follow-up.',
    line: 'Pipeline: The pipeline keeps every lead in view, from the first message through each follow-up, so you always know the next step.',
  },
  {
    title: /email marketing/i,
    phrase: /campaign/i,
    extra: 'It writes and sends campaigns that stay personal.',
    line: 'Email marketing: Email marketing writes and sends campaigns that stay personal and reach the people you want to stay in touch with.',
  },
  {
    title: /^support(\s+module)?$/i,
    phrase: /module|notes|questions/i,
    extra: 'It holds notes, client questions, and the help you need while you work a lead.',
    line: 'Support: The support module holds notes, client questions, and the help you need while you work a lead.',
  },
];

const CLIENT_SERVICE_CARDS = [
  {
    title: /match|professional|team/i,
    phrase: /agent|broker|lawyer/i,
    extra: 'That match includes a real estate agent, a mortgage broker, and a real estate lawyer.',
    line: 'Matched professionals: Nesti matches you with a real estate agent, a mortgage broker, and a real estate lawyer for the purchase or sale.',
  },
  {
    title: /progress/i,
    phrase: /step/i,
    extra: 'You can see each step of the purchase or sale.',
    line: 'Progress tracking: You can see each step of the purchase or sale, so you always know what is done and what comes next.',
  },
  {
    title: /budget/i,
    phrase: /afford|budget/i,
    extra: 'The tools show what you can afford and keep the numbers clear.',
    line: 'Budget tools: Budget tools show what you can afford and keep the numbers clear while you decide.',
  },
  {
    title: /^support(\s+module)?$/i,
    phrase: /question|help/i,
    extra: 'Support stays with you so you have a place to ask questions.',
    line: 'Support: Support stays with you through the purchase or sale, so you have a place to ask questions and get help.',
  },
];

function serviceCardsFor(audience) {
  return audience === 'client' || audience === 'investor' ? CLIENT_SERVICE_CARDS : PROFESSIONAL_SERVICE_CARDS;
}

function parseModelJson(raw) {
  const source = String(raw || '').trim();
  const candidates = [];
  const fence = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) candidates.push(fence[1].trim());
  candidates.push(source);
  const first = source.indexOf('{');
  const last = source.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(source.slice(first, last + 1));
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Invalid JSON');
}

const LEAD_SOURCES = ['demo', 'landing_chat', 'direct_inquiry', 'campaign'];

async function loadLead(id) {
  const row = await EnterpriseInquiry.findById(id);
  if (!row || !LEAD_SOURCES.includes(row.source || '')) return null;
  return row;
}

function transcriptLines(items) {
  return (items || [])
    .map((item) => `${item.role}: ${text(item.text || item.content).split('###META###')[0].slice(0, 600)}`)
    .filter((line) => line.trim().length > line.indexOf(':') + 1);
}

async function conversationForLead(row) {
  const saved = transcriptLines(row?.transcript).slice(-40).join('\n');
  if (saved) return saved;
  const email = text(row?.email).toLowerCase();
  const sessionId = text(row?.session_id);
  let convo = null;
  if (sessionId) {
    convo = await ChatConversation.findOne({ channel: 'landing', session_id: sessionId }).sort({ createdAt: -1 }).select('_id').lean();
  }
  if (!convo?._id && email) {
    convo = await ChatConversation.findOne({ channel: 'landing', 'form_data.email': email }).sort({ createdAt: -1 }).select('_id').lean();
  }
  if (!convo?._id) {
    const note = text(row?.message);
    return note ? `user: ${note}` : '';
  }
  const messages = await ChatMessage.find({ conversation_id: convo._id })
    .sort({ createdAt: 1 })
    .limit(100)
    .select('role content')
    .lean();
  const chat = transcriptLines(messages.map((item) => ({
    role: item.role === 'assistant' ? 'assistant' : 'user',
    text: item.content,
  }))).slice(-40).join('\n');
  if (chat) return chat;
  const note = text(row?.message);
  return note ? `user: ${note}` : '';
}

export function formatLeadMinutes(minutes) {
  if (!minutes) return '';
  const actions = (minutes.action_items || []).map((item) => text(item?.task)).filter(Boolean);
  return [
    text(minutes.summary) ? `Summary: ${text(minutes.summary)}` : '',
    (minutes.topics || []).map(text).filter(Boolean).length ? `Topics: ${(minutes.topics || []).map(text).filter(Boolean).join('; ')}` : '',
    (minutes.decisions || []).map(text).filter(Boolean).length ? `Decisions: ${(minutes.decisions || []).map(text).filter(Boolean).join('; ')}` : '',
    (minutes.follow_ups || []).map(text).filter(Boolean).length ? `Follow-ups: ${(minutes.follow_ups || []).map(text).filter(Boolean).join('; ')}` : '',
    actions.length ? `Action items: ${actions.join('; ')}` : '',
  ].filter(Boolean).join('\n');
}

async function minutesForLead(id) {
  const calls = await ProfessionalCall.find({
    voice_target_type: 'sales',
    voice_target_id: String(id),
  }).sort({ createdAt: -1 }).limit(8).select('_id').lean();
  if (!calls.length) return '';
  const minutes = await ProfessionalCallMinutes.findOne({
    call_id: { $in: calls.map((item) => item._id) },
    status: 'ready',
  }).sort({ ready_at: -1, updatedAt: -1 }).lean();
  const written = formatLeadMinutes(minutes);
  if (!minutes?.call_id) return written;
  const segments = await ProfessionalCallTranscriptSegment.find({
    call_id: minutes.call_id,
    final: true,
  }).sort({ start_time_ms: -1, _id: -1 }).limit(30).select('speaker_name text').lean();
  const spoken = segments.reverse().map((item) => {
    const line = text(item.text);
    if (!line) return '';
    const who = /nesti voice/i.test(text(item.speaker_name)) ? 'Ravi' : 'Caller';
    return `${who}: ${line}`;
  }).filter(Boolean).join('\n');
  return [written, spoken ? `What was said on the last call:\n${spoken}` : ''].filter(Boolean).join('\n\n');
}

export async function leadNurtureSources(row, hasTranscript = false, options = {}) {
  const cached = row?.nurture_sources || {};
  let conversation = hasTranscript || Boolean(text(row?.message)) || Boolean(cached.conversation);
  if (!conversation && !options.chatChecked) {
    conversation = Boolean(await conversationForLead(row));
  }
  let minutesReady = Boolean(cached.minutes);
  let minutesAt = cached.minutes_at || null;
  const checkedAt = cached.checked_at ? new Date(cached.checked_at).getTime() : 0;
  const fresh = checkedAt > 0 && Date.now() - checkedAt < 60 * 1000;
  if (!minutesReady && row?._id && !fresh) {
    const calls = await ProfessionalCall.find({
      voice_target_type: 'sales',
      voice_target_id: String(row._id),
    }).sort({ createdAt: -1 }).limit(8).select('_id').lean();
    const minutes = calls.length
      ? await ProfessionalCallMinutes.findOne({ call_id: { $in: calls.map((item) => item._id) }, status: 'ready' }).sort({ ready_at: -1, updatedAt: -1 }).select('ready_at').lean()
      : null;
    minutesReady = Boolean(minutes);
    minutesAt = minutes?.ready_at || null;
  }
  const next = {
    conversation,
    minutes: minutesReady,
    minutes_at: minutesAt || null,
    checked_at: new Date(),
  };
  const changed = Boolean(conversation) !== Boolean(cached.conversation)
    || Boolean(minutesReady) !== Boolean(cached.minutes)
    || String(minutesAt || '') !== String(cached.minutes_at || '');
  if ((changed || (!minutesReady && !fresh)) && row?._id) {
    void EnterpriseInquiry.updateOne({ _id: row._id }, { $set: { nurture_sources: next } }).catch(() => {});
  }
  return { conversation, minutes: minutesReady, minutes_at: minutesAt || null };
}

async function readInsights(row, settings, minutes = '', knownConversation = undefined) {
  const audience = audienceKey(row.interest_role);
  const services = guideForAudience(settings || {}, audience);
  const plans = planLines(audience);
    const fromRequest = row.source === 'direct_inquiry';
    const chat = fromRequest ? '' : (knownConversation !== undefined ? knownConversation : await conversationForLead(row));
    const requestNote = [text(row.inquiry_topic) ? `Topic: ${text(row.inquiry_topic)}` : '', text(row.city) ? `City: ${text(row.city)}` : '', text(row.country) ? `Country: ${text(row.country)}` : '', text(row.company_name) ? `Company: ${text(row.company_name)}` : ''].filter(Boolean).join('\n');
    const fallback = fallbackInsights({ audience, services, plans });
  try {
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: AI_TIMEOUT_MS, maxRetries: 1 });
    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0.3,
      max_tokens: 1400,
      messages: [
        {
          role: 'system',
          content: fromRequest
            ? 'You brief an admin on one written Nesti request. There is no chat. Return only JSON with keys summary, services, plan_fit, next_step. summary is three or four sentences about what this person asked for. services is an array of strings, each "Service name: two sentences", naming only services that match their written requirements. plan_fit is one string, never an object, naming one plan from the list with its price and why it fits their message. next_step is one string. Do not mention a score. Do not say the purchase is complete.'
            : 'You brief an admin on one Nesti sales lead from the homepage conversation. Return only JSON with keys summary, services, plan_fit, next_step. summary is three or four sentences about what this person wants and how Nesti fits. services is an array of strings, each "Service name: two sentences describing how it helps this person". For a professional, include every one of these even if the chat mentioned only one: Chatbot (they create it and place it on their own site or any page), Storefront (their own web page), Voice agent (answers calls), Pipeline (tracks each lead through follow-up), Email marketing (personal campaigns), and Support (notes and client questions). You may add other services that fit. For a client or investor, include matched professionals, progress tracking, budget tools, and support, and do not add the professional modules. plan_fit is one string, never an object, naming one plan from the list with its price and why it fits. next_step is one string. Base the summary on the conversation. Do not mention a score. Do not say the purchase is complete.',
        },
        {
          role: 'user',
          content: `Name: ${text(row.full_name) || 'there'}\nRole: ${audience}\nWhat they said: ${text(row.message) || 'No note.'}\n${requestNote}\nServices for this role: ${services}\nPlans:\n${plans}\n${fromRequest ? 'Written request only. Do not invent a conversation.' : `Conversation:\n${chat || 'No chat saved yet.'}`}${text(minutes) ? `\nLast call minutes:\n${text(minutes)}` : ''}`,
        },
      ],
    });
    const raw = completion.choices?.[0]?.message?.content || '';
    const json = parseModelJson(raw);
    return {
      summary: plainText(json.summary).slice(0, 1200) || fallback.summary,
      services: Array.isArray(json.services) ? json.services.map((item) => plainText(item)).filter(Boolean).slice(0, 12) : fallback.services,
      plan_fit: plainText(json.plan_fit).slice(0, 500) || fallback.plan_fit,
      next_step: plainText(json.next_step).slice(0, 400) || fallback.next_step,
    };
  } catch (error) {
    logger.warn('Admin lead insight used the role template', { error: error?.message });
    return fallback;
  }
}

function fallbackInsights({ audience, services, plans }) {
  return {
    summary: `This ${audience.replaceAll('_', ' ')} is not on a plan yet. The next step is a subscription that matches the work they described.`,
    services: serviceCardsFor(audience).map((card) => card.line),
    plan_fit: plans.split('\n')[1] || plans.split('\n')[0] || 'Start with the middle plan.',
    next_step: 'Call or follow up, then ask them to create an account and start the subscription.',
  };
}

const insightTimers = new Map();
const INSIGHT_DEBOUNCE_MS = 60_000;

export async function refreshAdminLeadInsights(id) {
  const row = await loadLead(id);
  if (!row) return null;
  const settings = await loadLandingChatSettings().catch(() => null);
  const [conversation, minutes] = await Promise.all([
    conversationForLead(row).catch(() => ''),
    minutesForLead(row._id).catch(() => ''),
  ]);
  const insight = await readInsights(row, settings, minutes, conversation);
  const insights = { ...insight, generated_at: new Date() };
  await EnterpriseInquiry.updateOne(
    { _id: row._id },
    { $set: { insights, follow_up_pending: false } },
  );
  const { emitAdminPlatformLead } = await import('../realtime/workspaceSocket.js');
  emitAdminPlatformLead({
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    href: `/admin/leads/detail/${row._id}`,
  });
  return insights;
}

export function queueAdminLeadInsights(id, options = {}) {
  const key = String(id || '');
  if (!key) return;
  const pending = insightTimers.get(key);
  if (pending) clearTimeout(pending);
  const timer = setTimeout(() => {
    insightTimers.delete(key);
    refreshAdminLeadInsights(key).catch((error) => {
      logger.warn('Admin lead insights were not refreshed', { inquiry_id: key, source: options.source || '', error: error?.message });
    });
  }, INSIGHT_DEBOUNCE_MS + Math.max(0, Number(options.delayMs) || 0));
  timer.unref?.();
  insightTimers.set(key, timer);
}

export async function resumeMissingAdminLeadInsights() {
  if (EnterpriseInquiry.db?.readyState !== 1) return 0;
  const rows = await EnterpriseInquiry.find({
    source: { $in: LEAD_SOURCES },
    $or: [
      { follow_up_pending: true },
      { 'insights.summary': { $in: ['', null] } },
    ],
  }).select('_id').limit(100).lean();
  rows.forEach((row, index) => queueAdminLeadInsights(row._id, { delayMs: index * 5000, source: 'resume' }));
  return rows.length;
}

export async function insightAdminLeadService(id) {
  const row = await loadLead(id);
  if (!row) return fail(404, 'Admin lead not found.');
  const insights = await refreshAdminLeadInsights(row._id);
  return ok({ insights });
}

export async function closeAdminLeadService(id, body) {
  const row = await loadLead(id);
  if (!row) return fail(404, 'Admin lead not found.');
  const outcome = text(body?.outcome).toLowerCase();
  if (outcome !== 'won' && outcome !== 'lost') return fail(400, 'Choose won or lost.');
  if (outcome === 'won') {
    let user = row.user_id
      ? await User.findById(row.user_id).select('_id').lean()
      : null;
    if (!user && text(row.email)) {
      user = await User.findOne({ email: text(row.email) })
        .collation({ locale: 'en', strength: 2 })
        .select('_id')
        .lean();
    }
    if (!user?._id) return fail(409, 'A lead can be marked joined only after a linked account subscribes.');
    const [professionalSubscription, clientSubscription] = await Promise.all([
      Subscription.exists({ user_id: user._id, status: { $in: ['free_trial', 'trialing', 'active', 'past_due'] } }),
      ClientSubscription.exists({ user_id: user._id, status: { $in: ['trialing', 'active', 'past_due'] } }),
    ]);
    if (!professionalSubscription && !clientSubscription) {
      return fail(409, 'A lead can be marked joined only after a linked account subscribes.');
    }
  }
  row.close_outcome = outcome;
  row.close_note = text(body?.note).slice(0, 1000);
  row.closed_at = new Date();
  row.status = 'resolved';
  if (outcome === 'won') row.pipeline_stage = 'ready';
  await row.save();
  const { stopJourneys } = await import('../campaign/campaignJourney.js');
  if (row.email) {
    await stopJourneys(row.email, { paid: true });
    if (outcome === 'won') {
      const { stopAcquisitionOnConversion } = await import('./salesCallQueueService.js');
      await stopAcquisitionOnConversion(row.email, 'closed_won').catch(() => {});
    }
  }
  await import('./adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  await import('../../controllers/adminCampaign/studioReads.js').then((mod) => mod.clearStudioReads()).catch(() => {});
  const { emitAdminPlatformLead } = await import('../realtime/workspaceSocket.js');
  emitAdminPlatformLead({
    schema: 1,
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    stage: outcome === 'lost' ? 'closed' : 'ready',
    close_outcome: row.close_outcome,
    href: `/admin/leads/detail/${row._id}`,
  });
  return ok({
    close_outcome: row.close_outcome,
    close_note: row.close_note,
    closed_at: row.closed_at,
    stage: outcome === 'lost' ? 'closed' : 'ready',
  });
}
