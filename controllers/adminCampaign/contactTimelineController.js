import { campaignByKey, stepsFor } from '../../services/campaign/campaignCatalog.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { campaignNotFound, normalEmail } from './helpers.js';

function parseDeliveryKey(key) {
  const parts = String(key || '').split(':');
  if (parts.length < 5 || parts[0] !== 'campaign') return null;
  return { step_id: parts[2], variant: parts[parts.length - 1] };
}

export async function adminCampaignContactTimeline(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const email = normalEmail(req.query.email);
  if (!email) return res.status(400).json({ success: false, message: 'Choose a contact.' });
  const [enrollment, events, deliveries, prospect, inquiry, payments] = await Promise.all([
    EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email }).select('email first_name status step_index variant next_send_at clicked createdAt user_id').lean(),
    CampaignEvent.find({ campaign_id: campaign.key, email }).select('step_id variant kind occurred_at createdAt detail').lean(),
    EmailDelivery.find({ source: 'campaign', recipient: email, idempotency_key: { $regex: `^campaign:${campaign.key}:` } }).select('idempotency_key status last_error createdAt updatedAt').lean(),
    ProspectContact.findOne({ email }).select('first_name last_name').lean(),
    EnterpriseInquiry.findOne({ email }).select('full_name').lean(),
    SubscriptionPayment.find({ campaign_id: campaign.key }).select('user_id amount_cents billing_period paid_at createdAt').lean(),
  ]);
  if (!enrollment) return res.status(404).json({ success: false, message: 'Contact not found in this campaign.' });
  const steps = stepsFor(campaign);
  const dayOf = (stepId) => {
    const step = steps.find((item) => item.id === stepId);
    return step ? step.day + 1 : null;
  };
  const sends = new Map();
  const ensure = (stepId, variant) => {
    const key = `${stepId}|${variant || 'a'}`;
    if (!sends.has(key)) sends.set(key, { step_id: stepId, variant: variant || 'a', day: dayOf(stepId), events: [] });
    return sends.get(key);
  };
  for (const row of deliveries) {
    const parts = parseDeliveryKey(row.idempotency_key);
    if (!parts) continue;
    const send = ensure(parts.step_id, parts.variant);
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
    const send = ensure(row.step_id, row.variant);
    if (row.kind === 'queued') send.queued_at = send.queued_at || at;
    if (row.kind === 'sent') send.sent_at = send.sent_at || at;
    if (row.kind === 'failed') send.error = send.error || row.detail || '';
    send.events.push({ kind: row.kind, at });
  }
  const user = enrollment.user_id ? { _id: enrollment.user_id } : await User.findOne({ email }).select('_id').lean();
  const paid = user ? payments.filter((row) => String(row.user_id || '') === String(user._id)) : [];
  const timeline = [];
  for (const send of sends.values()) {
    const base = { step_id: send.step_id, day: send.day, variant: send.variant };
    if (send.queued_at) timeline.push({ ...base, kind: 'queued', at: send.queued_at });
    if (send.sent_at) timeline.push({ ...base, kind: 'sent', at: send.sent_at });
    if (send.error && !send.sent_at) timeline.push({ ...base, kind: 'failed', at: send.queued_at || null, detail: String(send.error).slice(0, 200) });
    for (const event of send.events) {
      if (['delivered', 'opened', 'clicked', 'bounced', 'complained'].includes(event.kind)) timeline.push({ ...base, kind: event.kind, at: event.at });
    }
  }
  for (const row of other) timeline.push({ kind: row.kind, at: row.at });
  for (const row of paid) timeline.push({ kind: 'paid', at: row.paid_at || row.createdAt, amount_cents: row.amount_cents, billing_period: row.billing_period });
  timeline.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  const prospectName = prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '';
  const step = steps[enrollment.step_index];
  return res.json({
    success: true,
    data: {
      contact: {
        email,
        name: prospectName || inquiry?.full_name || enrollment.first_name || '',
        status: enrollment.status,
        step_day: step ? step.day + 1 : null,
        variant: enrollment.variant,
        joined_at: enrollment.createdAt,
        next_send_at: enrollment.status === 'active' ? enrollment.next_send_at : null,
        signed_up: Boolean(user),
      },
      timeline,
    },
  });
}
