import mongoose from 'mongoose';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import User from '../../models/User.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import { fail, ok } from './adminCommon.js';
import { pickSalesPhone } from '../proChat/voicePhone.js';
import { zoneForRegionKnown, zoneForPhone } from '../campaign/campaignSchedule.js';
import { syncLandingChatsOntoDesk } from '../chat/nestiLanding/notifyAdminsOfLandingLead.js';
import ChatConversation from '../../models/ChatConversation.js';
import ChatMessage from '../../models/ChatMessage.js';
import { parsePageLimitPagination } from '../../utils/pagination.js';
import { emitAdminPlatformLead } from '../realtime/workspaceSocket.js';
import { loadLeadSubscription } from './leadSubscriptionDetail.js';
import { leadAccountFacts, loadLeadCampaignMemberships, deriveLeadStageLabel } from './leadCampaignMembership.js';
import logger from '../../utils/logger.js';
import {
  cleanDisplayText,
  lastVisibleMessage,
  leadStatus,
  recommendedAdminLeadAction,
  resolveAdminPipelineStage,
  userChatTurns,
} from './adminPipelineStage.js';

const SUBSCRIBED = ['trialing', 'active', 'past_due'];
// Admin lead pipeline should only include homepage chatbot and direct inquiry records.
// Property-match records are a separate lead detail surface and should not be counted here.
const DESK_SOURCES = ['landing_chat', 'direct_inquiry', 'campaign'];
const DESK_MATCH = {
  $or: [
    { source: { $in: DESK_SOURCES } },
    { source: 'contact', campaign_id: { $nin: ['', null] } },
  ],
};

function isDeskLead(row) {
  if (!row) return false;
  if (DESK_SOURCES.includes(row.source || '')) return true;
  return row.source === 'contact' && Boolean(text(row.campaign_id));
}

function text(value) {
  return String(value || '').trim();
}

function displayCompany(value) {
  const company = text(value);
  if (!company || /^homepage chat$/i.test(company)) return '';
  return company;
}

function deskSource(source, campaignId = '') {
  if (source === 'campaign') return 'Campaign';
  if (source === 'contact') return text(campaignId) ? 'Campaign' : 'Contact form';
  if (source === 'direct_inquiry') return 'Direct query';
  if (source === 'landing_chat') return 'Chatbot';
  if (source === 'demo') return 'Demo';
  return source || 'Lead';
}

function deskTopic(row) {
  const topic = text(row.inquiry_topic);
  // The homepage chat form defaults to "inquiry". That is not a direct quick inquiry.
  if (text(row.source) === 'landing_chat' && (!topic || topic === 'inquiry')) return '';
  return topic;
}

export async function presentInquiries(inquiries, { fullTranscript = false } = {}) {
  const emails = [...new Set(inquiries.map((row) => text(row.email).toLowerCase()).filter(Boolean))];
  const emailUsers = emails.length
    ? await User.find({ email: { $in: emails } }).collation({ locale: 'en', strength: 2 }).select('_id email first_name last_name phone role createdAt acquisition.campaign_id profile_image').lean()
    : [];
  const userIds = [
    ...new Set([
      ...inquiries.map((row) => (row.user_id ? String(row.user_id) : '')).filter(Boolean),
      ...inquiries.map((row) => (row.call_queue?.approved_by ? String(row.call_queue.approved_by) : '')).filter(Boolean),
      ...emailUsers.map((user) => String(user._id)),
    ]),
  ];
  const suppressedRows = emails.length && EmailSuppression.db?.readyState === 1
    ? await EmailSuppression.find({ email: { $in: emails } }).select('email reason').lean()
    : [];
  const suppressedSet = new Set(suppressedRows.map((r) => text(r.email).toLowerCase()));
  const suppressionReason = new Map(suppressedRows.map((r) => [text(r.email).toLowerCase(), text(r.reason) || 'blocked']));
  const EmailCampaignEnrollment = (await import('../../models/EmailCampaignEnrollment.js')).default;
  const enrollments = emails.length && EmailCampaignEnrollment.db?.readyState === 1
    ? await EmailCampaignEnrollment.find({ email: { $in: emails } }).select('email campaign_key step_index status variant').lean()
    : [];
  const enrollmentByEmail = new Map();
  for (const row of enrollments) {
    const key = text(row.email).toLowerCase();
    if (!enrollmentByEmail.has(key)) enrollmentByEmail.set(key, row);
  }
  const [users, profiles, proSubs, clientSubs] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select('first_name last_name email phone role createdAt acquisition.campaign_id profile_image').lean() : [],
    userIds.length ? ProfessionalProfile.find({ user_id: { $in: userIds } }).select('user_id phone').lean() : [],
    userIds.length
      ? Subscription.find({ user_id: { $in: userIds }, status: { $in: SUBSCRIBED } }).select('user_id plan_key').lean()
      : [],
    userIds.length
      ? ClientSubscription.find({ user_id: { $in: userIds }, status: { $in: ['trialing', 'active', 'past_due'] } }).select('user_id tier').lean()
      : [],
  ]);
  const subscribed = new Set([
    ...proSubs.map((row) => String(row.user_id)),
    ...clientSubs.map((row) => String(row.user_id)),
  ]);
  const planByUser = new Map([
    ...proSubs.map((row) => [String(row.user_id), row.plan_key || '']),
    ...clientSubs.map((row) => [String(row.user_id), row.tier || '']),
  ]);
  const SubscriptionPayment = (await import('../../models/SubscriptionPayment.js')).default;
  const revenueRows = subscribed.size && SubscriptionPayment.db?.readyState === 1
    ? await SubscriptionPayment.aggregate([
      { $match: { user_id: { $in: [...subscribed].map((id) => new mongoose.Types.ObjectId(id)) }, amount_cents: { $gt: 0 }, purchase_type: { $ne: 'storefront_template' } } },
      { $group: { _id: '$user_id', paid: { $sum: '$amount_cents' }, refunded: { $sum: { $add: [{ $ifNull: ['$refunded_cents', 0] }, { $ifNull: ['$disputed_cents', 0] }] } } } },
    ])
    : [];
  const revenueByUser = new Map(revenueRows.map((row) => [String(row._id), Math.max(0, Number(row.paid || 0) - Number(row.refunded || 0))]));
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const profilePhoneByUser = new Map(profiles.map((profile) => [String(profile.user_id), profile.phone]));
  const usersByEmail = new Map(emailUsers.map((user) => [text(user.email).toLowerCase(), user]));

  const siblingRows = emails.length && EnterpriseInquiry.db?.readyState === 1
    ? await EnterpriseInquiry.find({ email: { $in: emails }, ...DESK_MATCH }).select('_id email').lean()
    : [];
  const siblingsByEmail = new Map();
  for (const sibling of siblingRows) {
    const key = text(sibling.email).toLowerCase();
    if (!siblingsByEmail.has(key)) siblingsByEmail.set(key, []);
    siblingsByEmail.get(key).push(String(sibling._id));
  }

  return inquiries.map((row) => {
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
      source: row.primary_source === 'chatbot' ? 'Chatbot' : row.primary_source === 'direct' ? 'Direct query' : row.primary_source === 'campaign' ? 'Campaign' : deskSource(row.source, row.campaign_id),
      source_key: (row.source === 'campaign' || text(row.campaign_id)) ? 'campaign' : (row.source === 'contact' ? 'contact-form' : (row.source === 'direct_inquiry' ? 'desk' : text(row.source))),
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
      signed_up_at: user?.createdAt || null,
      profile_image: text(user?.profile_image) || null,
      plan: user && subscribed.has(String(user._id)) ? (planByUser.get(String(user._id)) || '') : '',
      revenue_cents: user ? (revenueByUser.get(String(user._id)) || 0) : 0,
      signup_campaign: user?.acquisition?.campaign_id || '',
      created_at: row.createdAt || null,
      transcript: Array.isArray(row.transcript)
        ? (fullTranscript ? row.transcript : row.transcript.slice(-12)).map((item) => ({
          role: item.role,
          text: cleanDisplayText(item.text),
        }))
        : [],
      stage: row.resolved_pipeline_stage || resolveAdminPipelineStage(row),
      status: row.close_outcome !== 'lost' && (row.close_outcome === 'won' || Boolean(user && subscribed.has(String(user._id))))
        ? 'joined'
        : (leadStatus(row) === 'nurture' || row.email_opted_out || (suppressedSet.has(text(row.email).toLowerCase()) && suppressionReason.get(text(row.email).toLowerCase()) !== 'bounce') ? 'nurture' : leadStatus(row)),
      reopen_count: Number(row.reopen_count || 0),
      reopened_at: row.reopened_at || null,
      voice_outcome: row.voice_outcome || '',
      voice_outcome_plan: row.voice_outcome_plan || '',
      email_opted_out: Boolean(row.email_opted_out),
      email_blocked: suppressedSet.has(text(row.email).toLowerCase()),
      email_block_reason: suppressionReason.get(text(row.email).toLowerCase()) || '',
      follow_up_consent: Boolean(row.follow_up_consent || row.voice_pipeline?.follow_up_consent),
      call_permission: row.call_permission ? {
        allowed: Boolean(row.call_permission.allowed),
        phone: text(row.call_permission.phone),
        source: text(row.call_permission.source),
        at: row.call_permission.at || null,
      } : null,
      hot: Boolean(row.campaign_sales_ready) && (!row.campaign_sales_ready_at || Date.now() - new Date(row.campaign_sales_ready_at).getTime() <= 14 * 24 * 60 * 60 * 1000),
      duplicate_ids: (siblingsByEmail.get(text(row.email).toLowerCase()) || []).filter((id) => id !== String(row._id)),
      call_queue: row.call_queue ? {
        status: text(row.call_queue.status),
        trigger: text(row.call_queue.trigger),
        route: text(row.call_queue.route),
        hold_reason: text(row.call_queue.hold_reason),
        approved_by: row.call_queue.approved_by ? String(row.call_queue.approved_by) : '',
        approved_by_name: row.call_queue.approved_by ? (() => { const a = usersById.get(String(row.call_queue.approved_by)); return a ? [a.first_name, a.last_name].filter(Boolean).join(' ') || a.email : ''; })() : '',
        approved_at: row.call_queue.approved_at || null,
        scheduled_at: row.call_queue.scheduled_at || null,
        snooze_until: row.call_queue.snooze_until || null,
        skip_reason: text(row.call_queue.skip_reason),
        call_attempts: Number(row.call_queue.call_attempts || 0),
        last_called_at: row.call_queue.last_called_at || null,
        timezone: text(row.call_queue.timezone) || zoneForRegionKnown(row.city || row.country) || zoneForPhone(pickSalesPhone({ inquiryPhone: row.phone, profilePhone: user?._id ? profilePhoneByUser.get(String(user._id)) : '', userPhone: user?.phone }) || row.call_permission?.phone),
      } : null,
      user_id: user?._id ? String(user._id) : '',
      close_outcome: row.close_outcome || '',
      campaign: (() => {
        const live = enrollmentByEmail.get(text(row.email).toLowerCase());
        const key = live?.campaign_key || row.campaign_id;
        if (!key) return null;
        return {
          key,
          step: live ? String((Number(live.step_index) || 0) + 1) : (row.campaign_step || ''),
          variant: live?.variant || row.campaign_variant || '',
          status: live?.status || row.campaign_status || '',
          sales_ready: Boolean(row.campaign_sales_ready),
        };
      })(),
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
      past_emails: fullTranscript && Array.isArray(row.guide_emails)
        ? row.guide_emails.map((item) => ({
          to_email: text(item.to_email),
          subject: text(item.subject),
          status: item.status || 'sent',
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

const CAMPAIGN_DISPLAY_NAMES = {
  realtors: 'Agents campaign',
  mortgage_brokers: 'Brokers campaign',
  lawyers: 'Lawyers campaign',
  clients: 'Clients campaign',
  subscription_renewal: 'Subscription renewal',
  trial_sequence: 'Free trial conversion',
  free_profile: 'Free profile conversion',
  weekly_marketing: 'Weekly & founder emails',
  weekly_monday: 'Weekly & founder emails',
  behavioral_automation: 'Behavioral automation',
  behavioral: 'Behavioral automation',
  inactive: 'Re-engagement',
  admin_lead: 'Email from admin',
  landing_welcome: 'Homepage welcome',
};

function displayCampaignName(key) {
  const raw = text(key);
  if (!raw) return 'Campaign';
  if (CAMPAIGN_DISPLAY_NAMES[raw]) return CAMPAIGN_DISPLAY_NAMES[raw];
  return raw.replaceAll('_', ' ');
}

function campaignKeyFromDelivery(delivery) {
  const key = text(delivery?.idempotency_key);
  if (key.startsWith('campaign:')) return key.split(':')[1] || '';
  if (key.startsWith('click-followup:')) return key.split(':')[1] || '';
  if (key.startsWith('renewal:')) return 'subscription_renewal';
  if (text(delivery?.source) === 'admin_lead') return 'admin_lead';
  if (text(delivery?.source) === 'landing_welcome') return 'landing_welcome';
  if (key.startsWith('weekly')) return 'weekly_marketing';
  if (key.startsWith('trial')) return 'trial_sequence';
  if (key.startsWith('free_profile')) return 'free_profile';
  if (key.startsWith('inactive')) return 'inactive';
  return text(delivery?.source).replaceAll('_', ' ');
}

function stepIdFromDelivery(delivery) {
  const key = text(delivery?.idempotency_key);
  if (key.startsWith('campaign:')) return key.split(':')[2] || '';
  if (key.startsWith('click-followup:')) return key.split(':')[2] || '';
  if (key.startsWith('renewal:')) return key.split(':')[1] || '';
  return '';
}

async function loadLeadCampaignHistory(email) {
  const address = text(email).toLowerCase();
  if (!address || EnterpriseInquiry.db?.readyState !== 1) {
    return { campaign_enrollments: [], campaign_emails: [] };
  }
  const rx = new RegExp('^\\s*' + address.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
  const [EmailCampaignEnrollment, EmailDelivery, CampaignEvent] = await Promise.all([
    import('../../models/EmailCampaignEnrollment.js').then((m) => m.default),
    import('../../models/EmailDelivery.js').then((m) => m.default),
    import('../../models/CampaignEvent.js').then((m) => m.default),
  ]);
  const [enrollments, deliveries, events] = await Promise.all([
    EmailCampaignEnrollment.find({ email: rx }).select('campaign_key role status step_index variant held stop_reason next_send_at createdAt updatedAt').sort({ createdAt: -1 }).lean(),
    EmailDelivery.find({ recipient: rx, source: { $in: ['campaign', 'campaign_journey', 'trial_ending', 'trial_ended', 'admin_lead', 'landing_welcome'] } }).select('idempotency_key source subject status provider_message_id sent_at createdAt error').sort({ createdAt: -1 }).limit(100).lean(),
    CampaignEvent.find({ email: rx, kind: { $in: ['sent', 'delivered', 'opened', 'clicked', 'bounced', 'complained', 'unsubscribed'] } }).select('campaign_id step_id variant kind message_id occurred_at createdAt detail link').sort({ createdAt: -1 }).limit(200).lean(),
  ]);
  const eventsByMsg = new Map();
  const eventsByStep = new Map();
  for (const ev of events) {
    const mid = text(ev.message_id);
    if (mid) {
      if (!eventsByMsg.has(mid)) eventsByMsg.set(mid, new Set());
      eventsByMsg.get(mid).add(ev.kind);
    }
    const sk = `${text(ev.campaign_id)}|${text(ev.step_id)}`;
    if (ev.campaign_id && ev.step_id) {
      if (!eventsByStep.has(sk)) eventsByStep.set(sk, new Set());
      eventsByStep.get(sk).add(ev.kind);
    }
  }
  const rankStatus = (base, kinds) => {
    if (kinds.has('bounced')) return 'bounced';
    if (kinds.has('clicked')) return 'clicked';
    if (kinds.has('opened')) return 'opened';
    if (kinds.has('delivered')) return 'delivered';
    if (base === 'failed') return 'failed';
    if (kinds.has('sent') || base === 'sent') return 'sent';
    return base || 'queued';
  };
  const stepCounts = new Map();
  if (enrollments.length) {
    const { resolveCampaign, stepsFor } = await import('../campaign/campaignCatalog.js');
    for (const key of new Set(enrollments.map((e) => text(e.campaign_key)).filter(Boolean))) {
      const campaign = await resolveCampaign(key).catch(() => null);
      if (campaign) stepCounts.set(key, stepsFor(campaign).length);
    }
  }
  const campaign_enrollments = enrollments.map((e) => ({
    campaign_key: text(e.campaign_key),
    campaign_name: displayCampaignName(e.campaign_key),
    role: text(e.role),
    status: text(e.status) || 'active',
    step_index: Number(e.step_index || 0),
    step_number: Number(e.step_index || 0) + 1,
    variant: text(e.variant) || 'a',
    held: Boolean(e.held),
    stop_reason: text(e.stop_reason),
    enrolled_at: e.createdAt || null,
    next_send_at: e.next_send_at || null,
    step_count: stepCounts.get(text(e.campaign_key)) || 0,
  }));
  const campaign_emails = deliveries.map((d) => {
    const cKey = campaignKeyFromDelivery(d);
    const stepId = stepIdFromDelivery(d);
    const kinds = new Set([
      ...(d.provider_message_id ? [...(eventsByMsg.get(text(d.provider_message_id)) || [])] : []),
      ...(cKey && stepId ? [...(eventsByStep.get(`${cKey}|${stepId}`) || [])] : []),
    ]);
    return {
      id: String(d._id),
      campaign_key: cKey,
      campaign_name: displayCampaignName(cKey),
      step_id: stepId,
      subject: text(d.subject) || (stepId ? `Step ${stepId.replace(/^d/i, '')}` : 'Campaign email'),
      sent_at: d.sent_at || d.createdAt || null,
      status: rankStatus(text(d.status), kinds),
      events: [...kinds],
    };
  });
  return { campaign_enrollments, campaign_emails };
}

export async function attachCallEligibility(items, rows) {
  const { evaluateReadyToCallEligibility } = await import('./salesCallQueueService.js');
  await Promise.all(items.map(async (item, index) => {
    const row = rows[index];
    if (!item || !row) return;
    try {
      const gate = await evaluateReadyToCallEligibility(row);
      item.call_eligibility = {
        eligible: Boolean(gate?.eligible),
        reason: gate?.eligible ? '' : (gate?.reason || 'missing_lead'),
        timezone: gate?.timezone || item.call_queue?.timezone || '',
      };
    } catch {
      item.call_eligibility = null;
    }
  }));
  return items;
}

export async function getAdminSalesLeadService(id) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const row = await EnterpriseInquiry.findById(id).lean();
  if (!isDeskLead(row)) {
    return fail(404, 'Admin lead not found.');
  }
  const [[item], history] = await Promise.all([
    presentInquiries([row], { fullTranscript: true }),
    loadLeadCampaignHistory(row.email).catch(() => ({ campaign_enrollments: [], campaign_emails: [] })),
  ]);
  await attachCallEligibility([item], [row]);
  item.campaign_enrollments = history.campaign_enrollments;
  item.subscription = await loadLeadSubscription(row).catch(() => null);
  const accountFacts = await leadAccountFacts(row).catch(() => null);
  item.campaign_memberships = await loadLeadCampaignMemberships(row, accountFacts).catch(() => []);
  item.stage_auto = deriveLeadStageLabel({ row, facts: accountFacts, campaignFinished: item.campaign_memberships.some((m) => m.kind === 'role' && m.status === 'completed'), clicked: (history.campaign_emails || []).some((e) => (e.events || []).includes('clicked')), emailed: (history.campaign_emails || []).length > 0 });
  item.campaign_emails = history.campaign_emails;
  const legacy = Array.isArray(row.guide_emails) ? row.guide_emails : [];
  if (legacy.length) {
    const seen = new Set(history.campaign_emails.map((email) => String(email.subject || '').trim().toLowerCase() + '|' + new Date(email.sent_at || 0).toISOString().slice(0, 16)));
    const earlier = legacy.map((entry, index) => ({
      id: 'guide-' + String(entry._id || index),
      campaign_key: 'sales_email',
      campaign_name: 'Sales email (before campaigns)',
      step_id: '',
      subject: text(entry.subject) || 'Sales email',
      sent_at: entry.sent_at || entry.queued_at || null,
      status: text(entry.status) || 'sent',
      events: [],
    })).filter((entry) => !seen.has(String(entry.subject || '').trim().toLowerCase() + '|' + new Date(entry.sent_at || 0).toISOString().slice(0, 16)));
    item.campaign_emails = [...history.campaign_emails, ...earlier].sort((a, b) => new Date(b.sent_at || 0) - new Date(a.sent_at || 0));
  }
  if (!item.transcript.length) {
    item.transcript = await transcriptFromHomepageChat(row).catch((error) => {
      logger.warn('Could not load the linked homepage chat transcript', {
        inquiry_id: String(row._id),
        error: error?.message,
      });
      return [];
    });
  }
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
        { case: { $eq: ['$pipeline_stage', 'ready_to_call'] }, then: 'new' },
        { case: { $eq: ['$pipeline_stage', 'meeting_qualified'] }, then: 'ready' },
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

function pipelineFilter(query = {}, bounced = []) {
  const clauses = [];
  const status = text(query.status).toLowerCase();
  if (STATUS_FILTERS.includes(status)) {
    clauses.push({ lead_state: status });
  }
  if (status === 'bounced') {
    clauses.push({ $expr: { $in: [{ $toLower: { $trim: { input: { $ifNull: ['$email', ''] } } } }, bounced] } });
  }
  const role = text(query.role).toLowerCase();
  if (role && role !== 'all') clauses.push({ $expr: { $eq: [pipelineRoleExpression(), role] } });
  const source = text(query.source).toLowerCase();
  if (source === 'chatbot') clauses.push({ primary_source: 'chatbot' });
  if (source === 'direct-query' || source === 'desk') clauses.push({ primary_source: 'direct' });
  if (source === 'contact-form') clauses.push({ source: 'contact', campaign_id: { $in: ['', null] } });
  if (source === 'campaign') clauses.push({ primary_source: 'campaign' });
  const stage = text(query.stage).toLowerCase();
  if (stage === 'ready') {
    clauses.push({ resolved_pipeline_stage: 'ready', lead_state: 'open' });
  } else if (['new', 'calling', 'closed'].includes(stage)) {
    clauses.push({ resolved_pipeline_stage: stage });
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

export function buildAdminSalesPipelineAggregation(query, { skip, limit, activeOnly, suppressed = [], bounced = [], paidEmails = [], paidUserIds = [] } = {}) {
  const selected = [{ $match: pipelineFilter(query, bounced) }, { $sort: { createdAt: -1, _id: -1 } }];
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
      },
    },
    { $unset: ['list_doc'] },
  );
  return [
    { $match: DESK_MATCH },
    {
      $project: {
        full_name: 1, email: 1, phone: 1, company_name: 1, message: 1, city: 1, country: 1,
        interest_role: 1, inquiry_topic: 1, source: 1, status: 1, pipeline_stage: 1,
        close_outcome: 1, voice_outcome: 1, voice_outcome_plan: 1, chat_state: 1,
        lead_score: 1, lead_grade: 1, user_id: 1, createdAt: 1, reopen_count: 1,
        reopened_at: 1, campaign_id: 1, campaign_step: 1, campaign_variant: 1, campaign_status: 1,
        campaign_sales_ready: 1, campaign_sales_ready_at: 1, close_note: 1, closed_at: 1, email_opted_out: 1, follow_up_consent: 1, call_queue: 1, call_permission: 1, updatedAt: 1,
        has_user_turn: { $in: ['user', { $ifNull: ['$transcript.role', []] }] },
      },
    },
    {
      $set: {
        dedupe_email: {
          $cond: [
            { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ['$email', ''] } } } }, 0] },
            { $toLower: { $trim: { input: '$email' } } },
            { $toString: '$_id' },
          ],
        },
      },
    },
    {
      $set: {
        origin_source: {
          $switch: {
            branches: [
              { case: { $eq: ['$source', 'landing_chat'] }, then: 'chatbot' },
              { case: { $eq: ['$source', 'direct_inquiry'] }, then: 'direct' },
            ],
            default: 'campaign',
          },
        },
      },
    },
    { $sort: { updatedAt: -1, createdAt: -1, _id: -1 } },
    { $group: { _id: '$dedupe_email', doc: { $first: '$$ROOT' }, origins: { $addToSet: '$origin_source' } } },
    {
      $replaceRoot: {
        newRoot: {
          $mergeObjects: [
            '$doc',
            {
              primary_source: {
                $cond: [{ $in: ['chatbot', '$origins'] }, 'chatbot', { $cond: [{ $in: ['direct', '$origins'] }, 'direct', 'campaign'] }],
              },
            },
          ],
        },
      },
    },
    {
      $set: {
        resolved_pipeline_stage: pipelineStageExpression(),
        paid_lead: {
          $or: [
            { $in: [{ $toLower: { $trim: { input: { $ifNull: ['$email', ''] } } } }, paidEmails] },
            { $in: [{ $toString: { $ifNull: ['$user_id', ''] } }, paidUserIds] },
          ],
        },
        effective_opted_out: {
          $or: [
            { $eq: ['$email_opted_out', true] },
            { $in: [{ $toLower: { $trim: { input: { $ifNull: ['$email', ''] } } } }, suppressed] },
          ],
        },
      },
    },
    {
      $set: {
        lead_state: {
          $switch: {
            branches: [
              { case: { $eq: ['$close_outcome', 'lost'] }, then: 'nurture' },
              { case: { $or: [{ $eq: ['$close_outcome', 'won'] }, { $eq: ['$paid_lead', true] }] }, then: 'joined' },
              { case: { $eq: ['$effective_opted_out', true] }, then: 'nurture' },
            ],
            default: 'open',
          },
        },
      },
    },
    {
      $facet: {
        items: selected,
        filtered: [{ $match: pipelineFilter(query, bounced) }, { $count: 'total' }],
        counts: [{
          $group: {
            _id: null,
            total: { $sum: 1 },
            new: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'new'] }, 1, 0] } },
            calling: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'calling'] }, 1, 0] } },
            ready: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'ready'] }, 1, 0] } },
            closed: { $sum: { $cond: [{ $eq: ['$resolved_pipeline_stage', 'closed'] }, 1, 0] } },
            open: { $sum: { $cond: [{ $eq: ['$lead_state', 'open'] }, 1, 0] } },
            joined: { $sum: { $cond: [{ $eq: ['$lead_state', 'joined'] }, 1, 0] } },
            nurture: { $sum: { $cond: [{ $eq: ['$lead_state', 'nurture'] }, 1, 0] } },
            bounced: { $sum: { $cond: [{ $in: [{ $toLower: { $trim: { input: { $ifNull: ['$email', ''] } } } }, bounced] }, 1, 0] } },
            chatbot: { $sum: { $cond: [{ $eq: ['$primary_source', 'chatbot'] }, 1, 0] } },
            direct: { $sum: { $cond: [{ $eq: ['$primary_source', 'direct'] }, 1, 0] } },
            campaign: { $sum: { $cond: [{ $eq: ['$primary_source', 'campaign'] }, 1, 0] } },
            ready_open: {
              $sum: {
                $cond: [
                  { $and: [{ $eq: ['$resolved_pipeline_stage', 'ready'] }, { $eq: ['$lead_state', 'open'] }] },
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
  void import('./adminReadSnapshot.js').then((mod) => mod.scheduleSnapshotRefresh()).catch(() => {});
  pipelineListVersion += 1;
  pipelineListCache.clear();
  pipelineListInflight.clear();
  void import('./salesPipelineVersion.js').then((mod) => mod.bumpSalesPipelineVersion()).catch(() => {});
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
    active: query.active ?? '',
  });
}

export async function listAdminSalesPipelineService(query = {}) {
  const { pipelineSnapshotKey, readSnapshot } = await import('./adminReadSnapshot.js');
  const snapshotKey = pipelineSnapshotKey(query);
  if (snapshotKey) {
    const served = await readSnapshot(snapshotKey, async () => {
      const result = await computeAdminSalesPipelineList(query);
      return result?.status === 200 ? result.body : null;
    });
    if (served.body) return { status: 200, body: served.body };
  }
  return computeAdminSalesPipelineList(query);
}

export async function computeAdminSalesPipelineList(query = {}) {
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

async function loadPaidLeadIndex() {
  const [pro, client] = await Promise.all([
    Subscription.find({ status: { $in: SUBSCRIBED } }).select('user_id').lean(),
    ClientSubscription.find({ status: { $in: ['free_trial', 'trialing', 'active', 'past_due'] } }).select('user_id').lean(),
  ]);
  const ids = [...new Set([...pro, ...client].map((row) => (row.user_id ? String(row.user_id) : '')).filter(Boolean))];
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select('email').lean() : [];
  return {
    paidUserIds: ids,
    paidEmails: [...new Set(users.map((user) => text(user.email).toLowerCase()).filter(Boolean))],
  };
}

const EMAIL_HISTORY_SOURCES = ['campaign', 'campaign_journey', 'trial_ending', 'trial_ended', 'admin_lead', 'landing_welcome'];

async function attachLeadEmailSummaries(items) {
  const emails = [...new Set(items.map((item) => text(item.email).toLowerCase()).filter(Boolean))];
  if (!emails.length) return;
  const EmailDelivery = (await import('../../models/EmailDelivery.js')).default;
  const CampaignEvent = (await import('../../models/CampaignEvent.js')).default;
  const [deliveries, events] = await Promise.all([
    EmailDelivery.find({ recipient: { $in: emails }, source: { $in: EMAIL_HISTORY_SOURCES }, status: { $in: ['sent', 'delivered', 'bounced', 'complained'] } })
      .collation({ locale: 'en', strength: 2 })
      .select('recipient status provider_message_id sent_at createdAt')
      .sort({ createdAt: -1 })
      .lean(),
    CampaignEvent.find({ email: { $in: emails }, kind: { $in: ['delivered', 'opened', 'clicked', 'bounced', 'complained'] } })
      .collation({ locale: 'en', strength: 2 })
      .select('email kind message_id')
      .lean(),
  ]);
  const kindsByMessage = new Map();
  const kindsByEmail = new Map();
  for (const ev of events) {
    const mid = text(ev.message_id);
    if (mid) {
      if (!kindsByMessage.has(mid)) kindsByMessage.set(mid, new Set());
      kindsByMessage.get(mid).add(ev.kind);
    }
    const address = text(ev.email).toLowerCase();
    if (!kindsByEmail.has(address)) kindsByEmail.set(address, new Set());
    kindsByEmail.get(address).add(ev.kind);
  }
  const summary = new Map();
  for (const d of deliveries) {
    const address = text(d.recipient).toLowerCase();
    const at = d.sent_at || d.createdAt || null;
    const current = summary.get(address) || { sent: 0, last_sent_at: null, last_status: '', last_message: '' };
    current.sent += 1;
    if (!current.last_sent_at || (at && new Date(at) > new Date(current.last_sent_at))) {
      current.last_sent_at = at;
      current.last_status = text(d.status) || 'sent';
      current.last_message = text(d.provider_message_id);
    }
    summary.set(address, current);
  }
  for (const item of items) {
    const address = text(item.email).toLowerCase();
    const row = summary.get(address);
    if (!row) {
      item.emails = { sent: 0, last_sent_at: null, last_status: '' };
      continue;
    }
    const kinds = new Set([
      ...(row.last_message ? [...(kindsByMessage.get(row.last_message) || [])] : []),
    ]);
    let status = row.last_status === 'bounced' ? 'bounced' : row.last_status;
    if (kinds.has('bounced') || kinds.has('complained')) status = 'bounced';
    else if (kinds.has('clicked')) status = 'clicked';
    else if (kinds.has('opened')) status = 'opened';
    else if (kinds.has('delivered')) status = 'delivered';
    item.emails = { sent: row.sent, last_sent_at: row.last_sent_at, last_status: status };
  }
}

async function loadAdminSalesPipelineList(query, { page, limit, skip, activeOnly, cacheable, cacheKey }) {
  const shared = await import('./salesPipelineVersion.js').then((mod) => mod.readSalesPipelineVersion()).catch(() => 0);
  if (shared && shared !== pipelineListVersion) {
    pipelineListVersion = shared;
    pipelineListCache.clear();
  }
  const version = pipelineListVersion;
  try {
    await syncLandingChatsOntoDesk();
  } catch (error) {
    logger.warn('Could not sync landing chat leads onto the admin pipeline', {
      error: error?.message,
    });
  }
  const [suppressed, bounced, paid] = await Promise.all([
    EmailSuppression.db?.readyState === 1 ? EmailSuppression.find({ reason: { $not: /^bounce$/i } }).select('email').lean().then((list) => list.map((e) => text(e.email).toLowerCase()).filter(Boolean)) : [],
    EmailSuppression.db?.readyState === 1 ? EmailSuppression.find({ reason: /^bounce$/i }).select('email').lean().then((list) => [...new Set(list.map((e) => text(e.email).toLowerCase()).filter(Boolean))]) : [],
    loadPaidLeadIndex(),
  ]);
  const [aggregate = {}] = await EnterpriseInquiry.aggregate(
    buildAdminSalesPipelineAggregation(query, { skip, limit, activeOnly, suppressed, bounced, ...paid }),
  );
  const items = await presentInquiries(aggregate.items || []);
  await attachCallEligibility(items, aggregate.items || []);
  await attachLeadEmailSummaries(items).catch((error) => {
    logger.warn('Could not load campaign email summaries for the sales lead list', { error: error?.message });
  });
  const counts = {
    new: 0, calling: 0, ready: 0, closed: 0, open: 0, joined: 0,
    nurture: 0, bounced: 0, chatbot: 0, direct: 0, campaign: 0, ready_open: 0, total: 0,
    ...(aggregate.counts?.[0] || {}),
  };
  delete counts._id;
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
  if (!isDeskLead(row)) return fail(404, 'Admin lead not found.');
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
  await attachCallEligibility([item], [row.toObject()]);
  return ok({ item });
}

export async function updateAdminSalesLeadRoleService(id, body = {}) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const role = text(body.role);
  const VALID_ROLES = ['client', 'investor', 'agent', 'broker', 'mortgage_broker', 'lawyer', 'visitor'];
  if (!VALID_ROLES.includes(role)) return fail(400, 'Choose a valid role.');
  const row = await EnterpriseInquiry.findById(id);
  if (!isDeskLead(row)) return fail(404, 'Admin lead not found.');
  row.interest_role = role;
  await row.save();
  emitAdminPlatformLead({
    schema: 1,
    kind: 'admin_lead_updated',
    inquiry_id: String(row._id),
    role,
  });
  const [item] = await presentInquiries([row.toObject()], { fullTranscript: true });
  await attachCallEligibility([item], [row.toObject()]);
  return ok({ item });
}

export async function deleteAdminSalesLeadService(id) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const row = await EnterpriseInquiry.findById(id).select('_id source').lean();
  if (!isDeskLead(row)) return fail(404, 'Admin lead not found.');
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

async function bouncedEmailSet(emails) {
  if (!emails.length || EmailSuppression.db?.readyState !== 1) return new Set();
  const rows = await EmailSuppression.find({ email: { $in: emails }, reason: /^bounce$/i }).select('email').lean();
  return new Set(rows.map((row) => text(row.email).toLowerCase()).filter(Boolean));
}

export async function deleteBouncedSalesLeadsService(body = {}, actorUser = null) {
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((id) => text(id)).filter(Boolean))];
  if (!ids.length) return fail(400, 'Choose at least one bounced lead to delete.');
  if (ids.length > 500) return fail(400, 'Delete at most 500 bounced leads at a time.');
  if (ids.some((id) => !mongoose.isValidObjectId(id))) return fail(400, 'Lead id is invalid.');
  const rows = await EnterpriseInquiry.find({ _id: { $in: ids } }).select('_id email source campaign_id').lean();
  const deskRows = rows.filter((row) => isDeskLead(row));
  const bounced = await bouncedEmailSet([...new Set(deskRows.map((row) => text(row.email).toLowerCase()).filter(Boolean))]);
  const targets = deskRows.filter((row) => bounced.has(text(row.email).toLowerCase()));
  const skipped = ids.length - targets.length;
  if (!targets.length) return fail(409, 'None of these leads has a bounced email, so nothing was deleted.');
  const emails = [...new Set(targets.map((row) => text(row.email).toLowerCase()))];
  const emailMatch = emails.map((email) => new RegExp('^\\s*' + escapeRegex(email) + '\\s*$', 'i'));
  const siblings = await EnterpriseInquiry.aggregate([
    { $match: { $and: [DESK_MATCH, { email: { $in: emailMatch } }] } },
    { $project: { _id: 1 } },
  ]);
  const deleteIds = [...new Set([...targets.map((row) => String(row._id)), ...siblings.map((row) => String(row._id))])];
  const EmailCampaignEnrollment = (await import('../../models/EmailCampaignEnrollment.js')).default;
  const EmailDelivery = (await import('../../models/EmailDelivery.js')).default;
  const stopped = await EmailCampaignEnrollment.updateMany(
    { email: { $in: emailMatch }, status: { $in: ['active', 'paused'] } },
    { $set: { status: 'stopped', stop_reason: 'bounced', held: false } },
  );
  const removedEnrollments = await EmailCampaignEnrollment.deleteMany({ email: { $in: emailMatch } });
  const cancelledDeliveries = await EmailDelivery.updateMany(
    { recipient: { $in: emailMatch }, status: 'queued' },
    { $set: { status: 'failed', last_error: 'The email address bounced and the lead was deleted.', lease_until: null, settled_at: new Date() } },
  );
  await EnterpriseInquiry.updateMany(
    { _id: { $in: deleteIds }, 'call_queue.status': { $in: ['pending', 'approved', 'held', 'snoozed', 'retry', 'needs_review', 'calling'] } },
    { $set: { 'call_queue.status': 'cancelled' } },
  );
  const deleted = await EnterpriseInquiry.deleteMany({ _id: { $in: deleteIds } });
  const { recordAdminAudit } = await import('./adminAuditService.js');
  await recordAdminAudit({
    actorUserId: actorUser?._id || actorUser?.id || null,
    action: 'sales.bounced_leads.delete',
    targetType: 'sales_lead',
    targetId: deleteIds[0],
    meta: {
      requested_ids: ids,
      deleted_ids: deleteIds,
      emails,
      skipped,
      enrollments_stopped: stopped.modifiedCount || 0,
      enrollments_removed: removedEnrollments.deletedCount || 0,
      deliveries_cancelled: cancelledDeliveries.modifiedCount || 0,
      suppression_kept: true,
    },
  });
  clearSalesPipelineCache();
  void import('../../controllers/adminCampaign/studioReads.js').then((mod) => mod.clearStudioReads?.()).catch(() => {});
  for (const id of deleteIds) {
    emitAdminPlatformLead({ schema: 1, kind: 'admin_lead_updated', inquiry_id: id, deleted: true });
  }
  return ok({
    deleted: targets.length,
    deleted_records: deleted.deletedCount || 0,
    skipped,
    enrollments_removed: removedEnrollments.deletedCount || 0,
    deliveries_cancelled: cancelledDeliveries.modifiedCount || 0,
  });
}
