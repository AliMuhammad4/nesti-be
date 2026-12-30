import mongoose from 'mongoose';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { campaignToken, readCampaignToken } from '../campaign/campaignCore.js';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';
import { fail, ok } from './adminCommon.js';
import { recordAdminAudit } from './adminAuditService.js';
import { bumpSalesPipelineVersion } from './salesPipelineVersion.js';
import { normalizeE164 } from '../proChat/voicePhone.js';

export const CALL_PERMISSION_WORDING = 'I agree that Nesti’s AI assistant may call me at this number about Nesti.';

function text(value) {
  return String(value || '').trim();
}

export function callRequestToken(leadId) {
  return campaignToken({ kind: 'call_request', lead_id: String(leadId), exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
}

export function callRequestLink(leadId) {
  return absoluteAppUrl(`/request-a-call?token=${encodeURIComponent(callRequestToken(leadId))}`);
}

export async function salesLeadCallLinkService(id) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const lead = await EnterpriseInquiry.findById(id).select('_id phone').lean();
  if (!lead) return fail(404, 'Admin lead not found.');
  return ok({ url: callRequestLink(lead._id), phone: text(lead.phone) });
}

export async function readCallRequestService(token) {
  const data = readCampaignToken(token);
  if (!data || data.kind !== 'call_request' || !mongoose.isValidObjectId(data.lead_id)) {
    return fail(400, 'That call request link is not valid.');
  }
  const lead = await EnterpriseInquiry.findById(data.lead_id).select('full_name phone call_permission').lean();
  if (!lead) return fail(404, 'That call request is no longer available.');
  return ok({
    name: text(lead.full_name),
    phone: text(lead.phone),
    wording: CALL_PERMISSION_WORDING,
    already: Boolean(lead.call_permission?.allowed),
  });
}

export async function saveCallRequestService(body = {}) {
  const data = readCampaignToken(body.token);
  if (!data || data.kind !== 'call_request' || !mongoose.isValidObjectId(data.lead_id)) {
    return fail(400, 'That call request link is not valid.');
  }
  if (body.agree !== true) return fail(400, 'Please agree to the call before sending the request.');
  const phone = normalizeE164(body.phone) || text(body.phone);
  if (!phone) return fail(400, 'Enter the phone number we should call.');
  const preferred = body.preferred_at ? new Date(body.preferred_at) : null;
  const lead = await EnterpriseInquiry.findById(data.lead_id);
  if (!lead) return fail(404, 'That call request is no longer available.');
  lead.phone = phone;
  lead.call_permission = {
    allowed: true,
    phone,
    source: 'request_page',
    wording: CALL_PERMISSION_WORDING,
    at: new Date(),
    admin_id: null,
  };
  const requestGate = await import('./salesCallQueueService.js').then((mod) => mod.evaluateReadyToCallEligibility(lead)).catch(() => null);
  const requestBlocked = ['test_record', 'closed_won', 'closed', 'suppressed', 'do_not_call', 'paid_subscriber'].includes(requestGate?.reason);
  lead.call_queue = {
    ...(lead.call_queue?.toObject?.() || lead.call_queue || {}),
    status: requestBlocked ? (lead.call_queue?.status || '') : 'pending',
    trigger: 'call_request',
    route: 'ravi',
    scheduled_at: preferred && !Number.isNaN(preferred.getTime()) ? preferred : null,
  };
  lead.campaign_sales_ready = true;
  lead.campaign_sales_ready_at = new Date();
  if (!lead.pipeline_stage || lead.pipeline_stage === 'ready_to_call') lead.pipeline_stage = 'new';
  await lead.save();
  await bumpSalesPipelineVersion();
  await import('./adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  return ok({ saved: true });
}

export async function saveAdminCallPermissionService(id, body = {}, actorUser = null) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const lead = await EnterpriseInquiry.findById(id);
  if (!lead) return fail(404, 'Admin lead not found.');
  const allowed = body.allowed === true;
  const savedPhone = normalizeE164(body.phone || lead.phone) || text(body.phone || lead.phone);
  lead.call_permission = {
    allowed,
    phone: savedPhone,
    source: 'admin',
    wording: text(body.wording) || CALL_PERMISSION_WORDING,
    at: new Date(),
    admin_id: actorUser?._id || actorUser?.id || null,
  };
  const queueStatus = String(lead.call_queue?.status || '');
  const closed = lead.close_outcome === 'won' || lead.close_outcome === 'lost';
  const permissionGate = allowed && !closed ? await import('./salesCallQueueService.js').then((mod) => mod.evaluateReadyToCallEligibility(lead)).catch(() => null) : null;
  const permissionBlocked = ['test_record', 'closed_won', 'closed', 'suppressed', 'do_not_call', 'paid_subscriber'].includes(permissionGate?.reason);
  if (allowed && !closed && !permissionBlocked && (!queueStatus || ['skipped', 'cancelled'].includes(queueStatus) || lead.call_queue?.route === 'team')) {
    lead.call_queue.status = 'pending';
    lead.call_queue.route = 'ravi';
    lead.call_queue.skip_reason = '';
    lead.call_queue.snooze_until = null;
    if (!lead.pipeline_stage || lead.pipeline_stage === 'ready_to_call') lead.pipeline_stage = 'new';
  } else if (allowed && ['pending', 'held', 'needs_review', 'snoozed'].includes(queueStatus)) {
    lead.call_queue.route = 'ravi';
    if (lead.call_queue.hold_reason === 'missing_call_permission') lead.call_queue.hold_reason = '';
  }
  await lead.save();
  await recordAdminAudit({
    actorUserId: actorUser?._id || actorUser?.id || null,
    action: 'sales.lead.call_permission',
    targetType: 'sales_lead',
    targetId: String(lead._id),
    meta: { allowed, phone: lead.call_permission.phone },
  });
  await bumpSalesPipelineVersion();
  await import('./adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  return ok({ call_permission: lead.call_permission });
}
