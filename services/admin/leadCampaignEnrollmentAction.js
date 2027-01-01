import mongoose from 'mongoose';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import { fail, ok } from './adminCommon.js';
import { recordAdminAudit } from './adminAuditService.js';
import { recordCampaignEvent } from '../campaign/campaignLedger.js';

const ROLE_KEYS = ['realtors', 'mortgage_brokers', 'lawyers', 'clients'];
const ACTIONS = ['pause', 'resume', 'stop', 'remove'];

function rx(address) {
  return new RegExp('^\\s*' + address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
}

export async function leadCampaignEnrollmentActionService(id, body = {}, actor = null) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const action = String(body?.action || '').trim().toLowerCase();
  const key = String(body?.campaign_key || '').trim();
  if (!ACTIONS.includes(action)) return fail(400, 'Choose pause, resume, stop or remove.');
  if (!ROLE_KEYS.includes(key)) return fail(400, 'Choose a role campaign.');
  const lead = await EnterpriseInquiry.findById(id).select('email').lean();
  if (!lead) return fail(404, 'Admin lead not found.');
  const email = String(lead.email || '').trim().toLowerCase();
  if (!email) return fail(400, 'This lead has no email address.');
  const row = await EmailCampaignEnrollment.findOne({ campaign_key: key, email: rx(email) });
  if (!row) return fail(404, 'This lead is not in that campaign.');
  if (action === 'pause') {
    if (row.status !== 'active') return fail(400, 'Only an active enrollment can be paused.');
    await row.updateOne({ $set: { status: 'paused', held: true } });
  } else if (action === 'resume') {
    if (row.status !== 'paused') return fail(400, 'Only a paused enrollment can be resumed.');
    const release = await CampaignRelease.findOne({ key }).lean();
    const pausedCampaign = Boolean(release?.paused || release?.ended);
    await row.updateOne({ $set: { status: pausedCampaign ? 'paused' : 'active', held: false, next_send_at: row.next_send_at || new Date() } });
  } else if (action === 'stop') {
    if (!['active', 'paused'].includes(row.status)) return fail(400, 'This enrollment is already stopped or finished.');
    await row.updateOne({ $set: { status: 'stopped', held: false, stopped_by_admin: true, stop_reason: 'admin_stopped', next_send_at: null } });
    await recordCampaignEvent({ campaign_id: key, email: row.email, kind: 'stopped', detail: 'admin' }).catch(() => {});
  } else {
    await EmailCampaignEnrollment.deleteOne({ _id: row._id });
    await recordCampaignEvent({ campaign_id: key, email: row.email, kind: 'stopped', detail: 'admin_removed' }).catch(() => {});
  }
  await recordAdminAudit({
    actorUserId: actor?._id || actor?.id,
    action: 'sales_lead_campaign_' + action,
    targetType: 'sales_lead',
    targetId: String(lead._id),
    meta: { campaign_key: key, previous_status: row.status },
  });
  await import('../campaign/campaignStats.js').then((mod) => mod.clearCampaignStatsCache()).catch(() => {});
  await import('./salesPipelineVersion.js').then((mod) => mod.bumpSalesPipelineVersion()).catch(() => {});
  return ok({ action, campaign_key: key });
}
