import OpenAI from 'openai';
import crypto from 'crypto';
import mongoose from 'mongoose';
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
import sendEmail from '../../utils/sendEmail.js';
import logger from '../../utils/logger.js';
import { formalityFor, guideForAudience, landingBotIdentity, landingChatPlanCards, loadLandingChatSettings, personalityFor } from '../chat/nestiLanding/landingChatConfig.js';
import { supportEmail } from '../../constants/support.js';
import { enqueueEmail } from '../email/emailDeliveryService.js';
import { salesLeadUnsubscribeUrl } from '../nurture/nurtureUnsubscribe.js';
import { normalizeSalesEmailBody, renderSalesLeadEmail, repeatsTitledServiceCard, salesPlanCards, salesTemplateFor } from './salesLeadEmailTemplates.js';
import { publicAppOrigin } from '../email/publicAppOrigin.js';

export const salesEmailDeps = { sendEmail, enqueueEmail };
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

function bulletTitle(line) {
  const raw = text(line).replace(/^[-•*]\s+/, '');
  const splitAt = raw.indexOf(':');
  return (splitAt < 0 ? raw : raw.slice(0, splitAt)).trim();
}

function ensureServiceCards(body, audience) {
  const cleaned = cleanEmailBody(body);
  if (!cleaned) return '';
  const specs = serviceCardsFor(audience);
  const lines = cleaned.split('\n');
  const intro = [];
  const cards = [];
  const closing = [];
  let seenBullet = false;
  lines.forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (/^[-•*]\s+/.test(trimmed) && !closing.length) {
      seenBullet = true;
      if (repeatsTitledServiceCard(trimmed, lines)) return;
      cards.push(trimmed);
      return;
    }
    if (/^here(?:'s|’s| is) how nesti can support\b/i.test(trimmed)) return;
    if (!seenBullet) intro.push(trimmed);
    else closing.push(trimmed);
  });
  const used = new Set();
  const required = specs.map((spec) => {
    const index = cards.findIndex((card, cardIndex) => !used.has(cardIndex) && spec.title.test(bulletTitle(card)));
    if (index < 0) return `- ${spec.line}`;
    used.add(index);
    const card = cards[index].replace(/^[•*]\s+/, '- ');
    if (spec.phrase.test(card)) return card;
    const base = card.replace(/[.!?]+\s*$/, '');
    return `${base}. ${spec.extra}`;
  });
  const extras = cards.filter((_, index) => !used.has(index)).map((card) => card.replace(/^[•*]\s+/, '- '));
  return [intro.join('\n\n'), [...required, ...extras].join('\n'), closing.join('\n\n')]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n');
}

function cleanEmailBody(value) {
  return normalizeSalesEmailBody(value);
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

function fallbackEmail({ name, audience, services, plans, role = '' }) {
  const who = name || 'there';
  const template = salesTemplateFor(role || audience);
  return {
    subject: template.subject,
    body: ensureServiceCards(`Hi ${who},\n\n${template.intro} ${services}\n\nPlans you can start:\n${plans.split('\n').map((line) => `- ${line}`).join('\n')}\n\nCreate an account and start the subscription that fits. A specialist can walk you through it if you reply to this email.`, audience),
  };
}

async function loadLead(id) {
  const row = await EnterpriseInquiry.findById(id);
  if (!row || !['demo', 'contact', 'landing_chat', 'direct_inquiry'].includes(row.source || '')) return null;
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

// A nurture draft uses one source the admin picked: the chat, or the saved minutes.
export function nurtureContext({ source = '', conversation = '', minutes = '' } = {}) {
  const chosen = text(source).toLowerCase();
  if (chosen === 'minutes') {
    return text(minutes)
      ? { ok: true, source: 'minutes', label: 'Meeting minutes', text: text(minutes) }
      : { ok: false, message: 'No meeting minutes are ready for this lead yet.' };
  }
  if (chosen === 'conversation') {
    return text(conversation)
      ? { ok: true, source: 'conversation', label: 'Conversation', text: text(conversation) }
      : { ok: false, message: 'No conversation is saved for this lead yet.' };
  }
  if (text(conversation)) return { ok: true, source: 'conversation', label: 'Conversation', text: text(conversation) };
  if (text(minutes)) return { ok: true, source: 'minutes', label: 'Meeting minutes', text: text(minutes) };
  return { ok: true, source: '', label: 'Lead note', text: '' };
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

async function readEmail({ row, insight, instruction = '', currentSubject = '', currentBody = '', sourceLabel: pickedLabel = 'Lead note', sourceText = '', settings: givenSettings = null }) {
  const sourceLabel = row.source === 'direct_inquiry' && pickedLabel === 'Conversation' && !transcriptLines(row.transcript).length ? 'Written request' : pickedLabel;
  const audience = audienceKey(row.interest_role);
  const settings = givenSettings || await loadLandingChatSettings().catch(() => null);
  const services = guideForAudience(settings || {}, audience);
  const plans = planLines(audience);
  const { botName } = landingBotIdentity(settings || {});
  const persona = personalityFor(settings?.personality);
  const register = formalityFor(settings?.formality);
  const fallback = fallbackEmail({ name: text(row.full_name), audience, services, plans, role: row.interest_role });
  const serviceLines = (insight?.services || []).map((line) => `- ${line}`).join('\n');
  const note = text(sourceText);
  const clippedNote = note.length > 2800 ? note.slice(-2800) : note;
  try {
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: AI_TIMEOUT_MS, maxRetries: 0 });
    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0.4,
      max_tokens: 1100,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are ${botName} at Nesti. ${persona.directive} ${register.directive} Write the subscription email in that voice. Return only JSON with keys subject and body. Body is plain text. When Current email is None yet, write a new email from the note and do not reuse an older pitch. Open with their name and one paragraph taken from the provided ${sourceLabel.toLowerCase()}. When that note is meeting minutes, write about the last call and what the caller asked for, using the minutes and the spoken lines. Do not invent a call, a chat, or a request that is not in that note. Then one line per service, each on its own line, starting with "- ", then the service name, a colon, and two sentences. Do not also describe those services in a paragraph or in a second list. For a professional, include all of these lines even when the chat mentioned only one: Chatbot, Storefront, Voice agent, Pipeline, Email marketing, and Support. The chatbot line must say they can place it on their own site or any page. The storefront line must say it is their own web page. The voice agent line must describe answering calls. The pipeline line must describe tracking each lead through follow-up. The email marketing line must describe personal campaigns. The support line must describe the support module for notes and client questions. You may add other relevant service lines after these. For a client or investor, include matched professionals, progress tracking, budget tools, and support, and do not add those professional modules. Each service line must start at the beginning of its own line. Do not place several services in one paragraph. Then one short paragraph that names the recommended plan and why it fits. Do not list the other plans or their features. Close by inviting them once to create an account and start that subscription. Never use asterisks or markdown. Do not mention a score. Do not say the purchase is complete. If a revision note is present, revise the current email to follow it, keep the same person, and still include every required service line.`,
        },
        {
          role: 'user',
          content: `Name: ${text(row.full_name) || 'there'}\nRole: ${audience}\nInsight summary: ${text(insight?.summary)}\nServices:\n${serviceLines || services}\nPlan fit: ${text(insight?.plan_fit)}\nNext step: ${text(insight?.next_step)}\nPlan list:\n${plans}\n${sourceLabel}:\n${clippedNote || 'None saved.'}\nRevision note: ${text(instruction) || 'None.'}\nCurrent subject: ${text(currentSubject) || 'None.'}\nCurrent email:\n${cleanEmailBody(currentBody) || 'None yet.'}`,
        },
      ],
    });
    const raw = completion.choices?.[0]?.message?.content || '';
    const json = parseModelJson(raw);
    return {
      subject: text(json.subject).slice(0, 200) || fallback.subject,
      body: ensureServiceCards(cleanEmailBody(json.body), audience).slice(0, 6000) || fallback.body,
      used_template: false,
    };
  } catch (error) {
    logger.warn(`Admin lead email draft used the role template. Reason: ${error?.message || 'the model reply could not be read'}.`);
    return { ...fallback, used_template: true };
  }
}

const DRAFT_PENDING_MS = 2 * 60 * 1000;
export const DRAFT_NOT_WRITTEN = 'The email was not written. Try again.';
const DESK_SOURCES = ['demo', 'contact', 'landing_chat', 'direct_inquiry'];

export function emailDraftIsPending(draft, now = Date.now()) {
  if (!draft?.pending) return false;
  const at = new Date(draft.pending_at || 0).getTime();
  return Boolean(at) && now - at < DRAFT_PENDING_MS;
}

function draftRecord({ subject, body, origin, source = '', usedTemplate = false, epoch = 0 }) {
  const picked = source === 'minutes' || source === 'conversation' ? source : '';
  const nextEpoch = Number(epoch);
  return {
    subject: text(subject).slice(0, 200),
    body: cleanEmailBody(body).slice(0, 6000),
    origin: origin === 'manual' ? 'manual' : (origin === 'auto' ? 'auto' : ''),
    source: picked,
    pending: false,
    pending_at: null,
    used_template: Boolean(usedTemplate),
    error: '',
    epoch: Number.isFinite(nextEpoch) ? nextEpoch : 0,
    updated_at: new Date(),
  };
}

function assignEmailDraft(row, subject, body, origin, source = '', usedTemplate = false) {
  const picked = source === 'minutes' || source === 'conversation' ? source : text(row.email_draft?.source);
  row.email_draft = draftRecord({
    subject,
    body,
    origin,
    source: picked,
    usedTemplate,
    epoch: Number(row.email_draft?.epoch || 0),
  });
}

export function abandonStaleEmailDraft(row) {
  if (!row?._id || !row.email_draft?.pending || emailDraftIsPending(row.email_draft)) return false;
  void EnterpriseInquiry.updateOne(
    { _id: row._id, 'email_draft.pending_at': row.email_draft.pending_at },
    { $set: { 'email_draft.pending': false, 'email_draft.pending_at': null, 'email_draft.error': DRAFT_NOT_WRITTEN } },
  ).catch(() => {});
  return true;
}

export async function draftAdminLeadEmailService(id, input = {}) {
  const row = await loadLead(id);
  if (!row) return fail(404, 'Admin lead not found.');
  if (!text(row.email)) return fail(400, 'This lead has no email address.');
  const requested = text(input.source).toLowerCase();
  const source = requested === 'minutes' || requested === 'conversation' ? requested : '';
  const pendingAt = new Date();
  await EnterpriseInquiry.updateOne(
    { _id: row._id },
    { $set: { 'email_draft.pending': true, 'email_draft.pending_at': pendingAt, 'email_draft.error': '' } },
  );
  void finishAdminLeadDraft(String(row._id), {
    instruction: text(input.instruction).slice(0, 800),
    currentSubject: text(input.subject).slice(0, 200),
    currentBody: cleanEmailBody(input.body).slice(0, 6000),
    source,
    pendingAt,
    lead: {
      _id: row._id,
      interest_role: row.interest_role,
      full_name: row.full_name,
      source: row.source,
      message: row.message,
      transcript: row.transcript,
      insights: row.insights,
      inquiry_topic: row.inquiry_topic,
      city: row.city,
      country: row.country,
      company_name: row.company_name,
      email: row.email,
      session_id: row.session_id,
      email_draft: { source: row.email_draft?.source || '', epoch: Number(row.email_draft?.epoch || 0) },
    },
  });
  return ok({ pending: true, pending_at: pendingAt, to_email: text(row.email) });
}

function announceDraftReady(id) {
  return import('../realtime/workspaceSocket.js').then(({ emitAdminPlatformLead }) => {
    emitAdminPlatformLead({
      kind: 'admin_lead_draft_ready',
      inquiry_id: String(id),
      href: `/admin/leads/detail/${id}`,
    });
  }).catch(() => {});
}

async function finishAdminLeadDraft(id, snapshot) {
  try {
    const stamp = await EnterpriseInquiry.findById(id).select('email_draft.pending_at email_draft.epoch').lean();
    if (!stamp) return;
    if (new Date(stamp.email_draft?.pending_at || 0).getTime() !== new Date(snapshot.pendingAt).getTime()) return;
    const row = snapshot.lead;
    const started = Date.now();
    const [conversation, minutes] = await Promise.all([
      conversationForLead(row),
      snapshot.source === 'conversation' ? '' : minutesForLead(id),
    ]);
    const context = nurtureContext({ source: snapshot.source, conversation, minutes });
    if (snapshot.source && !context.ok) {
      await EnterpriseInquiry.updateOne(
        { _id: id, 'email_draft.pending_at': snapshot.pendingAt },
        { $set: { 'email_draft.pending': false, 'email_draft.pending_at': null, 'email_draft.error': context.message } },
      );
      await announceDraftReady(id);
      return;
    }
    const settings = await loadLandingChatSettings().catch(() => null);
    const audience = audienceKey(row.interest_role);
    const insight = text(row.insights?.summary)
      ? row.insights
      : fallbackInsights({
        audience,
        services: guideForAudience(settings || {}, audience),
        plans: planLines(audience),
      });
    const drafted = await readEmail({
      row,
      insight,
      instruction: snapshot.instruction,
      currentSubject: snapshot.currentSubject,
      currentBody: snapshot.currentBody,
      sourceLabel: context.label,
      sourceText: context.ok ? context.text : '',
      settings,
    });
    const source = snapshot.source === 'minutes' || snapshot.source === 'conversation'
      ? snapshot.source
      : text(row.email_draft?.source);
    const saved = await EnterpriseInquiry.updateOne(
      { _id: id, 'email_draft.pending_at': snapshot.pendingAt },
      { $set: { email_draft: draftRecord({
        subject: drafted.subject,
        body: drafted.body,
        origin: 'manual',
        source,
        usedTemplate: drafted.used_template,
        epoch: Number(stamp.email_draft?.epoch || row.email_draft?.epoch || 0),
      }) } },
    );
    if (saved?.modifiedCount) logger.info(`Nurture draft ready in ${Math.max(1, Math.round((Date.now() - started) / 1000))} seconds.`);
    if (!saved?.modifiedCount) return;
    await announceDraftReady(id);
  } catch (error) {
    logger.warn('Admin lead draft was not written', { error: error?.message, inquiry_id: id });
    await EnterpriseInquiry.updateOne(
      { _id: id, 'email_draft.pending_at': snapshot.pendingAt },
      { $set: { 'email_draft.pending': false, 'email_draft.pending_at': null, 'email_draft.error': DRAFT_NOT_WRITTEN } },
    ).catch(() => {});
  }
}

const followUpQueue = new Map();
const followUpTimers = new Map();
const FOLLOW_UP_DEBOUNCE_MS = 60_000;

function runAdminLeadFollowUp(key, source) {
  if (followUpQueue.has(key)) {
    followUpQueue.set(key, { state: 'again', source: source || followUpQueue.get(key).source });
    return;
  }
  followUpQueue.set(key, { state: 'run', source });
  const run = async (current) => {
    try {
      await prepareAdminLeadFollowUp(key, { source: current });
    } catch (error) {
      logger.warn('Admin lead follow-up was not prepared', { error: error?.message });
    } finally {
      const next = followUpQueue.get(key);
      if (next?.state === 'again') {
        followUpQueue.set(key, { state: 'run', source: next.source });
        await run(next.source);
      } else {
        followUpQueue.delete(key);
      }
    }
  };
  void run(source);
}

export function queueAdminLeadFollowUp(id, options = {}) {
  const key = String(id || '');
  if (!key) return;
  const pending = followUpTimers.get(key);
  if (pending) clearTimeout(pending.timer);
  const source = text(options.source) || pending?.source || '';
  const timer = setTimeout(() => {
    followUpTimers.delete(key);
    runAdminLeadFollowUp(key, source);
  }, FOLLOW_UP_DEBOUNCE_MS + Math.max(0, Number(options.delayMs) || 0));
  timer.unref?.();
  followUpTimers.set(key, { timer, source });
  void EnterpriseInquiry.updateOne({ _id: key }, { $set: { follow_up_pending: true } }).catch((error) => {
    logger.warn('Admin lead follow-up was not marked pending', { error: error?.message });
  });
}

export async function resumePendingAdminLeadFollowUps() {
  const rows = await EnterpriseInquiry.find({
    $or: [
      { follow_up_pending: true },
      { email: { $nin: ['', null] }, 'insights.summary': { $in: ['', null] } },
    ],
  }).select('_id').limit(100).lean();
  rows.forEach((row, index) => queueAdminLeadFollowUp(row._id, { delayMs: index * 5000 }));
  return rows.length;
}

export async function prepareAdminLeadFollowUp(id, options = {}) {
  const row = await loadLead(id);
  if (!row || !text(row.email)) {
    if (row?.follow_up_pending) {
      await EnterpriseInquiry.updateOne({ _id: row._id }, { $set: { follow_up_pending: false } });
    }
    return null;
  }
  const hasDraft = text(row.email_draft?.subject) || text(row.email_draft?.body);
  const manual = Boolean(hasDraft) && row.email_draft?.origin === 'manual';
  const keepInsight = manual && text(row.insights?.summary) && options.source !== 'minutes';
  const settings = keepInsight ? null : await loadLandingChatSettings().catch(() => null);
  let conversation;
  let minutes = '';
  if (!manual) {
    [conversation, minutes] = await Promise.all([
      conversationForLead(row),
      minutesForLead(row._id),
    ]);
  } else if (!keepInsight && options.source === 'minutes') {
    minutes = await minutesForLead(row._id);
  }
  const insight = keepInsight ? row.insights : await readInsights(row, settings, minutes, conversation);
  if (!keepInsight) row.insights = { ...insight, generated_at: new Date() };
  let drafted = null;
  if (!manual) {
    const preferred = nurtureContext({ source: options.source || row.email_draft?.source, conversation, minutes });
    const context = preferred.ok ? preferred : nurtureContext({ conversation, minutes });
    drafted = await readEmail({
      row,
      insight,
      sourceLabel: context.label,
      sourceText: context.text,
      settings,
    });
    assignEmailDraft(row, drafted.subject, drafted.body, 'auto', context.source);
  }
  const draftFilter = drafted ? {
    'email_draft.origin': { $ne: 'manual' },
    $or: [
      { 'email_draft.pending': { $ne: true } },
      { 'email_draft.pending_at': { $lt: new Date(Date.now() - DRAFT_PENDING_MS) } },
    ],
  } : {};
  const saved = await EnterpriseInquiry.updateOne(
    { _id: row._id, ...draftFilter },
    { $set: { insights: row.insights, follow_up_pending: false, ...(drafted ? { email_draft: row.email_draft } : {}) } },
  );
  if (drafted && !saved?.modifiedCount) {
    await EnterpriseInquiry.updateOne(
      { _id: row._id },
      { $set: { insights: row.insights, follow_up_pending: false } },
    );
  }
  const { emitAdminPlatformLead } = await import('../realtime/workspaceSocket.js');
  emitAdminPlatformLead({
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    href: `/admin/leads/detail/${row._id}`,
  });
  return row;
}

export async function saveAdminLeadEmailDraftService(id, input = {}) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const subject = text(input.subject).slice(0, 200);
  const body = cleanEmailBody(input.body).slice(0, 6000);
  const expectedEpoch = Number.isInteger(input.epoch) ? input.epoch : 0;
  const emailDraft = subject || body
    ? draftRecord({ subject, body, origin: 'manual', source: text(input.source).toLowerCase(), epoch: expectedEpoch })
    : draftRecord({ subject: '', body: '', origin: '', source: '', epoch: expectedEpoch });
  const filter = { _id: id, source: { $in: DESK_SOURCES } };
  if (expectedEpoch === 0) {
    filter.$or = [
      { 'email_draft.epoch': 0 },
      { 'email_draft.epoch': null },
      { 'email_draft.epoch': { $exists: false } },
    ];
  } else {
    filter['email_draft.epoch'] = expectedEpoch;
  }
  const saved = await EnterpriseInquiry.updateOne(filter, { $set: { email_draft: emailDraft } });
  const matched = saved?.matchedCount != null ? Number(saved.matchedCount) : Number(saved?.modifiedCount || 0);
  if (!matched) {
    const exists = await EnterpriseInquiry.exists({ _id: id, source: { $in: DESK_SOURCES } });
    if (!exists) return fail(404, 'Admin lead not found.');
    const current = await EnterpriseInquiry.findOne({ _id: id, source: { $in: DESK_SOURCES } }).select('email_draft.epoch').lean();
    return ok({ skipped: true, epoch: Number(current?.email_draft?.epoch || 0) });
  }
  return ok({
    subject: emailDraft.subject,
    body: emailDraft.body,
    source: emailDraft.source,
    epoch: emailDraft.epoch,
    updated_at: emailDraft.updated_at,
  });
}

async function currentGuideEmails(id, fallback = []) {
  const query = EnterpriseInquiry.findById(id);
  if (query && typeof query.select === 'function') {
    const fresh = await query.select('guide_emails').lean();
    if (Array.isArray(fresh?.guide_emails)) return fresh.guide_emails;
  }
  const row = await query;
  if (Array.isArray(row?.guide_emails)) return row.guide_emails;
  return fallback;
}

function presentPlanCards(cards) {
  if (!Array.isArray(cards)) return undefined;
  return cards.map((plan) => ({
    name: plan.name || '',
    price: plan.price || '',
    description: plan.description || '',
    features: Array.isArray(plan.features) ? plan.features : [],
    popular: Boolean(plan.popular),
  }));
}

function presentGuideEmails(items) {
  return (items || []).map((item) => ({
    to_email: item.to_email,
    subject: item.subject,
    body: item.body,
    plan_cards: presentPlanCards(item.plan_cards),
    type: item.type || 'manual',
    status: item.status,
    failure_reason: item.failure_reason || '',
    idempotency_key: item.idempotency_key || '',
    sent_at: item.sent_at,
  }));
}

export async function sendAdminLeadEmailService(id, body) {
  const row = await loadLead(id);
  if (!row) return fail(404, 'Admin lead not found.');
  const to = text(row.email);
  const subject = text(body?.subject).slice(0, 200);
  const message = cleanEmailBody(body?.body).slice(0, 6000);
  if (!to) return fail(400, 'This lead has no email address.');
  if (!subject || !message) return fail(400, 'Subject and message are required.');
  if (row.email_opted_out) return fail(409, 'This lead unsubscribed from Nesti emails.');
  if (!publicAppOrigin()) return fail(503, 'The public site address is not configured, so this email was not sent.');
  const unsubscribeUrl = salesLeadUnsubscribeUrl(row._id);
  if (!unsubscribeUrl) return fail(503, 'The unsubscribe link is not configured, so this email was not sent.');
  const justSent = (row.guide_emails || []).some((item) => (
    item.status === 'sent'
    && text(item.subject) === subject
    && text(item.body) === message
    && Date.now() - new Date(item.sent_at || 0).getTime() < 10 * 60 * 1000
  ));
  if (justSent && body?.confirm_resend !== true) {
    return fail(409, 'This email was just sent. Confirm to send it again.');
  }
  const entry = {
      to_email: to,
      subject,
      body: message,
    plan_cards: salesPlanCards(row.interest_role),
      type: 'manual',
    status: 'queued',
      idempotency_key: crypto.randomUUID(),
    queued_at: new Date(),
    sent_at: null,
  };
  const claimed = await EnterpriseInquiry.updateOne(
    {
      _id: row._id,
      guide_emails: {
        $not: {
          $elemMatch: { status: { $in: ['queued', 'sending'] }, to_email: to, subject, body: message },
        },
      },
    },
    { $push: { guide_emails: entry } },
  );
  if (!claimed?.modifiedCount) {
    const history = await currentGuideEmails(row._id, row.guide_emails);
    return ok({ queued: true, sent: false, duplicate: true, guide_emails: presentGuideEmails(history) });
  }
  const history = [...(row.guide_emails || []), entry];
  const rendered = renderSalesLeadEmail({
    role: row.interest_role,
    name: text(row.full_name),
    subject,
    body: message,
    unsubscribeUrl,
  });
  try {
    await salesEmailDeps.enqueueEmail({
      email: to,
      subject: rendered.subject,
      message: rendered.text,
      htmlMessage: rendered.html,
      replyTo: supportEmail(),
      idempotencyKey: entry.idempotency_key,
      source: 'admin_lead',
      inquiryId: String(row._id),
    });
  } catch (error) {
    logger.warn('Admin lead email was not queued', { error: error?.message, inquiry_id: String(row._id) });
    entry.status = 'failed';
    await EnterpriseInquiry.updateOne(
      { _id: row._id },
      { $set: { 'guide_emails.$[email].status': 'failed' } },
      { arrayFilters: [{ 'email.idempotency_key': entry.idempotency_key }] },
    ).catch(() => {});
    return fail(502, 'The email could not be queued. The attempt has been recorded.');
  }
  const currentEpoch = Number(row.email_draft?.epoch || 0);
  const clearFilter = { _id: row._id };
  if (currentEpoch === 0) {
    clearFilter.$or = [
      { 'email_draft.epoch': 0 },
      { 'email_draft.epoch': null },
      { 'email_draft.epoch': { $exists: false } },
    ];
  } else {
    clearFilter['email_draft.epoch'] = currentEpoch;
  }
  await EnterpriseInquiry.updateOne(
    clearFilter,
    { $set: { email_draft: draftRecord({
      subject: '',
      body: '',
      origin: '',
      source: '',
      epoch: currentEpoch + 1,
    }) } },
  ).catch((error) => {
    logger.warn('Admin lead draft was not cleared after the email was queued', { error: error?.message, inquiry_id: String(row._id) });
  });
  return ok({ queued: true, sent: false, guide_emails: presentGuideEmails(history) });
}

function fallbackInsights({ audience, services, plans }) {
  return {
    summary: `This ${audience.replaceAll('_', ' ')} is not on a plan yet. The next step is a subscription that matches the work they described.`,
    services: serviceCardsFor(audience).map((card) => card.line),
    plan_fit: plans.split('\n')[1] || plans.split('\n')[0] || 'Start with the middle plan.',
    next_step: 'Send the nurture email, then ask them to create an account and start the subscription.',
  };
}

export async function insightAdminLeadService(id) {
  const row = await loadLead(id);
  if (!row) return fail(404, 'Admin lead not found.');
  const settings = await loadLandingChatSettings().catch(() => null);
  const insight = await readInsights(row, settings, await minutesForLead(row._id).catch(() => ''));
  row.insights = { ...insight, generated_at: new Date() };
  await EnterpriseInquiry.updateOne({ _id: row._id }, { $set: { insights: row.insights } });
  return ok({ insights: row.insights });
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
  if (row.email) await stopJourneys(row.email, { paid: true });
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
