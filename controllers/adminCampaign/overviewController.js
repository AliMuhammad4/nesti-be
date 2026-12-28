import { allCampaigns, campaignLabel, importedBatches, resolveCampaign, stepsFor } from '../../services/campaign/campaignCatalog.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { campaignStats } from '../../services/campaign/campaignStats.js';
import { nextWeekdayWindow } from '../../services/campaign/campaignSchedule.js';
import { campaignDeliveryKey } from '../../services/campaign/campaignCore.js';
import { TORONTO, campaignNotFound, releaseRows, releaseMap, sendMoment } from './helpers.js';

async function overviewActions(now, releaseByKey, campaigns, allEnrollments) {
  const keys = campaigns.map((c) => c.key);
  const keySet = new Set(keys);
  const enrollments = allEnrollments.filter((row) => row.status === 'active' && keySet.has(row.campaign_key));
  const campaignByKey = new Map(campaigns.map((item) => [item.key, item]));
  const currentKey = (row) => {
    const step = stepsFor(campaignByKey.get(row.campaign_key))[row.step_index];
    return step ? campaignDeliveryKey(row.campaign_key, step.id, row.email, row.variant, row.enrollment_cycle) : '';
  };
  const deliveryKeys = enrollments.map(currentKey).filter(Boolean);
  const [clickerEmails, templates, inFlightRows] = await Promise.all([
    CampaignEvent.distinct('email', { kind: 'clicked', campaign_id: { $in: keys } }),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: { $in: ['draft', 'published'] } }).select('campaign_key step_id variant status revision').lean(),
    deliveryKeys.length
      ? EmailDelivery.find({ source: 'campaign', status: { $in: ['queued', 'sending', 'sent'] }, idempotency_key: { $in: deliveryKeys } }).select('idempotency_key').lean()
      : [],
  ]);
  const inFlight = new Set(inFlightRows.map((row) => row.idempotency_key));
  const schedule = new Map(keys.map((key) => [key, { active: 0, confirming: 0, due: 0, next_at: null }]));
  for (const row of enrollments) {
    const entry = schedule.get(row.campaign_key);
    entry.active += 1;
    if (inFlight.has(currentKey(row))) {
      entry.confirming += 1;
      continue;
    }
    const at = row.next_send_at ? new Date(row.next_send_at) : null;
    if (!at) continue;
    if (at.getTime() <= now.getTime()) entry.due += 1;
    if (!entry.next_at || at < entry.next_at) entry.next_at = at;
  }
  const emails = clickerEmails.map((email) => String(email || '').toLowerCase()).filter(Boolean);
  const users = emails.length ? await User.find({ email: { $in: emails } }).select('email').lean() : [];
  const known = new Set(users.map((user) => String(user.email || '').toLowerCase()));
  const drafts = templates.filter((row) => row.status === 'draft');
  const published = templates.filter((row) => row.status === 'published');
  const publishedRevision = new Map(published.map((row) => [`${row.campaign_key}|${row.step_id}|${row.variant || ''}`, row.revision || 0]));
  const unpublished = new Map();
  for (const row of drafts) {
    const revision = publishedRevision.get(`${row.campaign_key}|${row.step_id}|${row.variant || ''}`);
    if (revision === undefined || revision < (row.revision || 0)) unpublished.set(row.campaign_key, (unpublished.get(row.campaign_key) || 0) + 1);
  }
  const open = nextWeekdayWindow(now, TORONTO);
  return {
    window: { open: open.getTime() === now.getTime(), opens_at: sendMoment(now), zone: TORONTO },
    next_sends: keys.filter((key) => schedule.get(key).active).map((key) => {
      const row = schedule.get(key);
      const release = releaseByKey.get(key);
      return {
        key,
        live: release?.status === 'live' && !release?.paused,
        active: row.active,
        confirming: row.confirming,
        due: row.due,
        next_at: row.next_at,
        send_at: row.next_at ? sendMoment(row.next_at.getTime() > now.getTime() ? row.next_at : now) : null,
      };
    }),
    clicked_unsigned: emails.filter((email) => !known.has(email)).length,
    unpublished: keys.map((key) => ({ key, count: unpublished.get(key) || 0 })).filter((row) => row.count),
    webhook_configured: Boolean(String(process.env.RESEND_WEBHOOK_SECRET || '').trim()),
  };
}

export async function adminCampaignOverview(req, res) {
  const requested = String(req.query?.campaign || '');
  const [campaigns, releases, allEnrollments] = await Promise.all([
    allCampaigns(),
    releaseRows(),
    EmailCampaignEnrollment.find({}).select('campaign_key email status journey variant step_index next_send_at enrollment_cycle').lean(),
  ]);
  const scope = campaigns.some((c) => c.key === requested) ? [requested] : [];
  const now = new Date();
  const releaseByKey = releaseMap(releases);
  const enrolledByKey = new Map();
  const statusCounts = new Map();
  const stepCountsMap = new Map();
  const enrolledSet = new Set();
  const activeEmailSet = new Set();
  for (const row of allEnrollments) {
    const email = String(row.email || '').toLowerCase();
    if (email) {
      enrolledSet.add(email);
      if (row.status === 'active' || row.status === 'paused') activeEmailSet.add(email);
    }
    enrolledByKey.set(row.campaign_key, (enrolledByKey.get(row.campaign_key) || 0) + 1);
    const sk = `${row.campaign_key}|${row.status}`;
    statusCounts.set(sk, (statusCounts.get(sk) || 0) + 1);
    if (row.journey === 'acquisition' && (row.status === 'active' || row.status === 'paused')) {
      const stk = `${row.campaign_key}|${row.step_index}`;
      stepCountsMap.set(stk, (stepCountsMap.get(stk) || 0) + 1);
    }
  }
  const allBatchIds = campaigns.map((c) => c.import_batch).filter(Boolean);
  const waitingBatches = campaigns.filter((c) => c.import_batch && !enrolledByKey.get(c.key)).map((c) => c.import_batch);
  const [stats, actions, waitingEmails, batchCounts] = await Promise.all([
    campaignStats(scope, { known: campaigns }),
    overviewActions(now, releaseByKey, campaigns, allEnrollments),
    waitingBatches.length ? ProspectContact.distinct('email', { import_batch: { $in: waitingBatches } }) : [],
    allBatchIds.length ? ProspectContact.aggregate([{ $match: { import_batch: { $in: allBatchIds } } }, { $group: { _id: '$import_batch', count: { $sum: 1 } } }]) : [],
  ]);
  const { totals, roles } = stats;
  const batchCountBy = new Map(batchCounts.map((row) => [row._id, row.count]));
  const lower = (list) => list.map((email) => String(email || '').toLowerCase()).filter(Boolean);
  const peopleSet = new Set([...enrolledSet, ...lower(waitingEmails)]);
  const peopleActive = activeEmailSet.size;
  const people = { total: peopleSet.size, enrolled: enrolledSet.size, active: peopleActive, finished: Math.max(0, enrolledSet.size - peopleActive), waiting: peopleSet.size - enrolledSet.size };
  return res.json({
    success: true,
    data: {
      scope: scope[0] || 'all',
      sent: totals.sent,
      clicked: totals.clicks,
      paid: totals.conversions,
      revenue_cents: totals.revenue_cents,
      click_rate: totals.click_rate,
      failed: totals.failed + totals.bounced,
      bounced: totals.bounced,
      paused: totals.paused,
      totals,
      roles,
      people,
      daily: stats.daily,
      actions,
      campaigns: campaigns.map((c) => ({
        key: c.key,
        name: campaignLabel(c),
        type: c.type || 'role',
        import_batch: c.import_batch || '',
        role: c.role,
        audience: c.audience,
        status: releaseByKey.get(c.key)?.status || 'draft',
        paused: Boolean(releaseByKey.get(c.key)?.paused),
        ended: Boolean(releaseByKey.get(c.key)?.ended),
        active_contacts: statusCounts.get(`${c.key}|active`) || 0,
        paused_contacts: statusCounts.get(`${c.key}|paused`) || 0,
        contacts: c.import_batch ? (batchCountBy.get(c.import_batch) || 0) : null,
        steps: stepsFor(c).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject, theme: step.theme, cta: step.cta })),
        journey: {
          enrolled: enrolledByKey.get(c.key) || 0,
          step_counts: stepsFor(c).map((_, index) => stepCountsMap.get(`${c.key}|${index}`) || 0),
        },
      })),
    },
  });
}

export async function adminCampaignAnalytics(req, res) {
  const all = req.params.key === 'all';
  const known = await allCampaigns();
  const campaign = all ? { key: 'all' } : known.find((item) => item.key === req.params.key) || null;
  if (!campaign) return campaignNotFound(res);
  const keys = all ? known.map((item) => item.key) : [campaign.key];
  const paged = ['page', 'limit', 'search', 'status'].some((name) => req.query[name] !== undefined);
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
  const filters = {
    days,
    startDate: req.query.start_date || null,
    endDate: req.query.end_date || null,
    profession: String(req.query.profession || '').trim(),
    subscriptionTier: String(req.query.subscription_tier || '').trim(),
    accountType: String(req.query.account_type || '').trim(),
  };
  const pageLimit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const pageNumber = Math.max(1, parseInt(req.query.page, 10) || 1);
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const statusFilter = ['sent', 'queued', 'not_sent', 'invalid'].includes(req.query.status) ? req.query.status : 'all';
  const nameMatch = search ? { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } : null;
  const namedEmails = nameMatch
    ? [...new Set((await Promise.all([
      User.find({ $or: [{ first_name: nameMatch }, { last_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      ProspectContact.find({ $or: [{ first_name: nameMatch }, { last_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      EnterpriseInquiry.find({ $or: [{ full_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      EmailCampaignEnrollment.find({ campaign_key: { $in: keys }, $or: [{ first_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
    ])).flat().map((row) => String(row.email || '').toLowerCase()).filter(Boolean))]
    : [];
  const [stats, events] = await Promise.all([
    campaignStats(keys, {
      historyLimit: paged ? pageLimit : 100,
      historyPage: paged ? pageNumber : 1,
      historySearch: paged ? search : '',
      historyEmails: paged ? namedEmails : [],
      historyStatus: paged && statusFilter !== 'invalid' ? statusFilter : 'all',
      known,
      ...filters,
    }),
    CampaignEvent.aggregate([
      { $match: { campaign_id: { $in: keys } } },
      { $group: { _id: { step: '$step_id', variant: '$variant', kind: '$kind' }, count: { $sum: 1 } } },
    ]),
  ]);
  if (!paged) return res.json({ success: true, data: { events, totals: stats.totals, roles: stats.roles, by_role: stats.by_role, variants: stats.variants, steps: stats.steps, daily: stats.daily, history: stats.history, total_sends: stats.total_sends } });
  const limit = pageLimit;
  const emailSyntaxOk = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
  const isInvalidSend = (row) => {
    if (!emailSyntaxOk(row.email)) return true;
    if (row.status === 'bounced') return true;
    const err = String(row.error || '').toLowerCase();
    return row.status === 'failed' && /(invalid|syntax|recipient|no such|does not exist|not found|undeliverable|unknown user|mailbox|domain|bad email|rejected|bounce)/i.test(err);
  };
  const annotated = stats.history.map((row) => ({ ...row, invalid_email: isInvalidSend(row) }));
  const statusFiltered = statusFilter === 'invalid' ? annotated.filter((row) => row.invalid_email) : annotated;
  const notSentEmails = [...new Set(annotated.filter((row) => row.status === 'failed' || row.status === 'bounced' || row.invalid_email).map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
  const invalidEmails = [...new Set(annotated.filter((row) => row.invalid_email).map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
  const sliceForLookup = statusFiltered;
  const emails = [...new Set(sliceForLookup.map((row) => String(row.email || '').toLowerCase()))];
  const [enrollments, prospects, inquiries, accountsByEmail] = emails.length ? await Promise.all([
    EmailCampaignEnrollment.find({ campaign_key: { $in: keys }, email: { $in: emails } }).select('campaign_key email first_name user_id').lean(),
    ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name').lean(),
    User.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
  ]) : [[], [], [], []];
  const accountByEmail = new Map(accountsByEmail.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountById = new Map(accountsByEmail.map((row) => [String(row._id), row]));
  const missingIds = [...new Set(enrollments.filter((row) => row.user_id && !accountById.has(String(row.user_id))).map((row) => String(row.user_id)))];
  if (missingIds.length) {
    const extra = await User.find({ _id: { $in: missingIds } }).select('email first_name last_name').lean();
    for (const row of extra) accountById.set(String(row._id), row);
  }
  const enrollmentBy = new Map(enrollments.map((row) => [row.campaign_key + '|' + String(row.email || '').toLowerCase(), row]));
  const prospectBy = new Map(prospects.map((row) => [String(row.email || '').toLowerCase(), row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const named = sliceForLookup.map((row) => {
    const email = String(row.email || '').toLowerCase();
    const enrollment = enrollmentBy.get(row.campaign_id + '|' + email);
    const prospect = prospectBy.get(email);
    const account = (enrollment && enrollment.user_id && accountById.get(String(enrollment.user_id))) || accountByEmail.get(email);
    const name = (prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '') || (inquiryBy.get(email) && inquiryBy.get(email).full_name) || (enrollment && enrollment.first_name) || (account ? [account.first_name, account.last_name].filter(Boolean).join(' ') : '');
    return { ...row, name };
  });
  const history = search ? named.filter((row) => String(row.email || '').toLowerCase().includes(search) || String(row.name || '').toLowerCase().includes(search)) : named;
  const totalMatched = stats.history_total ?? history.length;
  const pages = Math.max(1, Math.ceil(totalMatched / limit));
  const page = Math.min(pages, pageNumber);
  return res.json({ success: true, data: { events, totals: stats.totals, roles: stats.roles, by_role: stats.by_role, variants: stats.variants, steps: stats.steps, daily: stats.daily, history, total_sends: stats.total_sends, history_total: totalMatched, history_page: page, history_pages: pages, history_limit: limit, not_sent_emails: notSentEmails, invalid_emails: invalidEmails } });
}

async function campaignSummaries(list) {
  const keys = list.map((c) => c.key);
  const batches = list.map((c) => c.import_batch).filter(Boolean);
  const allBatches = await importedBatches();
  const [releases, counts, imported, byRole] = await Promise.all([
    CampaignRelease.find({ key: { $in: keys } }).select('key status paused ended launched_at createdAt').lean(),
    EmailCampaignEnrollment.aggregate([
      { $match: { campaign_key: { $in: keys } } },
      { $group: { _id: { key: '$campaign_key', status: '$status' }, count: { $sum: 1 } } },
    ]),
    batches.length ? ProspectContact.aggregate([
      { $match: { import_batch: { $in: batches } } },
      { $group: { _id: '$import_batch', count: { $sum: 1 } } },
    ]) : [],
    ProspectContact.aggregate([
      { $match: { import_batch: { $nin: allBatches } } },
      { $group: { _id: '$role', count: { $sum: 1 } } },
    ]),
  ]);
  const roleBy = new Map(byRole.map((row) => [row._id, row.count]));
  const releaseBy = new Map(releases.map((row) => [row.key, row]));
  const importedBy = new Map(imported.map((row) => [row._id, row.count]));
  return list.map((c) => {
    const release = releaseBy.get(c.key);
    const mine = counts.filter((row) => row._id?.key === c.key);
    const total = (status) => mine.filter((row) => !status || row._id?.status === status).reduce((sum, row) => sum + row.count, 0);
    return {
      key: c.key,
      name: campaignLabel(c),
      type: c.type || 'role',
      role: c.role,
      audience: c.audience,
      base_key: c.base_key || c.key,
      import_batch: c.import_batch || '',
      status: release?.status || 'draft',
      paused: Boolean(release?.paused),
      ended: Boolean(release?.ended),
      launched_at: release?.launched_at || null,
      created_at: release?.createdAt || null,
      contacts_imported: c.import_batch ? importedBy.get(c.import_batch) || 0 : null,
      contacts: c.import_batch ? importedBy.get(c.import_batch) || 0 : roleBy.get(c.role) || 0,
      enrolled: total(''),
      completed_contacts: total('completed'),
      stopped_contacts: total('stopped'),
      active_contacts: total('active'),
      paused_contacts: total('paused'),
    };
  });
}

export async function adminCampaignList(_req, res) {
  const data = await campaignSummaries(await allCampaigns());
  return res.json({ success: true, data });
}

export async function adminCampaignDetail(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const [summary] = await campaignSummaries([campaign]);
  return res.json({ success: true, data: { ...summary, steps: stepsFor(campaign).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject })) } });
}

export async function adminCampaignAudiences(_req, res) {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [prospects, inquiries, newsletter, accounts, trials, checkout] = await Promise.all([
    ProspectContact.countDocuments({ consent_basis: { $ne: '' } }),
    EnterpriseInquiry.countDocuments({ email_opted_out: { $ne: true }, email: { $ne: '' } }),
    NewsletterSubscriber.countDocuments({ unsubscribed_at: null }),
    User.countDocuments({ is_active: { $ne: false } }),
    Subscription.countDocuments({ status: 'free_trial' }),
    CheckoutIntent.countDocuments({ status: 'open' }),
  ]);
  const inactive = await User.countDocuments({ last_login_at: { $ne: null, $lte: weekAgo } });
  return res.json({
    success: true,
    data: {
      prospects: Math.min(prospects, 5000),
      inquiries: Math.min(inquiries, 5000),
      newsletter: Math.min(newsletter, 5000),
      accounts: Math.min(accounts, 5000),
      trials: Math.min(trials, 5000),
      inactive: Math.min(inactive, 5000),
      abandoned_checkout: Math.min(checkout, 5000),
      capped: [prospects, inquiries, newsletter, accounts, trials, inactive, checkout].some((value) => value > 5000),
    },
  });
}
