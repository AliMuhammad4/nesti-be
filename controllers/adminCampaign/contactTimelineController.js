import { resolveCampaign, nextStepDelayMs, stepsFor } from '../../services/campaign/campaignCatalog.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { defaultCampaignContent } from '../../services/campaign/campaignCopy.js';
import { followingIndex } from '../../services/campaign/campaignRunner.js';
import { resolveAdminPipelineStage } from '../../services/admin/adminPipelineStage.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import ClientProfile from '../../models/ClientProfile.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { parseCampaignDeliveryKey } from '../../services/campaign/campaignCore.js';
import { campaignNotFound, normalEmail } from './helpers.js';
import { loadContactIdentities, personRoleLabel } from '../../services/campaign/contactIdentity.js';
import { loadSendStatus, roleSendNote } from '../../services/campaign/campaignSendStatus.js';
import { prefixRange } from '../../services/campaign/deliveryKeyRange.js';

const SALES_SOURCES = ['landing_chat', 'direct_inquiry', 'campaign'];

async function upcomingEmails(campaign, steps, enrollment, sentSteps) {
  if (!enrollment || !['active', 'paused'].includes(enrollment.status)) return [];
  const rows = [];
  let index = enrollment.step_index;
  let at = enrollment.status === 'active' && enrollment.next_send_at ? new Date(enrollment.next_send_at) : null;
  while (index != null && index < steps.length) {
    if (!sentSteps.has(steps[index].id)) rows.push({ index, at });
    const next = followingIndex(index, enrollment.clicked, steps.length);
    if (next == null) break;
    if (at) at = new Date(at.getTime() + nextStepDelayMs(index, next));
    index = next;
  }
  const variant = enrollment.variant || 'a';
  const stepIds = rows.map((row) => steps[row.index].id);
  const campaignKeys = [campaign.key, campaign.base_key].filter(Boolean);
  const templates = stepIds.length
    ? await CampaignTemplate.find({ campaign_key: { $in: campaignKeys }, step_id: { $in: stepIds }, status: 'published' }).sort({ revision: -1 }).lean()
    : [];
  const pick = (stepId) => {
    const find = (version) => templates.find((row) => row.campaign_key === campaign.key && row.step_id === stepId && row.variant === version)
      || (campaign.base_key ? templates.find((row) => row.campaign_key === campaign.base_key && row.step_id === stepId && row.variant === version) : null);
    return stepId === 'd1' ? find(variant) : ((variant === 'b' ? find('b') : null) || find(''));
  };
  return rows.map((row, position) => {
    const step = steps[row.index];
    const saved = pick(step.id);
    const defaults = defaultCampaignContent(campaign, step, variant);
    return {
      step_id: step.id,
      day: step.day + 1,
      variant,
      subject: saved?.subject || defaults.subject || step.subject,
      at: row.at,
      estimated: position > 0,
    };
  });
}

function parseDeliveryKey(key) {
  const parts = parseCampaignDeliveryKey(key);
  return parts ? { step_id: parts.step_id, variant: parts.variant, cycle: parts.cycle || 0 } : null;
}

export async function adminCampaignContactTimeline(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const email = normalEmail(req.query.email);
  if (!email) return res.status(400).json({ success: false, message: 'Choose a contact.' });
  const [enrollment, events, deliveries, prospect, inquiry, account, salesLead] = await Promise.all([
    EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email }).select('email first_name role region status step_index variant next_send_at clicked held createdAt user_id enrollment_cycle stop_reason').lean(),
    CampaignEvent.find({ campaign_id: campaign.key, email }).select('step_id variant cycle kind occurred_at createdAt detail').lean(),
    EmailDelivery.find({ recipient: email, $or: [{ source: 'campaign', ...prefixRange(`campaign:${campaign.key}:`) }, { source: 'campaign_journey', ...prefixRange(`click-followup:${campaign.key}:`) }] }).select('idempotency_key status last_error createdAt updatedAt').lean(),
    ProspectContact.findOne({ email }).select('first_name last_name phone role region consent_basis consent_at source createdAt').lean(),
    EnterpriseInquiry.findOne({ email }).select('full_name phone company_name city').lean(),
    User.findOne({ email }).select('_id email first_name last_name role phone profile_image cover_image cover_image_position cover_image_zoom').lean(),
    EnterpriseInquiry.findOne({ email, source: { $in: SALES_SOURCES } }).sort({ createdAt: -1 }).select('source status pipeline_stage close_outcome voice_outcome voice_outcome_note createdAt').lean(),
  ]);
  if (!enrollment && !prospect) return res.status(404).json({ success: false, message: 'Contact not found.' });
  const profileUserId = account?._id || enrollment?.user_id || null;
  const [professional, clientProfile] = profileUserId ? await Promise.all([
    ProfessionalProfile.findOne({ user_id: profileUserId }).select('phone company_name location').lean(),
    ClientProfile.findOne({ user_id: profileUserId }).select('preferred_location preferred_locations').lean(),
  ]) : [null, null];
  const clientLocation = clientProfile?.preferred_location || (clientProfile?.preferred_locations || []).filter(Boolean).join(', ');
  const steps = stepsFor(campaign);
  const dayOf = (stepId) => {
    const step = steps.find((item) => item.id === stepId);
    return step ? step.day + 1 : null;
  };
  const sends = new Map();
  const ensure = (stepId, variant, cycle = 0) => {
    const round = Number(cycle) || 0;
    const key = `${stepId}|${variant || 'a'}|${round}`;
    if (!sends.has(key)) sends.set(key, { step_id: stepId, variant: variant || 'a', cycle: round, day: dayOf(stepId), events: [] });
    return sends.get(key);
  };
  for (const row of deliveries) {
    const parts = parseDeliveryKey(row.idempotency_key);
    if (!parts) continue;
    const send = ensure(parts.step_id, parts.variant, parts.cycle);
    send.status = row.status;
    send.queued_at = row.createdAt;
    if (row.status === 'sent') send.sent_at = row.updatedAt || row.createdAt;
    if (row.status === 'failed' || row.status === 'uncertain') send.error = row.last_error || '';
  }
  const other = [];
  for (const row of events) {
    const at = row.occurred_at || row.createdAt;
    if (row.kind === 'unsubscribed' || !row.step_id) {
      other.push({ kind: row.kind, at });
      continue;
    }
    const send = ensure(row.step_id, row.variant, row.cycle);
    if (row.kind === 'queued') send.queued_at = send.queued_at || at;
    if (row.kind === 'sent') send.sent_at = send.sent_at || at;
    if (row.kind === 'failed') send.error = send.error || row.detail || '';
    send.events.push({ kind: row.kind, at });
  }
  const user = enrollment?.user_id ? { _id: enrollment.user_id } : account;
  const payments = user ? await SubscriptionPayment.find({ campaign_id: campaign.key, user_id: user._id, amount_cents: { $gt: 0 } }).select('user_id amount_cents billing_period paid_at createdAt').lean() : [];
  const paid = payments;
  const timeline = [];
  for (const send of sends.values()) {
    const base = { step_id: send.step_id, day: send.day, variant: send.variant, cycle: send.cycle || 0 };
    if (send.queued_at && !send.sent_at) timeline.push({ ...base, kind: 'queued', at: send.queued_at });
    if (send.sent_at) timeline.push({ ...base, kind: 'sent', at: send.sent_at });
    if (send.error && !send.sent_at) timeline.push({ ...base, kind: 'failed', at: send.queued_at || null, detail: String(send.error).slice(0, 200) });
    for (const event of send.events) {
      if (['delivered', 'opened', 'clicked', 'visited', 'bounced', 'complained'].includes(event.kind)) timeline.push({ ...base, kind: event.kind, at: event.at });
    }
  }
  for (const row of other) timeline.push({ kind: row.kind, at: row.at });
  for (const row of paid) timeline.push({ kind: 'paid', at: row.paid_at || row.createdAt, amount_cents: row.amount_cents, billing_period: row.billing_period });
  timeline.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  const [identities, sendStatuses] = await Promise.all([loadContactIdentities([email]), loadSendStatus([email])]);
  const identity = identities.get(email);
  const sendStatus = sendStatuses.get(email);
  const step = enrollment ? steps[enrollment.step_index] : null;
  const currentCycle = Number(enrollment?.enrollment_cycle) || 0;
  const sentSteps = new Set([...sends.values()].filter((send) => (send.cycle || 0) === currentCycle && (send.sent_at || ['queued', 'sending'].includes(send.status))).map((send) => send.step_id));
  const upcoming = await upcomingEmails(campaign, steps, enrollment, sentSteps);
  return res.json({
    success: true,
    data: {
      contact: {
        email,
        name: identity?.name || enrollment?.first_name || '',
        phone: identity?.phone || professional?.phone || '',
        company: inquiry?.company_name || professional?.company_name || '',
        role: account?.role || prospect?.role || enrollment?.role || campaign.role,
        role_label: personRoleLabel(account?.role || prospect?.role || enrollment?.role || campaign.role),
        campaigns: sendStatus?.campaigns || [],
        marketing_week_count: sendStatus?.marketing_week_count || 0,
        marketing_week_cap: sendStatus?.marketing_week_cap || 3,
        status_note: roleSendNote({ status: enrollment?.status || 'new', stop_reason: enrollment?.stop_reason || '' }, sendStatus),
        region: prospect?.region || enrollment?.region || professional?.location || clientLocation || inquiry?.city || '',
        consent_basis: prospect?.consent_basis || '',
        consent_at: prospect?.consent_at || null,
        added_at: prospect?.createdAt || enrollment?.createdAt || null,
        enrolled: Boolean(enrollment),
        held: Boolean(enrollment?.held),
        status: enrollment ? enrollment.status : 'new',
        step_day: step ? step.day + 1 : null,
        variant: enrollment?.variant || '',
        joined_at: enrollment?.createdAt || null,
        next_send_at: enrollment?.status === 'active' ? enrollment.next_send_at : null,
        signed_up: Boolean(user),
        profile_image: account?.profile_image || '',
        cover_image: account?.cover_image || '',
        cover_image_position: account?.cover_image_position || { x: 50, y: 50 },
        cover_image_zoom: account?.cover_image_zoom || 1,
      },
      sales_lead: salesLead ? {
        id: String(salesLead._id),
        stage: resolveAdminPipelineStage(salesLead),
        added_at: salesLead.createdAt,
        call_result: salesLead.voice_outcome || '',
        call_note: salesLead.voice_outcome_note || '',
        email_hold: enrollment?.held ? (enrollment.stop_reason || 'held') : '',
      } : null,
      upcoming,
      timeline,
    },
  });
}
