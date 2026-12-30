import mongoose from 'mongoose';
import User from '../../../models/User.js';
import Subscription from '../../../models/Subscription.js';
import ClientSubscription from '../../../models/ClientSubscription.js';
import ProspectContact from '../../../models/ProspectContact.js';
import NewsletterSubscriber from '../../../models/NewsletterSubscriber.js';
import ProfessionalProfile from '../../../models/ProfessionalProfile.js';
import ClientProfile from '../../../models/ClientProfile.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignEvent from '../../../models/CampaignEvent.js';
import EmailSuppression from '../../../models/EmailSuppression.js';
import CampaignLifecycleHold from '../../../models/CampaignLifecycleHold.js';
import CheckoutIntent from '../../../models/CheckoutIntent.js';
import EmailCampaignEnrollment from '../../../models/EmailCampaignEnrollment.js';
import EmailPreference from '../../../models/EmailPreference.js';
import EnterpriseInquiry from '../../../models/EnterpriseInquiry.js';
import { consentIsCurrent } from '../campaignCore.js';
import { OPEN_ENROLLMENT, PAID_STATUSES, loadFrequencyConfig } from '../campaignEligibility.js';
import { loadContactIdentities, personRoleLabel } from '../contactIdentity.js';
import { lifecycleSendNote, loadSendStatus } from '../campaignSendStatus.js';
import { isUserSuspendedOrBlocked } from '../renewal/renewalAccountGuard.js';
import { qualifyBehavioralUsers } from '../behavioralQualify.js';
import { lifecycleStepDays, lifecycleStepsFor } from '../lifecycleTemplates.js';
import {
  LIFECYCLE_ADMIN_NAMES,
  lifecycleDeliveryFilter,
  lifecycleEventCampaignIds,
  lifecycleStepFromKey,
  lifecycleStepLabel,
  lifecycleGroupForDelivery,
} from './lifecycleControl.js';
import { clearCampaignStatsCache } from '../campaignStats.js';

const DAY = 24 * 60 * 60 * 1000;
const TRIAL_TAIL_MS = 3 * DAY;
const PREFERENCE_BY_KEY = { trial_sequence: ['behavioral'], free_profile: ['behavioral'], weekly_marketing: ['weekly'], behavioral_automation: ['behavioral', 'promotional'] };
const ROLE_LABELS = { agent: 'Agent', realtor: 'Agent', mortgage_broker: 'Broker', lawyer: 'Lawyer', client: 'Client' };

const SNAPSHOT_MS = 15 * 1000;
const snapshots = new Map();
const ROLE_CAMPAIGN_LABELS = { realtors: 'Agents campaign', mortgage_brokers: 'Brokers campaign', lawyers: 'Lawyers campaign', clients: 'Clients campaign' };
const CAMPAIGN_SOURCES = ['campaign', 'campaign_journey', 'trial_ending', 'trial_ended'];

export function clearLifecycleSnapshots() {
  snapshots.clear();
  clearCampaignStatsCache();
}

function snapshot(id, load) {
  const held = snapshots.get(id);
  if (held && Date.now() - held.at < SNAPSHOT_MS) return held.value;
  const value = load();
  // The age starts when the load finishes, so a slow load is shared instead of started twice.
  const entry = { at: Infinity, value };
  snapshots.set(id, entry);
  value.then(() => {
    entry.at = Date.now();
  }, () => {
    if (snapshots.get(id) === entry) snapshots.delete(id);
  });
  return value;
}

function otherCampaignName(idempotencyKey) {
  const value = String(idempotencyKey || '');
  const group = lifecycleGroupForDelivery(value);
  if (group) return LIFECYCLE_ADMIN_NAMES[group];
  if (value.startsWith('renewal:')) return 'Subscription renewal';
  return (value.startsWith('campaign:') && ROLE_CAMPAIGN_LABELS[value.split(':')[1]]) || 'Other campaign';
}

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

function escape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fullName(user) {
  return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
}

function roleLabel(role) {
  return personRoleLabel(role) || ROLE_LABELS[role] || (role ? String(role).replaceAll('_', ' ') : 'Member');
}

async function paidUserIds(ids) {
  if (!ids.length) return new Set();
  const [pro, client] = await Promise.all([
    Subscription.find({ user_id: { $in: ids }, status: { $in: PAID_STATUSES } }).select('user_id').lean(),
    ClientSubscription.find({ user_id: { $in: ids }, status: { $in: PAID_STATUSES } }).select('user_id').lean(),
  ]);
  return new Set([...pro, ...client].map((row) => String(row.user_id)));
}

function timeOf(value) {
  return new Date(value || 0).getTime();
}

function sentByEmail(key) {
  return snapshot(`sent:${key}`, () => loadSent(key));
}

export function prefetchLifecycleSent(key) {
  return sentByEmail(key);
}

async function loadSent(key, email = '') {
  const stored = await EmailDelivery.find({ ...lifecycleDeliveryFilter(key), ...(email ? { recipient: email } : {}) })
    .select('recipient subject status idempotency_key provider_message_id createdAt updatedAt settled_at last_error')
    .sort({ createdAt: -1 })
    .limit(20000)
    .batchSize(5000)
    .lean();
  const keys = stored.map((d) => String(d.idempotency_key || '')).filter(Boolean);
  const messageIds = stored.map((d) => String(d.provider_message_id || '')).filter(Boolean);
  const ids = lifecycleEventCampaignIds(key);
  const eventSelect = 'campaign_id step_id email kind occurred_at createdAt detail message_id';
  const [campaignEvents, detailEvents, messageEvents] = await Promise.all([
    ids.length ? CampaignEvent.find({ campaign_id: { $in: ids }, ...(email ? { email } : {}) }).select(eventSelect).batchSize(5000).lean() : [],
    keys.length ? CampaignEvent.find({ detail: { $in: keys } }).select(eventSelect).batchSize(5000).lean() : [],
    messageIds.length ? CampaignEvent.find({ message_id: { $in: messageIds } }).select(eventSelect).batchSize(5000).lean() : [],
  ]);
  const eventById = new Map();
  for (const ev of [...campaignEvents, ...detailEvents, ...messageEvents]) eventById.set(String(ev._id), ev);
  const events = [...eventById.values()];
  const known = new Set(keys);
  const deliveries = [...stored];
  for (const ev of events) {
    const detail = String(ev.detail || '');
    if (ev.kind !== 'sent' || !detail || known.has(detail) || lifecycleGroupForDelivery(detail) !== key) continue;
    known.add(detail);
    deliveries.push({
      _id: ev._id,
      idempotency_key: detail,
      recipient: ev.email,
      subject: '',
      status: 'sent',
      provider_message_id: ev.message_id,
      createdAt: ev.createdAt,
      settled_at: ev.occurred_at || ev.createdAt,
    });
  }
  deliveries.sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
  const eventStepByKey = new Map();
  for (const ev of events) {
    const detail = String(ev.detail || '');
    if (ev.kind !== 'queued' || !detail || !ev.step_id || eventStepByKey.has(detail)) continue;
    if (key !== 'weekly_marketing') eventStepByKey.set(detail, ev.step_id);
    else if (ev.campaign_id === 'weekly_founder') eventStepByKey.set(detail, 'monthly_founder');
    else if (/^w\d_/.test(ev.step_id)) eventStepByKey.set(detail, ev.step_id);
  }
  const stepOf = (idem) => lifecycleStepFromKey(key, idem, eventStepByKey.get(idem) || '');
  const keyByMessage = new Map(deliveries.filter((d) => d.provider_message_id).map((d) => [String(d.provider_message_id), String(d.idempotency_key || '')]));
  const deliveriesByEmail = new Map();
  for (const d of deliveries) {
    const email = normal(d.recipient);
    const list = deliveriesByEmail.get(email) || [];
    list.push(d);
    deliveriesByEmail.set(email, list);
  }
  const engagementByKey = new Map();
  for (const ev of events) {
    if (!['delivered', 'opened', 'clicked'].includes(ev.kind)) continue;
    const at = ev.occurred_at || ev.createdAt;
    const detail = String(ev.detail || '');
    let idem = known.has(detail) ? detail : keyByMessage.get(String(ev.message_id || '')) || '';
    if (!idem && ev.kind === 'clicked' && ids.includes(ev.campaign_id)) {
      const earlier = (deliveriesByEmail.get(normal(ev.email)) || []).filter((d) => timeOf(d.createdAt) <= timeOf(at));
      const match = earlier.find((d) => stepOf(String(d.idempotency_key || '')) === ev.step_id) || earlier[0];
      idem = String(match?.idempotency_key || '');
    }
    if (!idem) continue;
    const bucket = engagementByKey.get(idem) || {};
    if (!bucket[ev.kind] || timeOf(at) < timeOf(bucket[ev.kind])) bucket[ev.kind] = at;
    engagementByKey.set(idem, bucket);
  }
  const rows = deliveries.map((d) => {
    const idem = String(d.idempotency_key || '');
    const stepId = stepOf(idem);
    const eng = engagementByKey.get(idem) || {};
    let status = d.status;
    if (status === 'sent' && eng.clicked) status = 'clicked';
    else if (status === 'sent' && eng.opened) status = 'opened';
    else if (status === 'sent' && eng.delivered) status = 'delivered';
    return {
      id: String(d._id),
      idempotency_key: idem,
      email: normal(d.recipient),
      subject: String(d.subject || lifecycleStepsFor(key).find((step) => step.id === stepId)?.subject || ''),
      step_id: stepId,
      step: lifecycleStepLabel(key, stepId),
      delivery_status: d.status,
      status,
      sent_at: d.status === 'sent' ? (d.settled_at || d.updatedAt || d.createdAt) : null,
      delivered_at: eng.delivered || null,
      opened_at: eng.opened || null,
      clicked_at: eng.clicked || null,
      created_at: d.createdAt,
      error: ['failed', 'uncertain', 'queued', 'sending'].includes(d.status) ? String(d.last_error || '').slice(0, 220) : '',
    };
  });
  const byEmail = new Map();
  for (const row of rows) {
    if (!row.email) continue;
    const list = byEmail.get(row.email) || [];
    list.push(row);
    byEmail.set(row.email, list);
  }
  return { rows, byEmail };
}

function contactFromUser(user, source) {
  return {
    contact_key: String(user._id),
    user_id: String(user._id),
    email: normal(user.email),
    name: fullName(user),
    role: user.role || '',
    source,
    suspended: isUserSuspendedOrBlocked(user),
    profile_image: user.profile_image || '',
    created_at: user.createdAt || null,
    last_login_at: user.last_login_at || null,
    phone: user.phone || '',
  };
}


function behavioralQualifiedUsers(now, only = null) {
  return qualifyBehavioralUsers(now, only);
}

async function audienceFor(key, now, only = null) {
  const onlyId = only ? only.userId || null : null;
  const userFilter = only ? { _id: onlyId } : {};
  const ownerFilter = only ? { user_id: onlyId } : {};
  const emailFilter = only ? { email: only.email } : {};
  const map = new Map();
  const add = (contact) => {
    if (!contact.email || contact.suspended) return;
    if (!map.has(contact.email)) map.set(contact.email, contact);
  };
  const userSelect = 'email first_name last_name phone role is_active suspended_at status profile_image createdAt last_login_at client_trial_started_at client_trial_ends_at';
  if (key === 'trial_sequence') {
    // Some client trials are stored on Subscription, the same way as professional trials.
    const [subs, clients] = await Promise.all([
      Subscription.find({ ...ownerFilter, status: { $in: ['free_trial', 'expired', ...PAID_STATUSES] }, trial_end: { $ne: null } }).select('user_id status trial_start trial_end createdAt').lean(),
      User.find({ ...userFilter, role: 'client', client_trial_ends_at: { $ne: null } }).select(userSelect).lean(),
    ]);
    const subIds = new Set(subs.map((s) => String(s.user_id)));
    const users = subIds.size
      ? await User.find({ _id: { $in: [...subIds] }, role: { $ne: 'admin' }, ...(only ? userFilter : {}) }).select(userSelect).lean()
      : [];
    const subByUser = new Map(subs.map((s) => [String(s.user_id), s]));
    for (const user of users) {
      const sub = subByUser.get(String(user._id));
      const end = sub?.trial_end ? new Date(sub.trial_end).getTime() : null;
      add({
        ...contactFromUser(user, 'account'),
        trial_status: sub?.status === 'expired' || (end && end <= now.getTime()) ? 'trial_ended' : 'trial_active',
        trial_start: sub?.trial_start || sub?.createdAt || null,
        trial_end: sub?.trial_end || null,
      });
    }
    for (const user of clients) {
      if (map.has(normal(user.email))) continue;
      const end = new Date(user.client_trial_ends_at).getTime();
      add({
        ...contactFromUser(user, 'account'),
        trial_status: end <= now.getTime() ? 'trial_ended' : 'trial_active',
        trial_start: user.client_trial_started_at || null,
        trial_end: user.client_trial_ends_at || null,
      });
    }
    const ids = [...map.values()].map((c) => c.user_id);
    const paid = await paidUserIds(ids);
    for (const contact of map.values()) {
      if (paid.has(contact.user_id)) contact.trial_status = 'converted';
    }
    return map;
  }
  if (key === 'free_profile') {
    const [users, trialSubs] = await Promise.all([
      only ? User.find({ ...userFilter, role: { $ne: 'admin' } }).select(userSelect).lean() : studioUsers(userSelect),
      Subscription.find({ ...ownerFilter, status: 'free_trial', trial_end: { $gt: now } }).select('user_id').lean(),
    ]);
    const paid = await paidUserIds(users.map((u) => u._id));
    const trialIds = new Set(trialSubs.map((s) => String(s.user_id)));
    for (const user of users) {
      const id = String(user._id);
      const clientTrialOpen = user.role === 'client' && user.client_trial_ends_at && new Date(user.client_trial_ends_at).getTime() > now.getTime();
      const age = Math.floor((now.getTime() - new Date(user.createdAt || now).getTime()) / DAY);
      add({
        ...contactFromUser(user, 'account'),
        account_age_days: age,
        in_window: age <= 35 && !paid.has(id) && !trialIds.has(id) && !clientTrialOpen,
        client_trial_ends_at: user.client_trial_ends_at || null,
        trial_status: paid.has(id) ? 'converted' : trialIds.has(id) || clientTrialOpen ? 'trial_active' : '',
      });
    }
    return map;
  }
  if (key === 'weekly_marketing') {
    const [users, prospects, subscribers] = await Promise.all([
      only
        ? User.find({ ...userFilter, is_active: { $ne: false }, role: { $ne: 'admin' }, email: { $nin: ['', null] } }).select(userSelect).lean()
        : studioUsers(userSelect).then((rows) => rows.filter((user) => user.is_active !== false && user.email)),
      ProspectContact.find({ ...emailFilter, consent_basis: { $in: ['express', 'implied', 'account'] } }).lean(),
      NewsletterSubscriber.find({ ...emailFilter, unsubscribed_at: null, consent: { $ne: false } }).lean(),
    ]);
    for (const user of users) add(contactFromUser(user, 'account'));
    const extra = [
      ...prospects.filter((row) => consentIsCurrent(row)).map((row) => ({ email: normal(row.email), name: [row.first_name, row.last_name].filter(Boolean).join(' ').trim(), phone: row.phone || '', role: row.role || '', source: 'prospect' })),
      ...subscribers.map((row) => ({ email: normal(row.email), name: '', phone: '', role: '', source: 'newsletter' })),
    ].filter((row) => row.email && !map.has(row.email));
    const accounts = extra.length ? await User.find({ email: { $in: extra.map((row) => row.email) }, role: { $ne: 'admin' } }).select(userSelect).lean() : [];
    const accountByEmail = new Map(accounts.map((u) => [normal(u.email), u]));
    for (const row of extra) {
      const account = accountByEmail.get(row.email);
      if (account) add(contactFromUser(account, 'account'));
      else add({ contact_key: row.email, user_id: '', email: row.email, name: row.name, role: row.role, source: row.source, suspended: false, profile_image: '', created_at: null, last_login_at: null, phone: row.phone || '' });
    }
    return map;
  }
  if (key === 'behavioral_automation') {
    const qualified = await behavioralQualifiedUsers(now, only);
    for (const item of qualified.values()) add(contactFromUser(item.user, 'account'));
    return map;
  }
  const users = only
    ? await User.find({ ...userFilter, role: { $ne: 'admin' } }).select(userSelect).lean()
    : await studioUsers(userSelect);
  for (const user of users) add(contactFromUser(user, 'account'));
  return map;
}

async function optedOutEmails(key, emails) {
  const categories = PREFERENCE_BY_KEY[key] || [];
  const [preferences, inquiries] = await Promise.all([
    EmailPreference.find({ email: { $in: emails } }).lean(),
    key === 'weekly_marketing' ? EnterpriseInquiry.find({ email: { $in: emails }, email_opted_out: true }).select('email').lean() : [],
  ]);
  const off = preferences.filter((row) => row.unsubscribed_all || (categories.length && categories.every((category) => row[category] === false)));
  return new Set([...off, ...inquiries].map((row) => normal(row.email)));
}

async function waitingNotes(key, contacts, now) {
  const notes = new Map();
  const nowMs = now.getTime();
  const userIds = contacts.map((c) => c.user_id).filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (key === 'trial_sequence') {
    for (const c of contacts) {
      if (c.trial_status === 'converted') notes.set(c.email, 'On a paid plan, trial emails stopped');
      else if (c.trial_end && nowMs > new Date(c.trial_end).getTime() + TRIAL_TAIL_MS) notes.set(c.email, 'Trial email window has closed');
    }
  }
  if (key === 'free_profile') {
    const [steps, trials, checkouts, paidIds] = await Promise.all([
      lifecycleStepDays(key, lifecycleStepsFor(key).map((s) => [s.id, s.day])),
      Subscription.find({ user_id: { $in: userIds }, status: { $in: ['free_trial', 'expired'] }, trial_end: { $gt: new Date(nowMs - TRIAL_TAIL_MS - DAY) } }).select('user_id').lean(),
      CheckoutIntent.find({ user_id: { $in: userIds }, status: 'open' }).select('user_id').lean(),
      paidUserIds(userIds),
    ]);
    const windowDays = Math.max(35, (steps.length ? steps[steps.length - 1][1] : 0) + 5);
    const trialIds = new Set(trials.map((row) => String(row.user_id)));
    const checkoutIds = new Set(checkouts.map((row) => String(row.user_id)));
    for (const c of contacts) {
      if (paidIds.has(c.user_id)) notes.set(c.email, 'On a paid plan, free profile emails stopped');
      else if (c.account_age_days > windowDays) notes.set(c.email, 'Past the onboarding window');
      else if (c.role !== 'client' && trialIds.has(c.user_id)) notes.set(c.email, 'Waiting until 4 days after the trial');
      else if (c.role === 'client' && c.trial_status === 'trial_active') notes.set(c.email, 'Waiting until the trial ends');
      else if (c.role === 'client' && c.client_trial_ends_at && nowMs < new Date(c.client_trial_ends_at).getTime() + TRIAL_TAIL_MS + DAY) notes.set(c.email, 'Waiting until 4 days after the trial');
      else if (checkoutIds.has(c.user_id)) notes.set(c.email, 'Waiting while a checkout is open');
    }
  }
  if (key === 'weekly_marketing') {
    const [cfg, paid] = await Promise.all([loadFrequencyConfig(), paidUserIds(userIds)]);
    if (cfg.overlap_exclusion_enabled) {
      const trialMs = cfg.trial_exclusion_days * DAY;
      const [enrolled, subs, users] = await Promise.all([
        EmailCampaignEnrollment.find({ email: { $in: contacts.map((c) => c.email) }, status: { $in: OPEN_ENROLLMENT } }).select('email campaign_key').lean(),
        trialMs > 0 ? Subscription.find({ user_id: { $in: userIds }, $or: [{ status: 'free_trial', trial_end: { $gt: now } }, { trial_start: { $gte: new Date(nowMs - trialMs) } }] }).select('user_id').lean() : [],
        User.find({ _id: { $in: userIds } }).select('createdAt client_trial_started_at').lean(),
      ]);
      const enrolledBy = new Map(enrolled.map((row) => [normal(row.email), row.campaign_key]));
      const trialIds = new Set(subs.map((row) => String(row.user_id)));
      const userById = new Map(users.map((row) => [String(row._id), row]));
      const within = (value, ms) => ms > 0 && value && nowMs - new Date(value).getTime() <= ms;
      for (const c of contacts) {
        const user = userById.get(c.user_id);
        if (enrolledBy.has(c.email)) notes.set(c.email, lifecycleSendNote('weekly_marketing', c, { open_campaign_key: enrolledBy.get(c.email) }));
        else if (within(user?.createdAt, cfg.onboarding_exclusion_days * DAY)) notes.set(c.email, `Waiting until the account is over ${cfg.onboarding_exclusion_days} days old`);
        else if (trialIds.has(c.user_id) || within(user?.client_trial_started_at, trialMs)) notes.set(c.email, 'Waiting during the trial');
      }
    }
    for (const c of contacts) {
      if (!notes.has(c.email) && paid.has(c.user_id)) notes.set(c.email, 'Paid plan, no Friday emails');
    }
  }
  return notes;
}

function studioUsers(userSelect) {
  return snapshot('users:studio', () => User.find({ role: { $ne: 'admin' } }).select(userSelect).lean().exec());
}

function allContacts(key, now) {
  return snapshot(`contacts:${key}`, async () => (await buildContacts(key, now)).contacts);
}

async function buildContacts(key, now, only = null) {
  const [audience, sent] = await Promise.all([audienceFor(key, now, only), only ? loadSent(key, only.email) : sentByEmail(key)]);
  const missing = [...sent.byEmail.keys()].filter((email) => !audience.has(email));
  if (missing.length) {
    const users = await User.find({ email: { $in: missing } }).select('email first_name last_name phone role is_active suspended_at status profile_image createdAt last_login_at').lean();
    const byEmail = new Map(users.map((u) => [normal(u.email), u]));
    for (const email of missing) {
      const user = byEmail.get(email);
      if (user) audience.set(email, { ...contactFromUser(user, 'history'), history_only: true });
      else audience.set(email, { contact_key: email, user_id: '', email, name: '', role: '', source: 'history', history_only: true, suspended: false, profile_image: '', created_at: null, last_login_at: null, phone: '' });
    }
  }
  const contacts = [...audience.values()];
  for (const contact of contacts) contact.email = normal(contact.email);
  const contactEmails = contacts.map((contact) => contact.email);
  const holdsPromise = CampaignLifecycleHold.find({ campaign_key: key, hold: { $in: ['paused', 'stopped'] } }).select('contact_key email hold hold_at').lean().exec();
  const suppressedPromise = EmailSuppression.find({ email: { $in: contactEmails } }).select('email').lean().exec().catch(() => []);
  const optedOutPromise = optedOutEmails(key, contactEmails);
  for (const pending of [holdsPromise, suppressedPromise, optedOutPromise]) Promise.resolve(pending).catch(() => {});
  const [identities, sendStatuses] = await Promise.all([
    loadContactIdentities(contactEmails),
    loadSendStatus(contactEmails, now),
  ]);
  for (const contact of contacts) {
    const identity = identities.get(contact.email);
    if (!identity) continue;
    if (identity.name) contact.name = identity.name;
    if (identity.phone) contact.phone = identity.phone;
    if (!contact.role && identity.role) contact.role = identity.role;
    contact.email = identity.email || contact.email;
  }
  const [holds, suppressed, optedOut, notes] = await Promise.all([
    holdsPromise,
    suppressedPromise,
    optedOutPromise,
    waitingNotes(key, contacts, now),
  ]);
  const holdByKey = new Map();
  for (const hold of holds) {
    holdByKey.set(String(hold.contact_key), hold);
    if (hold.email) holdByKey.set(normal(hold.email), hold);
  }
  const suppressedSet = new Set(suppressed.map((row) => normal(row.email)));
  let rows = contacts.map((contact) => {
    const history = sent.byEmail.get(contact.email) || [];
    const hold = holdByKey.get(contact.contact_key) || holdByKey.get(contact.email) || null;
    const last = history[0] || null;
    const unsubscribed = suppressedSet.has(contact.email) || optedOut.has(contact.email);
    const sentCount = history.filter((row) => row.delivery_status === 'sent').length;
    let status = 'active';
    if (hold?.hold === 'stopped') status = 'stopped';
    else if (hold?.hold === 'paused') status = 'paused';
    else if (unsubscribed) status = 'unsubscribed';
    else if (contact.suspended) status = 'suspended';
    else if (!sentCount) status = 'not_emailed';
    let note = '';
    const queued = history.find((row) => (row.delivery_status === 'queued' || row.delivery_status === 'sending') && row.error);
    if (status === 'paused') note = 'Waiting because campaign emails are paused for this contact.';
    else if (status === 'active' || status === 'not_emailed') {
      if (contact.history_only) note = 'No longer in this audience';
      else if (queued?.error) note = queued.error;
      else note = notes.get(contact.email) || lifecycleSendNote(key, { status }, sendStatuses.get(contact.email)) || (history.some((row) => row.delivery_status === 'queued' || row.delivery_status === 'sending') ? 'An email is waiting to send' : '') || (!sentCount && history.length ? 'Last email was not sent' : '');
    }
    const sendStatus = sendStatuses.get(contact.email) || null;
    return {
      ...contact,
      role_label: roleLabel(contact.role),
      campaigns: sendStatus?.campaigns || [],
      open_role_campaign: Boolean(sendStatus?.open_campaign_key),
      marketing_week_count: sendStatus?.marketing_week_count || 0,
      marketing_week_cap: sendStatus?.marketing_week_cap || 3,
      hold: hold?.hold || '',
      hold_at: hold?.hold_at || null,
      unsubscribed,
      status,
      status_note: note,
      emails_sent: sentCount,
      emails_total: history.length,
      last_step: last?.step || '',
      last_step_id: last?.step_id || '',
      last_email_at: last ? (last.sent_at || last.created_at) : null,
      last_email_status: last?.status || '',
    };
  });
  return { contacts: rows, sent };
}

const HELD_STATUSES = ['paused', 'stopped', 'unsubscribed', 'suspended'];
const TRIAL_WAIT_NOTES = ['Waiting until 4 days after the trial', 'Waiting until the trial ends', 'Waiting while a checkout is open'];

// Everyone this campaign lists. Ended and converted trials stay visible, so a person
// never disappears from the list the moment their trial ends.
function memberLifecycleRows(key, rows) {
  if (key === 'trial_sequence') {
    return rows.filter((row) => !row.history_only && ['trial_active', 'trial_ended', 'converted'].includes(row.trial_status));
  }
  if (key === 'free_profile') {
    return rows.filter((row) => row.in_window && !row.history_only);
  }
  if (key === 'weekly_marketing') {
    return rows.filter((row) => !row.history_only && !row.open_role_campaign);
  }
  return rows.filter((row) => !row.history_only);
}

// Contacts the campaign is sending to now. The headline count uses this set.
function qualifiedLifecycleRows(key, rows) {
  const members = memberLifecycleRows(key, rows);
  if (key === 'trial_sequence') {
    return members.filter((row) => row.trial_status === 'trial_active' && !HELD_STATUSES.includes(row.status));
  }
  if (key === 'free_profile') {
    return members.filter((row) => !HELD_STATUSES.includes(row.status) && !TRIAL_WAIT_NOTES.includes(row.status_note));
  }
  return members.filter((row) => !['unsubscribed', 'suspended'].includes(row.status));
}

function listedLifecycleRows(key, rows, statusFilter = 'all') {
  if (statusFilter === 'all') return memberLifecycleRows(key, rows);
  if (HELD_STATUSES.includes(statusFilter)) return rows.filter((row) => !row.history_only);
  if (['trial_active', 'trial_ended', 'converted'].includes(statusFilter)) {
    return memberLifecycleRows(key, rows).filter((row) => row.trial_status === statusFilter);
  }
  return qualifiedLifecycleRows(key, rows);
}

function statusCounts(rows) {
  const counts = { all: rows.length, active: 0, not_emailed: 0, paused: 0, stopped: 0, unsubscribed: 0, suspended: 0, trial_active: 0, trial_ended: 0, converted: 0 };
  for (const row of rows) {
    if (row.emails_sent > 0 && row.status === 'active') counts.active += 1;
    if (counts[row.status] != null && row.status !== 'active') counts[row.status] += 1;
    const role = row.role === 'realtor' ? 'agent' : row.role;
    if (role) counts[role] = (counts[role] || 0) + 1;
    if (row.trial_status && counts[row.trial_status] != null) counts[row.trial_status] += 1;
  }
  return counts;
}

function lifecycleListCounts(key, rows) {
  const members = memberLifecycleRows(key, rows);
  const counts = statusCounts(members);
  if (key === 'trial_sequence') {
    counts.in_trial = qualifiedLifecycleRows(key, rows).length;
  }
  const open = rows.filter((row) => !row.history_only);
  counts.unsubscribed = open.filter((row) => row.status === 'unsubscribed').length;
  counts.suspended = open.filter((row) => row.status === 'suspended').length;
  counts.paused = open.filter((row) => row.status === 'paused').length;
  counts.stopped = open.filter((row) => row.status === 'stopped').length;
  return counts;
}

export async function lifecycleContacts(key, { search = '', filter = 'all', role = 'all', page = 1, limit = 25 } = {}, now = new Date()) {
  const rows = await allContacts(key, now);
  const listed = listedLifecycleRows(key, rows, String(filter || 'all'));
  const counts = lifecycleListCounts(key, rows);
  const term = String(search || '').trim().toLowerCase();
  const statusFilter = String(filter || 'all');
  const roleFilter = String(role || 'all');
  const filtered = listed.filter((row) => {
    if (term && !(row.email.includes(term) || String(row.name || '').toLowerCase().includes(term))) return false;
    if (roleFilter !== 'all') {
      const r = row.role === 'realtor' ? 'agent' : row.role;
      if (r !== roleFilter) return false;
    }
    if (statusFilter === 'all') return true;
    if (statusFilter === 'active') return row.status === 'active' && row.emails_sent > 0;
    if (statusFilter === 'not_emailed') return row.status === 'not_emailed';
    if (['trial_active', 'trial_ended', 'converted'].includes(statusFilter)) return row.trial_status === statusFilter;
    return row.status === statusFilter;
  }).sort((a, b) => {
    const at = new Date(a.last_email_at || 0).getTime();
    const bt = new Date(b.last_email_at || 0).getTime();
    if (at !== bt) return bt - at;
    return String(a.name || a.email).localeCompare(String(b.name || b.email));
  });
  const size = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(totalPages, Math.max(1, parseInt(page, 10) || 1));
  return {
    campaign_key: key,
    contacts: filtered.slice((current - 1) * size, current * size),
    counts,
    total,
    page: current,
    pageSize: size,
    limit: size,
    totalPages,
    pages: totalPages,
  };
}

export async function lifecycleContactCounts(key, now = new Date()) {
  return snapshot(`counts:${key}`, async () => {
    const rows = await allContacts(key, now);
    const counts = statusCounts(qualifiedLifecycleRows(key, rows));
    const members = statusCounts(memberLifecycleRows(key, rows));
    counts.trial_ended = members.trial_ended;
    counts.converted = members.converted;
    counts.trial_active = members.trial_active;
    return counts;
  });
}

export async function lifecycleCurrentEmails(key, now = new Date()) {
  const rows = await allContacts(key, now);
  return qualifiedLifecycleRows(key, rows).map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean);
}

async function resolveContact(contactId) {
  const id = String(contactId || '').trim();
  const byId = mongoose.Types.ObjectId.isValid(id);
  const account = await User.findOne(byId ? { _id: id } : { email: normal(decodeURIComponent(id)) }).select('_id email').lean();
  const email = normal(account?.email || (byId ? '' : decodeURIComponent(id)));
  return email ? { userId: account?._id || null, email } : null;
}

async function findContact(key, only, now) {
  const { contacts, sent } = await buildContacts(key, now, only);
  const contact = contacts.find((row) => row.email === only.email);
  return contact ? { contact, sent } : null;
}

export async function lifecycleContactTarget(key, contactId, now = new Date()) {
  const only = await resolveContact(contactId);
  return only ? (await findContact(key, only, now))?.contact || null : null;
}

export async function lifecycleContactDetail(key, contactId, now = new Date()) {
  const only = await resolveContact(contactId);
  if (!only) return null;
  const { userId, email } = only;
  const [found, user, professional, clientProfile, prospect, inquiry, deliveries] = await Promise.all([
    findContact(key, only, now),
    userId ? User.findById(userId).select('email first_name last_name phone role is_active suspended_at suspended_reason profile_image cover_image cover_image_position cover_image_zoom createdAt last_login_at client_trial_ends_at').lean() : null,
    userId ? ProfessionalProfile.findOne({ user_id: userId }).select('phone company_name location').lean() : null,
    userId ? ClientProfile.findOne({ user_id: userId }).select('preferred_location preferred_locations').lean() : null,
    ProspectContact.findOne({ email }).select('phone').lean(),
    EnterpriseInquiry.findOne({ email }).sort({ createdAt: -1 }).select('phone company_name city').lean(),
    EmailDelivery.find({ recipient: email, source: { $in: CAMPAIGN_SOURCES } })
      .select('subject status idempotency_key createdAt settled_at')
      .sort({ createdAt: -1 })
      .limit(30)
      .lean(),
  ]);
  if (!found) return null;
  const { contact, sent } = found;
  const emails = sent.byEmail.get(contact.email) || [];
  const otherEmails = deliveries
    .filter((row) => lifecycleGroupForDelivery(row.idempotency_key) !== key)
    .map((row) => ({
      id: String(row._id),
      campaign: otherCampaignName(row.idempotency_key),
      subject: row.subject || '',
      status: row.status,
      at: (row.status === 'sent' && row.settled_at) || row.createdAt,
    }));
  const timeline = [];
  if (user?.createdAt) timeline.push({ kind: 'signup', label: 'Account created', at: user.createdAt });
  if (contact.trial_start) timeline.push({ kind: 'trial', label: 'Free trial started', at: contact.trial_start });
  if (contact.trial_end) timeline.push({ kind: 'trial', label: new Date(contact.trial_end).getTime() <= now.getTime() ? 'Free trial ended' : 'Free trial ends', at: contact.trial_end });
  for (const row of [...emails].reverse()) {
    timeline.push({ kind: row.delivery_status === 'sent' ? 'sent' : row.delivery_status, label: row.step, subject: row.subject, at: row.sent_at || row.created_at });
    if (row.opened_at) timeline.push({ kind: 'opened', label: 'Opened: ' + row.step, at: row.opened_at });
    if (row.clicked_at) timeline.push({ kind: 'clicked', label: 'Clicked: ' + row.step, at: row.clicked_at });
  }
  if (contact.hold) timeline.push({ kind: contact.hold, label: contact.hold === 'paused' ? 'Paused by admin' : 'Stopped by admin', at: contact.hold_at });
  timeline.sort((a, b) => new Date(a.at || 0).getTime() - new Date(b.at || 0).getTime());
  return {
    campaign_key: key,
    campaign_name: LIFECYCLE_ADMIN_NAMES[key] || key,
    profile: {
      contact_key: contact.contact_key,
      user_id: contact.user_id,
      first_name: user?.first_name || '',
      last_name: user?.last_name || '',
      name: contact.name || [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim(),
      email: contact.email || email,
      phone: contact.phone || user?.phone || professional?.phone || prospect?.phone || inquiry?.phone || '',
      company: professional?.company_name || inquiry?.company_name || '',
      location: professional?.location || clientProfile?.preferred_location || (clientProfile?.preferred_locations || []).filter(Boolean).join(', ') || inquiry?.city || '',
      role: contact.role,
      role_label: contact.role_label,
      source: contact.source,
      suspended: contact.suspended,
      suspended_reason: user?.suspended_reason || '',
      unsubscribed: contact.unsubscribed,
      created_at: user?.createdAt || contact.created_at || null,
      last_login_at: user?.last_login_at || contact.last_login_at || null,
      profile_image: user?.profile_image || contact.profile_image || '',
      cover_image: user?.cover_image || '',
      cover_image_position: user?.cover_image_position || { x: 50, y: 50 },
      cover_image_zoom: user?.cover_image_zoom || 1,
    },
    campaign: {
      status: contact.status,
      status_note: contact.status_note,
      campaigns: contact.campaigns || [],
      marketing_week_count: contact.marketing_week_count || 0,
      marketing_week_cap: contact.marketing_week_cap || 3,
      hold: contact.hold,
      hold_at: contact.hold_at,
      trial_status: contact.trial_status || '',
      trial_end: contact.trial_end || null,
      emails_sent: contact.emails_sent,
      last_step: contact.last_step,
      last_email_at: contact.last_email_at,
    },
    sent_emails: emails,
    other_emails: otherEmails,
    timeline,
  };
}

async function usersByEmail(emails) {
  const list = [...new Set((emails || []).map(normal).filter(Boolean))];
  const users = list.length ? await User.find({ email: { $in: list } }).select('_id email first_name last_name role is_active suspended_at status').lean() : [];
  return new Map(users.map((u) => [normal(u.email), u]));
}

function withSentUser(row, userByEmail) {
  const u = userByEmail.get(row.email);
  return {
    ...row,
    user_id: u?._id ? String(u._id) : '',
    contact_key: u?._id ? String(u._id) : row.email,
    contact_name: u ? fullName(u) : '',
    role: u?.role || '',
    role_label: u ? roleLabel(u.role) : '',
    account_suspended: u ? isUserSuspendedOrBlocked(u) : false,
  };
}

export async function lifecycleSentEmails(key, { page = 1, limit = 25, search = '', status = 'all', step = 'all' } = {}) {
  const sent = await sentByEmail(key);
  const statusCountsAll = { all: sent.rows.length, sent: 0, queued: 0, not_sent: 0, delivered: 0, opened: 0, clicked: 0 };
  for (const row of sent.rows) {
    if (row.delivery_status === 'sent') statusCountsAll.sent += 1;
    else if (row.delivery_status === 'queued' || row.delivery_status === 'sending') statusCountsAll.queued += 1;
    else if (row.delivery_status === 'failed' || row.delivery_status === 'uncertain') statusCountsAll.not_sent += 1;
    if (row.delivered_at) statusCountsAll.delivered += 1;
    if (row.opened_at) statusCountsAll.opened += 1;
    if (row.clicked_at) statusCountsAll.clicked += 1;
  }
  const term = String(search || '').trim().toLowerCase();
  const statusFilter = String(status || 'all');
  const stepFilter = String(step || 'all');
  const matchesStatus = (row) => {
    if (stepFilter !== 'all' && row.step_id !== stepFilter && !(stepFilter.startsWith('weekly_') && row.step_id.startsWith(stepFilter))) return false;
    if (statusFilter === 'all') return true;
    if (statusFilter === 'sent') return row.delivery_status === 'sent';
    if (statusFilter === 'queued') return row.delivery_status === 'queued' || row.delivery_status === 'sending';
    if (statusFilter === 'not_sent' || statusFilter === 'failed') return row.delivery_status === 'failed' || row.delivery_status === 'uncertain';
    if (statusFilter === 'delivered') return Boolean(row.delivered_at);
    if (statusFilter === 'opened') return Boolean(row.opened_at);
    if (statusFilter === 'clicked') return Boolean(row.clicked_at);
    return true;
  };
  let filtered = sent.rows.filter(matchesStatus);
  let userByEmail = new Map();
  if (term) {
    userByEmail = await usersByEmail(filtered.map((row) => row.email));
    filtered = filtered.filter((row) => {
      const name = fullName(userByEmail.get(row.email)).toLowerCase();
      return row.email.includes(term) || String(row.subject || '').toLowerCase().includes(term) || name.includes(term);
    });
  }
  const size = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(totalPages, Math.max(1, parseInt(page, 10) || 1));
  const pageRows = filtered.slice((current - 1) * size, current * size);
  if (!term) userByEmail = await usersByEmail(pageRows.map((row) => row.email));
  const items = pageRows.map((row) => withSentUser(row, userByEmail));
  return {
    campaign_key: key,
    items,
    history: items,
    total,
    page: current,
    pageSize: size,
    limit: size,
    totalPages,
    pages: totalPages,
    status_counts: statusCountsAll,
  };
}

function dayKey(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

export async function lifecycleChartStats(key, { days = 30, startDate = null, endDate = null, profession = '', allTime = false } = {}, now = new Date()) {
  const explicitStart = startDate ? new Date(startDate) : null;
  const explicitEnd = endDate ? new Date(endDate) : null;
  const range = Math.min(90, Math.max(1, parseInt(days, 10) || 30));
  const start = allTime && !explicitStart ? new Date(0) : (explicitStart && !Number.isNaN(explicitStart.getTime()) ? explicitStart : new Date(now.getTime() - (range - 1) * DAY));
  if (!allTime || explicitStart) start.setUTCHours(0, 0, 0, 0);
  const end = explicitEnd && !Number.isNaN(explicitEnd.getTime()) ? explicitEnd : now;
  const sent = await sentByEmail(key);
  const span = allTime && !explicitStart ? Math.min(90, range) : Math.min(90, Math.max(1, Math.ceil((end.getTime() - start.getTime()) / DAY) + 1));
  const daily = new Map();
  for (let i = 0; i < span; i += 1) {
    const date = dayKey(new Date(start.getTime() + i * DAY));
    daily.set(date, { date, sent: 0, queued: 0, failed: 0, clicks: 0, conversions: 0 });
  }
  let rows = sent.rows.filter((row) => {
    const at = new Date(row.created_at).getTime();
    return at >= start.getTime() && at <= end.getTime();
  });
  const role = String(profession || '').trim();
  if (role && role !== 'all') {
    const wanted = role === 'realtor' ? 'agent' : role;
    const emails = [...new Set(rows.map((row) => row.email).filter(Boolean))];
    const users = emails.length ? await User.find({ email: { $in: emails } }).select('email role').lean() : [];
    const roleBy = new Map(users.map((user) => [normal(user.email), user.role === 'realtor' ? 'agent' : user.role]));
    rows = rows.filter((row) => roleBy.get(row.email) === wanted);
  }
  const totals = { key, sent: 0, queued: 0, failed: 0, bounced: 0, delivered: 0, clickers: 0, opened: 0, signups: 0, conversions: 0, recipients: 0 };
  const recipients = new Set();
  const clickers = new Set();
  const opened = new Set();
  for (const row of rows) {
    const bucket = row.delivery_status === 'sent' ? 'sent' : row.delivery_status === 'queued' || row.delivery_status === 'sending' ? 'queued' : 'failed';
    totals[bucket] += 1;
    if (bucket === 'sent') recipients.add(row.email);
    if (row.delivered_at) totals.delivered += 1;
    if (row.clicked_at) clickers.add(row.email);
    if (row.opened_at) opened.add(row.email);
    const day = daily.get(dayKey(row.created_at));
    if (!day) continue;
    day[bucket] += 1;
    if (row.clicked_at) day.clicks += 1;
  }
  totals.recipients = recipients.size;
  totals.clickers = clickers.size;
  totals.opened = opened.size;
  return { totals, daily: [...daily.values()], emails: [...recipients] };
}

export async function lifecycleAnalytics(key, { days = 30 } = {}, now = new Date()) {
  const range = Math.min(90, Math.max(7, parseInt(days, 10) || 30));
  const start = new Date(now.getTime() - (range - 1) * DAY);
  start.setUTCHours(0, 0, 0, 0);
  const [sent, contacts] = await Promise.all([sentByEmail(key), allContacts(key, now)]);
  const inRange = sent.rows.filter((row) => new Date(row.created_at).getTime() >= start.getTime());
  const totals = { sent: 0, queued: 0, failed: 0, delivered: 0, opened: 0, clicked: 0, recipients: 0 };
  const recipients = new Set();
  const dailyMap = new Map();
  for (let i = 0; i < range; i += 1) {
    const k = dayKey(new Date(start.getTime() + i * DAY));
    dailyMap.set(k, { date: k, sent: 0, queued: 0, failed: 0 });
  }
  const stepMap = new Map(lifecycleStepsFor(key).map((s) => [s.id, { id: s.id, label: s.timing || s.id, subject: s.subject || '', sent: 0, queued: 0, failed: 0, opened: 0, clicked: 0 }]));
  for (const row of inRange) {
    const bucket = row.delivery_status === 'sent' ? 'sent' : row.delivery_status === 'queued' || row.delivery_status === 'sending' ? 'queued' : 'failed';
    totals[bucket] += 1;
    if (bucket === 'sent') recipients.add(row.email);
    if (row.delivered_at) totals.delivered += 1;
    if (row.opened_at) totals.opened += 1;
    if (row.clicked_at) totals.clicked += 1;
    const day = dailyMap.get(dayKey(row.created_at));
    if (day) day[bucket] += 1;
    const stepId = row.step_id || 'other';
    if (!stepMap.has(stepId)) stepMap.set(stepId, { id: stepId, label: lifecycleStepLabel(key, stepId), subject: '', sent: 0, queued: 0, failed: 0, opened: 0, clicked: 0 });
    const step = stepMap.get(stepId);
    step[bucket] += 1;
    if (row.opened_at) step.opened += 1;
    if (row.clicked_at) step.clicked += 1;
  }
  totals.recipients = recipients.size;
  totals.open_rate = totals.sent ? Math.round((totals.opened / totals.sent) * 1000) / 10 : 0;
  totals.click_rate = totals.sent ? Math.round((totals.clicked / totals.sent) * 1000) / 10 : 0;
  const ids = lifecycleEventCampaignIds(key);
  const unsubscribed = ids.length ? await CampaignEvent.countDocuments({ campaign_id: { $in: ids }, kind: 'unsubscribed', createdAt: { $gte: start } }) : 0;
  totals.unsubscribed = unsubscribed;
  totals.unsubscribe_rate = totals.sent ? Math.round((unsubscribed / totals.sent) * 1000) / 10 : 0;
  const emails = new Map(lifecycleStepsFor(key).map((s) => [s.id, { id: s.id, sent: 0, queued: 0, failed: 0, delivered: 0, opened: 0, clicked: 0 }]));
  for (const row of inRange) {
    const stepId = row.step_id || 'other';
    if (!emails.has(stepId)) emails.set(stepId, { id: stepId, label: lifecycleStepLabel(key, stepId), sent: 0, queued: 0, failed: 0, delivered: 0, opened: 0, clicked: 0 });
    const email = emails.get(stepId);
    const bucket = row.delivery_status === 'sent' ? 'sent' : row.delivery_status === 'queued' || row.delivery_status === 'sending' ? 'queued' : 'failed';
    email[bucket] += 1;
    if (row.delivered_at) email.delivered += 1;
    if (row.opened_at) email.opened += 1;
    if (row.clicked_at) email.clicked += 1;
  }
  return {
    days: range,
    emails: [...emails.values()],
    totals,
    daily: [...dailyMap.values()],
    steps: [...stepMap.values()],
    contacts: qualifiedLifecycleRows(key, contacts).length,
    contact_counts: lifecycleListCounts(key, contacts),
    history_total: sent.rows.length,
    tracking: {
      delivery: inRange.some((row) => row.delivered_at),
      opens: inRange.some((row) => row.opened_at || row.clicked_at),
    },
  };
}
