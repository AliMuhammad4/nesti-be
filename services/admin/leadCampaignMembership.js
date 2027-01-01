import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import CampaignRenewalState from '../../models/CampaignRenewalState.js';
import CampaignLifecycleHold from '../../models/CampaignLifecycleHold.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import { resolveCampaign, stepsFor } from '../campaign/campaignCatalog.js';

const DAY = 24 * 60 * 60 * 1000;
const PAID = ['active', 'trialing', 'past_due'];
const ROLE_KEYS = ['realtors', 'mortgage_brokers', 'lawyers', 'clients'];
const ROLE_NAMES = { realtors: 'Agents campaign', mortgage_brokers: 'Brokers campaign', lawyers: 'Lawyers campaign', clients: 'Clients campaign' };
const LIFECYCLE_NAMES = {
  trial_sequence: 'Free trial conversion',
  subscription_renewal: 'Subscription renewal',
  free_profile: 'Free profile conversion',
  paid_onboarding: 'Paid onboarding',
  weekly_marketing: 'Weekly & founder emails',
  behavioral_automation: 'Behavioral automation',
  checkout_recovery: 'Checkout recovery',
  click_followup: 'Click follow-up',
  inactive_recovery: 'Re-engagement',
};
const TRIAL_STEPS = { day0: 'Day 0', start: 'Day 0', day1: 'Day 1', day2: 'Day 2', day3: 'Day 3', ending: 'Trial ending reminder', ended: 'Trial ended' };
const PROFILE_STEPS = { now: 'Day 0', day2: 'Day 2', day4: 'Day 4', day7: 'Day 7', day10: 'Day 10', day14: 'Day 14', day21: 'Day 21', day30: 'Day 30' };
const PAID_STEPS = { now: 'Welcome', day3: 'Day 3', day7: 'Day 7' };
const RENEWAL_STEPS = {
  '7d': 'Renewal reminder (7 days)',
  '1d': 'Renewal reminder (1 day)',
  trialwb: 'Trial win-back (3 days)',
  expired: 'Membership expired',
  winback: 'Cancellation win-back (14 days)',
  pastdue: 'Payment past due recovery',
  past_due: 'Payment past due recovery',
};
const WEEKDAYS = { monday: 'Monday email', tuesday: 'Tuesday email', wednesday: 'Wednesday email', thursday: 'Thursday email', friday: 'Friday email', founder: 'Monthly founder email' };

function text(value) {
  return String(value || '').trim();
}

function time(value) {
  const t = value ? new Date(value).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

function rx(address) {
  return new RegExp('^\\s*' + address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
}

import { loadWeeklySchedule, zonedParts } from '../campaign/weeklySchedule.js';

function zonedTimeToUtc(year, month, day, hour, minute, timeZone) {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wanted;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), timeZone);
    guess += wanted - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  return new Date(guess);
}

async function nextWeeklySlotAt(now) {
  const schedule = await loadWeeklySchedule();
  if (!schedule?.enabled) return null;
  let best = null;
  for (const slot of schedule.slots || []) {
    if (!slot.enabled) continue;
    for (let add = 0; add <= 7; add++) {
      const p = zonedParts(new Date(now + add * DAY), slot.timezone);
      if (p.weekday !== slot.weekday) continue;
      const at = zonedTimeToUtc(p.year, p.month, p.day, slot.hour, slot.minute || 0, slot.timezone);
      if (at.getTime() > now && (!best || at < best)) best = at;
      break;
    }
  }
  return best;
}

function queuedGroup(delivery) {
  const key = text(delivery.idempotency_key);
  if (key.startsWith('campaign:')) return key.split(':')[1] || '';
  return lifecycleOf(delivery)?.group || '';
}

export async function leadAccountFacts(row) {
  const email = text(row?.email).toLowerCase();
  let user = row?.user_id ? await User.findById(row.user_id).select('_id email role createdAt client_trial_ends_at').lean() : null;
  if (!user && email) user = await User.findOne({ email }).collation({ locale: 'en', strength: 2 }).select('_id email role createdAt client_trial_ends_at').lean();
  if (!user) return { user: null, paid: false, trialOpen: false, trialEnded: false, payments: 0 };
  const now = Date.now();
  const [pro, client, payments] = await Promise.all([
    Subscription.findOne({ user_id: user._id }).sort({ updatedAt: -1 }).select('status trial_end').lean(),
    ClientSubscription.findOne({ user_id: user._id }).sort({ updatedAt: -1 }).select('status').lean(),
    SubscriptionPayment.countDocuments({ user_id: user._id, amount_cents: { $gt: 0 }, purchase_type: { $ne: 'storefront_template' } }),
  ]);
  const paid = PAID.includes(String(pro?.status || '')) || PAID.includes(String(client?.status || ''));
  const trialOpen = !paid && ((pro?.status === 'free_trial' && time(pro.trial_end) > now) || (user.role === 'client' && time(user.client_trial_ends_at) > now));
  const trialEnded = !paid && !trialOpen && Boolean(pro?.trial_end || (user.role === 'client' && user.client_trial_ends_at));
  return { user, paid, trialOpen, trialEnded, payments, proStatus: String(pro?.status || ''), clientStatus: String(client?.status || '') };
}

function roleReason(enrollment, facts) {
  const reason = text(enrollment.stop_reason);
  if (enrollment.status === 'completed') return 'Completed all steps of this campaign.';
  if (enrollment.status !== 'stopped') return '';
  if (reason === 'paid') {
    if (facts.paid || facts.payments > 0) return 'Stopped because this contact is on a paid plan.';
    return facts.user ? 'Stopped because this contact signed up.' : 'Stopped.';
  }
  if (reason === 'signed_up') return 'Stopped because this contact signed up.';
  if (reason === 'suppressed') return 'Stopped because this contact unsubscribed, bounced or reported spam.';
  if (reason === 'opted_out') return 'Stopped because this contact unsubscribed.';
  if (reason === 'sales') return 'Stopped because this contact was moved to sales.';
  if (reason === 'campaign_ended') return 'Stopped because the campaign ended.';
  if (reason === 'bounced' || reason === 'delivery_failed') return 'Stopped because the emails could not be delivered.';
  if (reason === 'no_consent') return 'Stopped because there is no current consent for campaign emails.';
  if (reason === 'admin_stopped' || enrollment.stopped_by_admin) return 'Stopped by an admin.';
  if (!reason) return 'Stopped.';
  return 'Stopped: ' + reason.replaceAll('_', ' ') + '.';
}

function lifecycleOf(delivery) {
  const key = text(delivery.idempotency_key);
  const parts = key.split(':');
  const source = text(delivery.source);
  if (source === 'trial_ending' || source === 'trial_ended' || key.startsWith('trial-')) {
    const step = source === 'trial_ended' || key.startsWith('trial-ended-') ? 'ended' : source === 'trial_ending' ? 'ending' : (key.split('-')[2] || '');
    return { group: 'trial_sequence', step: TRIAL_STEPS[step] || step };
  }
  if (key.startsWith('onboarding:')) return { group: 'free_profile', step: PROFILE_STEPS[parts[2]] || parts[2] || '' };
  if (key.startsWith('paid-onboarding:')) return { group: 'paid_onboarding', step: PAID_STEPS[parts[2]] || parts[2] || '' };
  if (key.startsWith('renewal:')) {
    const raw = parts[1] || '';
    return { group: 'subscription_renewal', step: RENEWAL_STEPS[raw] || (raw.includes('upgrade') ? 'Upgrade offer' : raw.replaceAll('_', ' ')) };
  }
  if (key.startsWith('weekly:')) return { group: 'weekly_marketing', step: WEEKDAYS[parts[1]] || text(parts[1]).replaceAll('_', ' ') };
  if (key.startsWith('behavior')) return { group: 'behavioral_automation', step: text(parts[1]).replaceAll('_', ' ') };
  if (key.startsWith('checkout-recovery')) return { group: 'checkout_recovery', step: text(parts[2] || parts[1]).replaceAll('_', ' ') };
  if (key.startsWith('click-followup')) return { group: 'click_followup', step: 'Follow-up after a click' };
  if (key.startsWith('inactive')) return { group: 'inactive_recovery', step: text(parts[1]).replaceAll('_', ' ') };
  return null;
}

function renewalStepLabel(step) {
  const map = {
    trial_winback: 'Trial win-back (3 days)',
    renewal_upcoming_7d: 'Renewal reminder (7 days)',
    renewal_upcoming_1d: 'Renewal reminder (1 day)',
    renewal_past_due: 'Payment past due recovery',
    renewal_expired: 'Membership expired',
    cancellation_feedback: 'Cancellation feedback',
    cancellation_winback: 'Cancellation win-back (14 days)',
  };
  if (map[step]) return map[step];
  if (text(step).includes('upgrade')) return 'Upgrade offer';
  return text(step).replaceAll('_', ' ');
}

export async function loadLeadCampaignMemberships(row, facts) {
  const email = text(row?.email).toLowerCase();
  if (!email) return [];
  const address = text(facts?.user?.email || email).toLowerCase();
  const filter = rx(address);
  const [enrollments, deliveries, renewal, holds] = await Promise.all([
    EmailCampaignEnrollment.find({ email: filter }).select('campaign_key role status step_index variant held stop_reason stopped_by_admin next_send_at createdAt updatedAt').sort({ createdAt: -1 }).lean(),
    EmailDelivery.find({ recipient: filter, source: { $in: ['campaign', 'campaign_journey', 'trial_ending', 'trial_ended'] } }).select('idempotency_key source subject status sent_at createdAt next_attempt_at').sort({ createdAt: -1 }).limit(200).lean(),
    facts?.user ? CampaignRenewalState.findOne({ user_id: facts.user._id }).select('current_stage last_step last_status hold transitioned_at updatedAt').lean() : null,
    CampaignLifecycleHold.find({ $or: [{ email: filter }, ...(facts?.user ? [{ user_id: facts.user._id }] : [])] }).select('campaign_key hold hold_at').lean(),
  ]);
  const now = Date.now();
  const items = [];
  for (const e of enrollments) {
    const key = text(e.campaign_key);
    const campaign = await resolveCampaign(key).catch(() => null);
    const total = campaign ? stepsFor(campaign).length : 0;
    const step = e.status === 'completed' && total ? total : Number(e.step_index || 0) + 1;
    const open = ['active', 'paused'].includes(e.status);
    const last = deliveries.find((d) => d.status !== 'queued' && text(d.idempotency_key).startsWith('campaign:' + key + ':')) || null;
    const queuedRole = open ? deliveries.find((d) => d.status === 'queued' && text(d.idempotency_key).startsWith('campaign:' + key + ':')) : null;
    items.push({
      id: 'role-' + key,
      kind: 'role',
      campaign_key: key,
      campaign_name: ROLE_NAMES[key] || key.replaceAll('_', ' '),
      role: text(e.role),
      status: text(e.status) || 'active',
      status_label: e.status === 'paused' ? (e.held ? 'Paused' : 'Paused') : e.status === 'active' ? 'Active' : e.status === 'completed' ? 'Completed' : 'Stopped',
      current: open,
      step_number: step,
      step_count: total,
      step_label: 'Step ' + step + (total ? ' of ' + total : ''),
      variant: text(e.variant),
      enrolled_at: e.createdAt || null,
      next_send_at: e.status === 'active' ? (queuedRole?.next_attempt_at || e.next_send_at || null) : null,
      last_email: last ? { subject: text(last.subject), status: text(last.status), sent_at: last.sent_at || last.createdAt || null } : null,
      reason_text: roleReason(e, facts || {}),
      can_control: ROLE_KEYS.includes(key),
      held: Boolean(e.held),
    });
  }
  if (!facts?.user) return items;
  const groups = new Map();
  for (const d of deliveries) {
    const info = lifecycleOf(d);
    if (!info) continue;
    if (d.status === 'queued') continue;
    if (!groups.has(info.group)) groups.set(info.group, { first: d, last: d, step: info.step, count: 0 });
    const g = groups.get(info.group);
    g.first = d;
    g.count += 1;
  }
  const holdBy = new Map(holds.map((h) => [text(h.campaign_key), h]));
  const addLifecycle = (group, extra = {}) => {
    const g = groups.get(group) || null;
    const hold = holdBy.get(group);
    let status = extra.status || 'active';
    let label = extra.status_label || 'Active';
    if (hold?.hold === 'paused') { status = 'paused'; label = 'Paused'; }
    if (hold?.hold === 'stopped') { status = 'stopped'; label = 'Stopped'; }
    const current = ['active', 'paused'].includes(status);
    items.push({
      id: 'lifecycle-' + group,
      kind: 'lifecycle',
      campaign_key: group,
      campaign_name: LIFECYCLE_NAMES[group] || group.replaceAll('_', ' '),
      role: '',
      status,
      status_label: label,
      current,
      step_number: g ? g.count : 0,
      step_count: 0,
      step_label: extra.step_label || (g ? g.step : '') || 'No email sent yet',
      variant: '',
      enrolled_at: g ? (g.first.createdAt || null) : (extra.since || null),
      next_send_at: null,
      last_email: g ? { subject: text(g.last.subject), status: text(g.last.status), sent_at: g.last.sent_at || g.last.createdAt || null } : null,
      reason_text: hold?.hold === 'stopped' ? 'Stopped by an admin.' : (extra.reason_text || ''),
      can_control: false,
      emails_sent: g ? g.count : 0,
    });
  };
  const trialEnd = facts.user.role === 'client' ? facts.user.client_trial_ends_at : null;
  if (groups.has('trial_sequence') || facts.trialOpen) {
    if (facts.trialOpen) addLifecycle('trial_sequence', { status: 'active', status_label: 'Active', reason_text: '' });
    else if (facts.paid) addLifecycle('trial_sequence', { status: 'completed', status_label: 'Completed', reason_text: 'Finished because this contact moved to a paid plan.' });
    else addLifecycle('trial_sequence', { status: 'completed', status_label: 'Completed', reason_text: 'Finished because the free trial ended.' });
  }
  const renewalGroup = groups.get('subscription_renewal');
  if (renewal || renewalGroup) {
    const stage = text(renewal?.current_stage);
    const lastStep = text(renewal?.last_step);
    if (facts.paid) {
      addLifecycle('subscription_renewal', { status: 'active', status_label: 'Active', step_label: renewalGroup ? renewalGroup.step : (lastStep ? renewalStepLabel(lastStep) : 'No renewal email sent yet') });
    } else if (facts.trialEnded || facts.trialOpen) {
      const stepLabel = renewalGroup ? renewalGroup.step : (lastStep ? renewalStepLabel(lastStep) : '');
      if (renewalGroup || lastStep === 'trial_winback') {
        addLifecycle('subscription_renewal', { status: 'completed', status_label: 'Completed', step_label: stepLabel, reason_text: 'The trial win-back step is done.' });
      } else if (stage === 'canceled') {
        addLifecycle('subscription_renewal', { status: 'stopped', status_label: 'Not enrolled', step_label: 'No win-back email', reason_text: 'This trial ended before win-back tracking started, so no win-back email is scheduled.' });
      } else {
        addLifecycle('subscription_renewal', { status: 'active', status_label: 'Active', step_label: stepLabel || 'Trial win-back (3 days)' });
      }
    } else {
      addLifecycle('subscription_renewal', { status: 'stopped', status_label: 'Not active', reason_text: '' });
    }
  }
  if (groups.has('free_profile')) {
    const age = now - time(facts.user.createdAt);
    addLifecycle('free_profile', age > 35 * DAY || facts.paid ? { status: 'completed', status_label: 'Completed', reason_text: facts.paid ? 'Finished because this contact moved to a paid plan.' : 'Finished because the onboarding window ended.' } : {});
  } else if (!facts.paid && !facts.trialOpen && now - time(facts.user.createdAt) <= 35 * DAY) {
    addLifecycle('free_profile', { status: 'active', status_label: 'Active', step_label: 'No email sent yet' });
  }
  if (groups.has('paid_onboarding')) addLifecycle('paid_onboarding', { status: 'completed', status_label: 'Completed', reason_text: 'The paid onboarding emails are done.' });
  if (groups.has('weekly_marketing')) addLifecycle('weekly_marketing', { status: 'active', status_label: 'Active' });
  for (const group of ['behavioral_automation', 'checkout_recovery', 'click_followup', 'inactive_recovery']) {
    if (groups.has(group)) addLifecycle(group, { status: 'completed', status_label: 'Completed', reason_text: '' });
  }
  const queued = deliveries.filter((d) => d.status === 'queued');
  for (const item of items) {
    if (item.kind !== 'lifecycle' || item.status !== 'active') continue;
    const waiting = queued.find((d) => queuedGroup(d) === item.campaign_key);
    if (waiting) item.next_send_at = waiting.next_attempt_at || waiting.createdAt || null;
    else if (item.campaign_key === 'weekly_marketing') item.next_send_at = await nextWeeklySlotAt(now).catch(() => null);
  }
  return items.sort((a, b) => Number(b.current) - Number(a.current));
}

export function deriveLeadStageLabel({ row, facts, clicked, emailed, campaignFinished }) {
  if (row?.close_outcome === 'lost') return { key: 'closed', label: 'Need more nurture' };
  if (facts?.paid || row?.close_outcome === 'won') return { key: 'paid', label: 'Joined · Paid plan' };
  if (facts?.user) {
    if (facts.trialOpen) return { key: 'trial', label: 'Signed up · Free trial' };
    if (facts.trialEnded) return { key: 'trial_ended', label: 'Signed up · Trial ended' };
    return { key: 'signed_up', label: 'Signed up' };
  }
  if (campaignFinished) return { key: 'campaign_finished', label: 'Campaign finished' };
  if (row?.call_queue?.last_called_at || Number(row?.call_queue?.call_attempts || 0) > 0 || text(row?.voice_outcome)) return { key: 'called', label: 'Called' };
  if (clicked) return { key: 'engaged', label: 'Engaged' };
  if (emailed || row?.status === 'contacted') return { key: 'contacted', label: 'Contacted' };
  return { key: 'new', label: 'To call' };
}
