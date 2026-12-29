import mongoose from 'mongoose';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import User from '../../models/User.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import { fail, ok } from './adminCommon.js';
import { pickSalesPhone } from '../proChat/voicePhone.js';
import { syncLandingChatsOntoDesk } from '../chat/nestiLanding/notifyAdminsOfLandingLead.js';
import ChatConversation from '../../models/ChatConversation.js';
import ChatMessage from '../../models/ChatMessage.js';
import { parsePageLimitPagination } from '../../utils/pagination.js';
import { emitAdminPlatformLead } from '../realtime/workspaceSocket.js';
import logger from '../../utils/logger.js';
import { DRAFT_NOT_WRITTEN, abandonStaleEmailDraft, emailDraftIsPending, leadNurtureSources, queueAdminLeadFollowUp } from './adminLeadGuideEmailService.js';
import { salesPlanCards, salesTemplateFor } from './salesLeadEmailTemplates.js';
import { reconcileGuideEmails } from '../../jobs/emailOutboxJob.js';
import {
  cleanDisplayText,
  lastVisibleMessage,
  leadStatus,
  recommendedAdminLeadAction,
  resolveAdminPipelineStage,
  userChatTurns,
} from './adminPipelineStage.js';

const SUBSCRIBED = ['free_trial', 'trialing', 'active', 'past_due'];
// Admin lead pipeline should only include homepage chatbot and direct inquiry records.
// Property-match records are a separate lead detail surface and should not be counted here.
const DESK_SOURCES = ['landing_chat', 'direct_inquiry'];

function text(value) {
  return String(value || '').trim();
}

function displayCompany(value) {
  const company = text(value);
  if (!company || /^homepage chat$/i.test(company)) return '';
  return company;
}

function deskSource(source) {
  if (source === 'landing_chat') return 'Chatbot';
  if (source === 'direct_inquiry') return 'Direct query';
  if (source === 'contact') return 'Contact';
  if (source === 'demo') return 'Demo';
  return source || 'Lead';
}

function deskTopic(row) {
  const topic = text(row.inquiry_topic);
  // The homepage chat form defaults to "inquiry". That is not a direct quick inquiry.
  if (text(row.source) === 'landing_chat' && (!topic || topic === 'inquiry')) return '';
  return topic;
}

async function presentInquiries(inquiries, { fullTranscript = false } = {}) {
  const emails = [...new Set(inquiries.map((row) => text(row.email).toLowerCase()).filter(Boolean))];
  const emailUsers = emails.length
    ? await User.find({ email: { $in: emails } }).collation({ locale: 'en', strength: 2 }).select('_id email first_name last_name phone role').lean()
    : [];
  const userIds = [
    ...new Set([
      ...inquiries.map((row) => (row.user_id ? String(row.user_id) : '')).filter(Boolean),
      ...emailUsers.map((user) => String(user._id)),
    ]),
  ];
  const [users, profiles, proSubs, clientSubs] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select('first_name last_name email phone role').lean() : [],
    userIds.length ? ProfessionalProfile.find({ user_id: { $in: userIds } }).select('user_id phone').lean() : [],
    userIds.length
      ? Subscription.find({ user_id: { $in: userIds }, status: { $in: SUBSCRIBED } }).select('user_id').lean()
      : [],
    userIds.length
      ? ClientSubscription.find({ user_id: { $in: userIds }, status: { $in: ['trialing', 'active', 'past_due'] } }).select('user_id').lean()
      : [],
  ]);
  const subscribed = new Set([
    ...proSubs.map((row) => String(row.user_id)),
    ...clientSubs.map((row) => String(row.user_id)),
  ]);
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const profilePhoneByUser = new Map(profiles.map((profile) => [String(profile.user_id), profile.phone]));
  const usersByEmail = new Map(emailUsers.map((user) => [text(user.email).toLowerCase(), user]));

  return inquiries.map((row) => {
    abandonStaleEmailDraft(row);
    const linked = row.user_id ? usersById.get(String(row.user_id)) : null;
    const user = linked || usersByEmail.get(text(row.email).toLowerCase()) || null;
    const company = displayCompany(row.company_name);
    return {
      id: String(row._id),
      name: text(row.full_name) || [user?.first_name, user?.last_name].filter(Boolean).join(' ') || company,
      email: text(row.email) || user?.email || '',
      phone: pickSalesPhone({
        inquiryPhone: row.phone,
        profilePhone: user?._id ? profilePhoneByUser.get(String(user._id)) : '',
        userPhone: user?.phone,
      }),
      role: text(row.interest_role) || (text(row.source) === 'direct_inquiry' ? 'visitor' : (user?.role || 'lead')),
      source: deskSource(row.source),
      source_key: text(row.source),
      topic: deskTopic(row),
      city: text(row.city),
      country: text(row.country),
      company_name: company,
      message: cleanDisplayText(row.message),
      last_message: lastVisibleMessage(row),
      conversation_turns: userChatTurns(row),
      lead_score: row.lead_score ?? null,
      lead_grade: row.lead_grade || '',
      chat_state: row.chat_state || null,
      chat_events: Array.isArray(row.chat_events) ? row.chat_events : [],
      on_plan: Boolean(user && subscribed.has(String(user._id))),
      created_at: row.createdAt || null,
      transcript: Array.isArray(row.transcript)
        ? (fullTranscript ? row.transcript : row.transcript.slice(-12)).map((item) => ({
          role: item.role,
          text: cleanDisplayText(item.text),
        }))
        : [],
      stage: row.resolved_pipeline_stage || resolveAdminPipelineStage(row),
      status: leadStatus(row),
      reopen_count: Number(row.reopen_count || 0),
      reopened_at: row.reopened_at || null,
      voice_outcome: row.voice_outcome || '',
      voice_outcome_plan: row.voice_outcome_plan || '',
      user_id: user?._id ? String(user._id) : '',
      close_outcome: row.close_outcome || '',
      campaign: row.campaign_id ? {
        key: row.campaign_id,
        step: row.campaign_step || '',
        variant: row.campaign_variant || '',
        status: row.campaign_status || '',
        sales_ready: Boolean(row.campaign_sales_ready),
      } : null,
      close_note: text(row.close_note),
      closed_at: row.closed_at || null,
      insights: {
        summary: text(row.insights?.summary),
        services: Array.isArray(row.insights?.services) ? row.insights.services.map((item) => text(item)).filter(Boolean) : [],
        plan_fit: text(row.insights?.plan_fit) === '[object Object]' ? '' : text(row.insights?.plan_fit),
        next_step: text(row.insights?.next_step) === '[object Object]' ? '' : text(row.insights?.next_step),
        generated_at: row.insights?.generated_at || null,
      },
      next_action: recommendedAdminLeadAction({ ...row, on_plan: Boolean(user && subscribed.has(String(user._id))) }),
      email_draft: presentEmailDraft(row.email_draft),
      cta_label: salesTemplateFor(row.interest_role).cta,
      plan_cards: salesPlanCards(row.interest_role),
      guide_emails: Array.isArray(row.guide_emails)
        ? row.guide_emails.map((item) => ({
          to_email: text(item.to_email),
          subject: text(item.subject),
          body: text(item.body),
          ...(Array.isArray(item.plan_cards) ? {
            plan_cards: item.plan_cards.map((plan) => ({
              name: text(plan.name),
              price: text(plan.price),
              description: text(plan.description),
              features: Array.isArray(plan.features) ? plan.features.map((feature) => text(feature)).filter(Boolean) : [],
              popular: Boolean(plan.popular),
            })),
          } : {}),
          type: item.type || 'manual',
          status: item.status || 'sent',
          failure_reason: text(item.failure_reason),
          idempotency_key: text(item.idempotency_key),
          sent_at: item.sent_at || null,
          queued_at: item.queued_at || null,
        }))
        : [],
    };
  });
}

async function transcriptFromHomepageChat(row) {
  const email = text(row.email).toLowerCase();
  const sessionId = text(row.session_id);
  let convo = null;
  if (sessionId) {
    convo = await ChatConversation.findOne({ channel: 'landing', session_id: sessionId }).sort({ createdAt: -1 }).select('_id').lean();
  }
  if (!convo?._id && email) {
    convo = await ChatConversation.findOne({ channel: 'landing', 'form_data.email': email }).sort({ createdAt: -1 }).select('_id').lean();
  }
  if (!convo?._id) return [];
  const messages = await ChatMessage.find({ conversation_id: convo._id })
    .sort({ createdAt: 1 })
    .limit(100)
    .select('role content')
    .lean();
  return messages
    .map((item) => ({ role: item.role === 'assistant' ? 'assistant' : 'user', text: text(item.content) }))
    .filter((item) => item.text);
}

async function settleSentGuideEmails(row) {
  const changes = await reconcileGuideEmails(row);
  (row.guide_emails || []).forEach((item) => {
    const change = changes[item.idempotency_key];
    if (!change) return;
    item.status = change.status;
    item.failure_reason = change.reason;
  });
}

function presentEmailDraft(draft) {
  const stale = Boolean(draft?.pending) && !emailDraftIsPending(draft);
  return {
    subject: text(draft?.subject),
    body: text(draft?.body),
    origin: draft?.origin || '',
    source: draft?.source || '',
    pending: emailDraftIsPending(draft),
    pending_at: draft?.pending_at || null,
    used_template: Boolean(draft?.used_template),
    error: stale ? DRAFT_NOT_WRITTEN : text(draft?.error),
    updated_at: draft?.updated_at || null,
    epoch: Number(draft?.epoch || 0),
  };
}

function presentGuideEmailStatus(items) {
  return (items || []).map((item) => ({
    idempotency_key: text(item.idempotency_key),
    status: item.status || 'sent',
    failure_reason: text(item.failure_reason),
    sent_at: item.sent_at || null,
    queued_at: item.queued_at || null,
  }));
}

export async function getAdminSalesLeadService(id, query = {}) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  if (text(query.view) === 'draft') {
    const row = await EnterpriseInquiry.findById(id).select('source email_draft').lean();
    if (!row || !DESK_SOURCES.includes(row.source || '')) return fail(404, 'Admin lead not found.');
    abandonStaleEmailDraft(row);
    return ok({ item: { id: String(row._id), email_draft: presentEmailDraft(row.email_draft) } });
  }
  if (text(query.view) === 'status') {
    const row = await EnterpriseInquiry.findById(id).select('source follow_up_pending guide_emails').lean();
    if (!row || !DESK_SOURCES.includes(row.source || '')) return fail(404, 'Admin lead not found.');
    try {
      await settleSentGuideEmails(row);
    } catch (error) {
      logger.warn('Could not settle sent nurture emails', { inquiry_id: String(row._id), error: error?.message });
    }
    return ok({
      item: {
        id: String(row._id),
        follow_up_pending: Boolean(row.follow_up_pending),
        guide_emails: presentGuideEmailStatus(row.guide_emails),
      },
    });
  }
  const row = await EnterpriseInquiry.findById(id).lean();
  if (!row || !DESK_SOURCES.includes(row.source || '')) {
    return fail(404, 'Admin lead not found.');
  }
  try {
    await settleSentGuideEmails(row);
  } catch (error) {
    logger.warn('Could not settle sent nurture emails', { inquiry_id: String(row._id), error: error?.message });
  }
  const [item] = await presentInquiries([row], { fullTranscript: true });
  const rowHasTranscript = item.transcript.length > 0;
  const [fallbackTranscript, sources] = await Promise.all([
    rowHasTranscript ? [] : transcriptFromHomepageChat(row).catch((error) => {
      logger.warn('Could not load the linked homepage chat transcript', {
        inquiry_id: String(row._id),
        error: error?.message,
      });
      return [];
    }),
    leadNurtureSources(row, rowHasTranscript, { chatChecked: true }).catch((error) => {
      logger.warn('Could not check nurture sources for this lead', {
        inquiry_id: String(row._id),
        error: error?.message,
      });
      return null;
    }),
  ]);
  if (fallbackTranscript.length) item.transcript = fallbackTranscript;
  item.nurture_sources = sources
    ? { ...sources, conversation: sources.conversation || item.transcript.length > 0 }
    : { conversation: item.transcript.length > 0, minutes: false };
  item.follow_up_pending = Boolean(row.follow_up_pending);
  return ok({ item });
}

function wantsActiveBoard(query) {
  return query?.active === '1' || query?.active === 'true' || query?.active === true;
}

const STATUS_FILTERS = ['open', 'joined', 'nurture'];

export function deskRoleKey(value) {
  const role = text(value).toLowerCase();
  if (role.includes('investor')) return 'investor';
  if (role.includes('lawyer')) return 'lawyer';
  if (role.includes('broker') || role.includes('mortgage')) return 'broker';
  if (role.includes('agent') || role.includes('realtor')) return 'agent';
  if (role.includes('client') || role.includes('buyer') || role.includes('seller')) return 'client';
  return 'visitor';
}

function pipelineRoleExpression() {
  const role = { $toLower: { $ifNull: ['$interest_role', ''] } };
  return {
    $switch: {
      branches: [
        { case: { $regexMatch: { input: role, regex: 'investor' } }, then: 'investor' },
        { case: { $regexMatch: { input: role, regex: 'lawyer' } }, then: 'lawyer' },
        { case: { $regexMatch: { input: role, regex: 'broker|mortgage' } }, then: 'broker' },
        { case: { $regexMatch: { input: role, regex: 'agent|realtor' } }, then: 'agent' },
        { case: { $regexMatch: { input: role, regex: 'client|buyer|seller' } }, then: 'client' },
      ],
      default: 'visitor',
    },
  };
}

function pipelineStageExpression() {
  return {
    $switch: {
      branches: [
        { case: { $eq: ['$close_outcome', 'lost'] }, then: 'closed' },
        { case: { $eq: ['$close_outcome', 'won'] }, then: 'ready' },
        { case: { $in: ['$pipeline_stage', ['new', 'calling', 'ready']] }, then: '$pipeline_stage' },
        { case: { $in: ['$voice_outcome', ['interested', 'plan_recommended']] }, then: 'ready' },
        {
          case: {
            $or: [
              { $eq: ['$status', 'contacted'] },
              { $eq: ['$voice_outcome', 'callback'] },
              {
                $and: [
                  { $eq: ['$source', 'landing_chat'] },
                  {
                    $or: [
                      { $eq: ['$has_user_turn', true] },
                      { $gt: [{ $ifNull: ['$chat_state.turns', 0] }, 1] },
                    ],
                  },
                ],
              },
            ],
          },
          then: 'calling',
        },
      ],
      default: 'new',
    },
  };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const RECENT_SALES_EMAIL_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_EMAIL_STATUSES = ['sent', 'queued', 'sending'];

export function recentSalesEmailSince(now = new Date()) {
  return new Date(now.getTime() - RECENT_SALES_EMAIL_MS);
}

export function guideEmailIsRecent(item, since) {
  const status = item?.status || 'sent';
  if (!LIVE_EMAIL_STATUSES.includes(status)) return false;
  const when = item.sent_at || item.queued_at;
  if (!when) return true;
  const time = new Date(when).getTime();
  return Number.isFinite(time) && time >= since.getTime();
}

function recentGuideEmailMatch(since) {
  return {
    $or: [
      { status: { $in: [...LIVE_EMAIL_STATUSES, ''] }, sent_at: { $gte: since } },
      { status: { $in: [...LIVE_EMAIL_STATUSES, ''] }, queued_at: { $gte: since } },
      { status: { $in: LIVE_EMAIL_STATUSES }, sent_at: null, queued_at: null },
    ],
  };
}

async function loadRecentSalesEmails(since) {
  const empty = { ids: [], emails: [] };
  if (mongoose.connection.readyState !== 1) return empty;
  const rows = await EmailDelivery.find({
    status: { $in: LIVE_EMAIL_STATUSES },
    $or: [{ createdAt: { $gte: since } }, { settled_at: { $gte: since } }],
  }).select('inquiry_id recipient').limit(5000).lean();
  const ids = [];
  const emails = [];
  for (const row of rows || []) {
    const inquiryId = String(row.inquiry_id || '').trim();
    if (mongoose.isValidObjectId(inquiryId)) ids.push(inquiryId);
    const recipient = String(row.recipient || '').trim().toLowerCase();
    if (recipient) emails.push(recipient);
  }
  return {
    ids: [...new Set(ids)].map((id) => new mongoose.Types.ObjectId(id)),
    emails: [...new Set(emails)],
  };
}

function emailedRecently(item, recent, since) {
  if ((recent?.ids || []).some((id) => String(id) === String(item.id))) return true;
  const addresses = [item.email, ...(item.guide_emails || []).map((email) => email.to_email)]
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean);
  if (addresses.some((address) => (recent?.emails || []).includes(address))) return true;
  return (item.guide_emails || []).some((email) => guideEmailIsRecent(email, since));
}

function pipelineFilter(query = {}, recent = null, since = recentSalesEmailSince()) {
  const clauses = [];
  const status = text(query.status).toLowerCase();
  if (STATUS_FILTERS.includes(status)) {
    clauses.push(status === 'open'
      ? { close_outcome: { $nin: ['won', 'lost'] } }
      : { close_outcome: status === 'joined' ? 'won' : 'lost' });
  }
  const role = text(query.role).toLowerCase();
  if (role && role !== 'all') clauses.push({ $expr: { $eq: [pipelineRoleExpression(), role] } });
  const source = text(query.source).toLowerCase();
  if (source === 'chatbot') clauses.push({ source: 'landing_chat' });
  if (source === 'direct-query') clauses.push({ source: 'direct_inquiry' });
  const stage = text(query.stage).toLowerCase();
  if (stage === 'ready') {
    clauses.push({ resolved_pipeline_stage: 'ready', close_outcome: { $ne: 'won' } });
  } else if (['new', 'calling', 'closed'].includes(stage)) {
    clauses.push({ resolved_pipeline_stage: stage });
  }
  if (['1', 'true'].includes(text(query.needs_email).toLowerCase())) {
    clauses.push({ close_outcome: { $ne: 'won' } });
    clauses.push({ guide_emails: { $not: { $elemMatch: recentGuideEmailMatch(since) } } });
    if (recent?.ids?.length) clauses.push({ _id: { $nin: recent.ids } });
    if (recent?.emails?.length) {
      clauses.push({
        $expr: { $not: { $in: [{ $toLower: { $ifNull: ['$email', ''] } }, recent.emails] } },
      });
    }
  }
  const needle = text(query.q);
  if (needle) {
    const regex = new RegExp(escapeRegex(needle), 'i');
    clauses.push({
      $or: ['full_name', 'email', 'phone', 'company_name', 'message', 'city', 'country']
        .map((field) => ({ [field]: regex })),
    });
  }
  return clauses.length ? { $and: clauses } : {};
}

export function buildAdminSalesPipelineAggregation(query, { skip, limit, activeOnly, recent = null, since = recentSalesEmailSince() } = {}) {
  const selected = [{ $match: pipelineFilter(query, recent, since) }, { $sort: { createdAt: -1, _id: -1 } }];
  if (!activeOnly) selected.push({ $skip: skip });
  selected.push(
    { $limit: limit },
    {
      $lookup: {
        from: EnterpriseInquiry.collection.name,
        localField: '_id',
        foreignField: '_id',
        as: 'list_doc',
      },
    },
    { $set: { list_doc: { $arrayElemAt: ['$list_doc', 0] } } },
    {
      $set: {
        transcript: { $slice: [{ $ifNull: ['$list_doc.transcript', []] }, -12] },
        chat_events: { $ifNull: ['$list_doc.chat_events', []] },
        insights: '$list_doc.insights',
        session_id: '$list_doc.session_id',
        email_draft: {
          subject: '$list_doc.email_draft.subject',
          origin: '$list_doc.email_draft.origin',
          source: '$list_doc.email_draft.source',
          pending: '$list_doc.email_draft.pending',
          pending_at: '$list_doc.email_draft.pending_at',
          used_template: '$list_doc.email_draft.used_template',
          error: '$list_doc.email_draft.error',
          updated_at: '$list_doc.email_draft.updated_at',
          epoch: '$list_doc.email_draft.epoch',
        },
        guide_emails: {
          $map: {
            input: { $ifNull: ['$list_doc.guide_emails', []] },
            as: 'email',
            in: {
              to_email: '$$email.to_email',
              subject: '$$email.subject',
              plan_cards: '$$email.plan_cards',
              type: '$$email.type',
              status: '$$email.status',
              failure_reason: '$$email.failure_reason',
              idempotency_key: '$$email.idempotency_key',
              sent_at: '$$email.sent_at',
              queued_at: '$$email.queued_at',
            },
          },
        },
      },
    },
    { $unset: ['list_doc', 'guide_emails.body', 'email_draft.body'] },
  );
  return [
    { $match: { source: { $in: DESK_SOURCES } } },
    {
      $project: {
        full_name: 1, email: 1, phone: 1, company_name: 1, message: 1, city: 1, country: 1,
        interest_role: 1, inquiry_topic: 1, source: 1, status: 1, pipeline_stage: 1,
        close_outcome: 1, voice_outcome: 1, voice_outcome_plan: 1, chat_state: 1,
        lead_score: 1, lead_grade: 1, user_id: 1, createdAt: 1, reopen_count: 1,
        reopened_at: 1, campaign_id: 1, campaign_step: 1, campaign_variant: 1, campaign_status: 1,
        campaign_sales_ready: 1, close_note: 1, closed_at: 1,
        has_user_turn: { $in: ['user', { $ifNull: ['$transcript.role', []] }] },
        guide_emails: {
          $map: {
            input: { $ifNull: ['$guide_emails', []] },
            as: 'email',
            in: {
              status: '$$email.status',
              sent_at: '$$email.sent_at',
              queued_at: '$$email.queued_at',
            },
          },
        },
      },
    },
    { $set: { resolved_pipeline_stage: pipelineStageExpression() } },
    {
      $facet: {
        items: selected,
        filtered: [{ $match: pipelineFilter(query, recent, since) }, { $count: 'total' }],
        counts: [{
          $group: {
            _id: null,
            total: { $sum: 1 },
            new: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'new'] }, 1, 0] } },
            calling: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'calling'] }, 1, 0] } },
            ready: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'ready'] }, 1, 0] } },
            closed: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'closed'] }, 1, 0] } },
            open: {
              $sum: {
                $cond: [
                  { $not: [{ $in: ['$close_outcome', ['won', 'lost']] }] },
                  1,
                  0,
                ],
              },
            },
            joined: { $sum: { $cond: [{ $eq: ['$close_outcome', 'won'] }, 1, 0] } },
            nurture: { $sum: { $cond: [{ $eq: ['$close_outcome', 'lost'] }, 1, 0] } },
            chatbot: { $sum: { $cond: [{ $eq: ['$source', 'landing_chat'] }, 1, 0] } },
            direct: { $sum: { $cond: [{ $eq: ['$source', 'direct_inquiry'] }, 1, 0] } },
            ready_open: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$resolved_pipeline_stage', 'ready'] },
                      { $not: [{ $in: ['$close_outcome', ['won', 'lost']] }] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            needs_email: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ['$close_outcome', 'won'] },
                      {
                        $eq: [
                          {
                            $size: {
                              $filter: {
                                input: { $ifNull: ['$guide_emails', []] },
                                as: 'email',
                                cond: {
                                  $and: [
                                    { $in: [{ $ifNull: ['$$email.status', 'sent'] }, ['sent', 'queued', 'sending', '']] },
                                    {
                                      $or: [
                                        { $gte: ['$$email.sent_at', { $subtract: ['$$NOW', 7 * 24 * 60 * 60 * 1000] }] },
                                        { $gte: ['$$email.queued_at', { $subtract: ['$$NOW', 7 * 24 * 60 * 60 * 1000] }] },
                                        {
                                          $and: [
                                            { $in: [{ $ifNull: ['$$email.sent_at', null] }, [null]] },
                                            { $in: [{ $ifNull: ['$$email.queued_at', null] }, [null]] },
                                            { $in: [{ $ifNull: ['$$email.status', 'sent'] }, ['sent', 'queued', 'sending']] },
                                          ],
                                        },
                                      ],
                                    },
                                  ],
                                },
                              },
                            },
                          },
                          0,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        }],
      },
    },
  ];
}

const PIPELINE_LIST_CACHE_MS = 60 * 1000;
const pipelineListCache = new Map();
const pipelineListInflight = new Map();
let pipelineListVersion = 0;

export function clearSalesPipelineCache() {
  pipelineListVersion += 1;
  pipelineListCache.clear();
  pipelineListInflight.clear();
}

function pipelineListCacheKey(query, page, limit, activeOnly) {
  return JSON.stringify({
    page,
    limit,
    activeOnly,
    status: query.status || '',
    role: query.role || '',
    source: query.source || '',
    q: query.q || '',
    stage: query.stage || '',
    needs_email: query.needs_email || '',
    active: query.active ?? '',
  });
}

export async function listAdminSalesPipelineService(query = {}) {
  const { page, limit, skip } = parsePageLimitPagination(query, { defaultLimit: 10, maxLimit: 1000 });
  const activeOnly = wantsActiveBoard(query);
  const cacheable = !process.env.NODE_TEST_CONTEXT;
  const cacheKey = pipelineListCacheKey(query, page, limit, activeOnly);
  if (cacheable) {
    const held = pipelineListCache.get(cacheKey);
    if (held && Date.now() - held.at < PIPELINE_LIST_CACHE_MS) return held.value;
    const pending = pipelineListInflight.get(cacheKey);
    if (pending) return pending;
  }
  const load = loadAdminSalesPipelineList(query, { page, limit, skip, activeOnly, cacheable, cacheKey });
  if (!cacheable) return load;
  pipelineListInflight.set(cacheKey, load);
  try {
    return await load;
  } finally {
    if (pipelineListInflight.get(cacheKey) === load) pipelineListInflight.delete(cacheKey);
  }
}

async function loadAdminSalesPipelineList(query, { page, limit, skip, activeOnly, cacheable, cacheKey }) {
  const version = pipelineListVersion;
  try {
    await syncLandingChatsOntoDesk();
  } catch (error) {
    logger.warn('Could not sync landing chat leads onto the admin pipeline', {
      error: error?.message,
    });
  }
  const since = recentSalesEmailSince();
  let recent = { ids: [], emails: [] };
  try {
    recent = await loadRecentSalesEmails(since);
  } catch (error) {
    logger.warn('Could not load recent sales emails', { error: error?.message });
  }
  const needsEmailCount = mongoose.connection.readyState === 1
    ? EnterpriseInquiry.countDocuments({
      source: { $in: DESK_SOURCES },
      ...pipelineFilter({ needs_email: '1' }, recent, since),
    }).catch((error) => {
      logger.warn('Could not count leads that need an email', { error: error?.message });
      return null;
    })
    : Promise.resolve(null);
  const [[aggregate = {}], needsEmail] = await Promise.all([
    EnterpriseInquiry.aggregate(
      buildAdminSalesPipelineAggregation(query, { skip, limit, activeOnly, recent, since }),
    ),
    needsEmailCount,
  ]);
  const items = await presentInquiries(aggregate.items || []);
  for (const item of items) item.emailed_recently = emailedRecently(item, recent, since);
  const counts = {
    new: 0, calling: 0, ready: 0, closed: 0, open: 0, joined: 0,
    nurture: 0, chatbot: 0, direct: 0, ready_open: 0, needs_email: 0, total: 0,
    ...(aggregate.counts?.[0] || {}),
  };
  delete counts._id;
  if (needsEmail != null) counts.needs_email = needsEmail;
  const total = aggregate.filtered?.[0]?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const payload = ok({
    items,
    counts,
    pagination: {
      page: activeOnly ? 1 : page,
      limit,
      total,
      pages: totalPages,
      total_pages: totalPages,
      has_prev_page: !activeOnly && page > 1,
      has_next_page: activeOnly ? total > limit : page < totalPages,
    },
  });
  if (cacheable && version === pipelineListVersion) pipelineListCache.set(cacheKey, { at: Date.now(), value: payload });
  return payload;
}

export async function moveAdminLeadStageService(id, body = {}) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const stage = text(body.stage);
  if (!['new', 'calling', 'ready', 'closed'].includes(stage)) return fail(400, 'Choose a pipeline stage.');
  const row = await EnterpriseInquiry.findById(id);
  if (!row || !DESK_SOURCES.includes(row.source || '')) return fail(404, 'Admin lead not found.');
  if (stage === 'closed') {
    if (row.close_outcome === 'won') row.close_note = '';
    row.close_outcome = 'lost';
    row.closed_at = new Date();
    row.status = 'resolved';
  } else {
    row.pipeline_stage = stage;
    row.close_outcome = '';
    row.close_note = '';
    row.closed_at = null;
    if (stage === 'calling' && row.status === 'pending') row.status = 'contacted';
    if (stage === 'ready' && row.status !== 'resolved') row.status = 'contacted';
    if (row.status === 'resolved') row.status = stage === 'new' ? 'pending' : 'contacted';
  }
  await row.save();
  clearSalesPipelineCache();
  emitAdminPlatformLead({
    schema: 1,
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    stage,
  });
  const [item] = await presentInquiries([row.toObject()]);
  return ok({ item });
}

export async function updateAdminSalesLeadRoleService(id, body = {}) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const role = text(body.role);
  const VALID_ROLES = ['client', 'investor', 'agent', 'broker', 'mortgage_broker', 'lawyer', 'visitor'];
  if (!VALID_ROLES.includes(role)) return fail(400, 'Choose a valid role.');
  const row = await EnterpriseInquiry.findById(id);
  if (!row || !DESK_SOURCES.includes(row.source || '')) return fail(404, 'Admin lead not found.');
  row.interest_role = role;
  await row.save();
  queueAdminLeadFollowUp(row._id);
  emitAdminPlatformLead({
    schema: 1,
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    role,
  });
  const [item] = await presentInquiries([row.toObject()], { fullTranscript: true });
  return ok({ item });
}

export async function deleteAdminSalesLeadService(id) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const row = await EnterpriseInquiry.findById(id).select('_id source').lean();
  if (!row || !DESK_SOURCES.includes(row.source || '')) return fail(404, 'Admin lead not found.');
  await EnterpriseInquiry.findByIdAndDelete(id);
  clearSalesPipelineCache();
  emitAdminPlatformLead({
    schema: 1,
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    deleted: true,
  });
  return ok({ deleted: true, id: String(row._id) });
}
