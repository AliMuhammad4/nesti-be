import User from '../../../models/User.js';
import ProfessionalNotification from '../../../models/ProfessionalNotification.js';
import EnterpriseInquiry from '../../../models/EnterpriseInquiry.js';
import { emitAdminPlatformLead, emitNotification } from '../../realtime/workspaceSocket.js';
import logger from '../../../utils/logger.js';
import { ADMIN_PERMISSION, adminHasPermission } from '../../../constants/adminPermissions.js';
import { loadLandingChatSettings } from './landingChatConfig.js';
import { queueAutoEnrollNewLead } from '../../admin/salesLeadCampaignService.js';

function text(value) {
  return String(value || '').trim();
}

function contactName(leadMatch) {
  return text(leadMatch?.compatibility_factors?.contact?.name) || 'New visitor';
}

function roleLabel(value) {
  return text(value).replaceAll('_', ' ') || 'visitor';
}

function adminLeadHref(inquiryId) {
  return inquiryId ? `/admin/leads/detail/${inquiryId}` : '/admin/leads';
}

async function inquiryIdForLandingLead(leadMatch, sessionId) {
  const email = text(leadMatch?.compatibility_factors?.contact?.email).toLowerCase();
  const sid = text(sessionId);
  if (sid) {
    const bySession = await EnterpriseInquiry.findOne({ session_id: sid, source: 'landing_chat' }).select('_id').lean();
    if (bySession?._id) return String(bySession._id);
  }
  if (email) {
    const byEmail = await EnterpriseInquiry.findOne({ email, source: 'landing_chat' }).select('_id').lean();
    if (byEmail?._id) return String(byEmail._id);
  }
  return '';
}

export async function listLandingLeadAdmins() {
  const admins = await User.find({ role: 'admin' }).select('_id role admin_permissions').lean();
  return admins.filter((admin) => adminHasPermission(admin, ADMIN_PERMISSION.LEADS_READ));
}

export async function notifyAdminsOfLandingLead({ leadMatch, conversationId, sessionId }) {
  if (!leadMatch?._id) return { notified: 0 };
  const name = contactName(leadMatch);
  const audience = roleLabel(leadMatch.compatibility_factors?.audience_role);
  const inquiryId = await inquiryIdForLandingLead(leadMatch, sessionId);
  const href = adminLeadHref(inquiryId);
  const title = 'New admin lead';
  const body = `${name} (${audience}) started a homepage chat and is on the admin lead list.`;
  const admins = await listLandingLeadAdmins();
  emitAdminPlatformLead({
    schema: 1,
    kind: 'landing_lead_created',
    lead_match_id: String(leadMatch._id),
    inquiry_id: inquiryId,
    name,
    audience_role: audience,
    href,
  });

  for (const admin of admins) {
    const doc = await ProfessionalNotification.create({
      user_id: admin._id,
      notification_type: 'lead_created',
      title,
      body,
      severity: 'info',
      action: { type: 'open_lead', lead_match_id: String(leadMatch._id), href },
      lead_match_id: leadMatch._id,
      conversation_id: conversationId || null,
      session_id: sessionId || null,
      intent: 'unspecified',
    });
    emitNotification(admin._id, {
      notification_id: doc?._id ? String(doc._id) : null,
      notification_type: 'lead_created',
      title,
      body,
      severity: 'info',
      action: { type: 'open_lead', lead_match_id: String(leadMatch._id), href },
      lead_match_id: String(leadMatch._id),
    });
  }
  return { notified: admins.length };
}

export async function notifyAdminsOfAdminLead({ inquiry, body: bodyOverride = '', title: titleOverride = '' }) {
  if (!inquiry?._id) return { notified: 0 };
  const name = text(inquiry.full_name) || 'New visitor';
  const audience = roleLabel(inquiry.interest_role);
  const href = adminLeadHref(inquiry._id);
  const title = text(titleOverride) || 'New admin lead';
  const body = text(bodyOverride) || `${name} (${audience}) started a homepage chat and is on the admin lead list.`;
  const admins = await listLandingLeadAdmins();
  emitAdminPlatformLead({
    schema: 1,
    kind: 'landing_lead_created',
    inquiry_id: String(inquiry._id),
    name,
    audience_role: audience,
    href,
  });
  let notified = 0;
  for (const admin of admins) {
    try {
      const doc = await ProfessionalNotification.create({
        user_id: admin._id,
        notification_type: 'lead_created',
        title,
        body,
        severity: 'info',
        action: { type: 'open_lead', href, inquiry_id: String(inquiry._id) },
        intent: 'unspecified',
      });
      emitNotification(admin._id, {
        notification_id: doc?._id ? String(doc._id) : null,
        notification_type: 'lead_created',
        title,
        body,
        severity: 'info',
        action: { type: 'open_lead', href, inquiry_id: String(inquiry._id) },
      });
      notified += 1;
    } catch (error) {
      logger.warn('Admin lead notification was not saved', { error: error?.message, admin_id: String(admin._id) });
    }
  }
  if (!notified) {
    logger.warn('Admin lead was created with no admin notification', { inquiry_id: String(inquiry._id), admins: admins.length });
  }
  return { notified };
}

export async function placeLandingChatOnSubscriptionDesk({ leadMatch, contactInfo }) {
  const factors = leadMatch?.compatibility_factors || {};
  const contact = contactInfo || factors.contact || {};
  const email = text(contact.email).toLowerCase();
  const phone = text(contact.phone);
  const name = text(contact.name);
  if (!email && !phone) return null;
  const existing = email
    ? await EnterpriseInquiry.findOne({ email, source: 'landing_chat' }).select('_id').lean()
    : await EnterpriseInquiry.findOne({ phone, source: 'landing_chat' }).select('_id').lean();
  if (existing) return existing;
  const created = await EnterpriseInquiry.create({
    email,
    phone,
    full_name: name,
    company_name: name || 'Homepage chat',
    interest_role: text(factors.audience_role) || 'client',
    source: 'landing_chat',
    message: text(factors.message_snippet),
    status: 'pending',
    pipeline_stage: 'new',
  });
  if (text(factors.audience_role)) queueAutoEnrollNewLead(created);
  return created;
}

let lastDeskSyncAt = 0;
const DESK_SYNC_COOLDOWN_MS = 10 * 60 * 1000;

export async function syncLandingChatsOntoDesk(force = false) {
  if (!force && Date.now() - lastDeskSyncAt < DESK_SYNC_COOLDOWN_MS) {
    return;
  }
  const settings = await loadLandingChatSettings().catch(() => null);
  if (!settings?.dual_write_inquiry) return;
  lastDeskSyncAt = Date.now();
  const LeadMatch = (await import('../../../models/LeadMatch.js')).default;
  const leads = await LeadMatch.find({ 'compatibility_factors.source': 'landing_chat' })
    .sort({ createdAt: -1 })
    .limit(40)
    .select('compatibility_factors')
    .lean();
  const pending = [];
  const emails = [];
  const phones = [];
  for (const lead of leads) {
    const factors = lead?.compatibility_factors || {};
    const contact = factors.contact || {};
    const email = text(contact.email).toLowerCase();
    const phone = text(contact.phone);
    const name = text(contact.name);
    if (!email && !phone) continue;
    pending.push({ lead, email, phone, name, factors });
    if (email) emails.push(email);
    if (phone) phones.push(phone);
  }
  const existing = pending.length
    ? await EnterpriseInquiry.find({
      source: 'landing_chat',
      $or: [
        ...(emails.length ? [{ email: { $in: emails } }] : []),
        ...(phones.length ? [{ phone: { $in: phones } }] : []),
      ],
    }).select('email phone').lean()
    : [];
  const existingEmails = new Set(existing.map((row) => text(row.email).toLowerCase()).filter(Boolean));
  const existingPhones = new Set(existing.map((row) => text(row.phone)).filter(Boolean));
  const created = [];
  for (const row of pending) {
    if ((row.email && existingEmails.has(row.email)) || (!row.email && row.phone && existingPhones.has(row.phone))) continue;
    created.push({
      email: row.email,
      phone: row.phone,
      full_name: row.name,
      company_name: row.name || 'Homepage chat',
      interest_role: text(row.factors.audience_role) || 'client',
      source: 'landing_chat',
      message: text(row.factors.message_snippet),
      status: 'pending',
      pipeline_stage: 'new',
    });
    if (row.email) existingEmails.add(row.email);
    if (row.phone) existingPhones.add(row.phone);
  }
  if (created.length) await EnterpriseInquiry.insertMany(created, { ordered: false }).catch(() => null);
}

export async function maybeLandingSideEffects({ leadMatch, contactInfo }) {
  const settings = await loadLandingChatSettings().catch(() => null);
  if (!leadMatch?._id) return;
  if (settings?.dual_write_inquiry) {
    await placeLandingChatOnSubscriptionDesk({ leadMatch, contactInfo });
  }
}
