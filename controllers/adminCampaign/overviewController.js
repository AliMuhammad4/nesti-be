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

async function overviewActions(now, releaseByKey, campaigns) {
  const keys = campaigns.map((c) => c.key);
  const [enrollments, clickerEmails, drafts, published] = await Promise.all([
    EmailCampaignEnrollment.find({ status: 'active', campaign_key: { $in: keys } }).select('campaign_key email variant step_index next_send_at enrollment_cycle').lean(),
    CampaignEvent.distinct('email', { kind: 'clicked', campaign_id: { $in: keys } }),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: 'draft' }).select('campaign_key step_id variant revision').lean(),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: 'published' }).select('campaign_key step_id variant revision').lean(),
  ]);
  const currentKey = (row) => {
    const step = stepsFor(campaigns.find((item) => item.key === row.campaign_key))[row.step_index];
    return step ? campaignDeliveryKey(row.campaign_key, step.id, row.email, row.variant, row.enrollment_cycle) : '';
  };
  const inFlight = new Set((await EmailDelivery.find({
    source: 'campaign',
    status: { $in: ['queued', 'sending', 'sent'] },
    idempotency_key: { $in: enrollments.map(currentKey).filter(Boolean) },
  }).select('idempotency_key').lean()).map((row) => row.idempotency_key));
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
  const campaigns = await allCampaigns();
  const scope = campaigns.some((c) => c.key === requested) ? [requested] : [];
  const now = new Date();
  const [stats, releases, enrollmentCounts, stepCounts] = await Promise.all([
    campaignStats(scope),
    releaseRows(),
    EmailCampaignEnrollment.aggregate([{ $group: { _id: { key: '$campaign_key', status: '$status' }, count: { $sum: 1 } } }]),
    EmailCampaignEnrollment.aggregate([
      { $match: { journey: 'acquisition', status: { $in: ['active', 'paused'] } } },
      { $group: { _id: { key: '$campaign_key', step: '$step_index' }, count: { $sum: 1 } } },
    ]),
  ]);
  const { totals, roles } = stats;
  const releaseByKey = releaseMap(releases);
  const actions = await overviewActions(now, releaseByKey, campaigns);
  const enrolledByKey = new Map();
  for (const row of enrollmentCounts) enrolledByKey.set(row._id?.key, (enrolledByKey.get(row._id?.key) || 0) + row.count);
  const waitingBatches = campaigns.filter((c) => c.import_batch && !enrolledByKey.get(c.key)).map((c) => c.import_batch);
  const [enrolledEmails, activeEmails, waitingEmails] = await Promise.all([
    EmailCampaignEnrollment.distinct('email'),
    EmailCampaignEnrollment.distinct('email', { status: { $in: ['active', 'paused'] } }),
    waitingBatches.length ? ProspectContact.distinct('email', { import_batch: { $in: waitingBatches } }) : [],
  ]);
  const lower = (list) => list.map((email) => String(email || '').toLowerCase()).filter(Boolean);
  const enrolledSet = new Set(lower(enrolledEmails));
  const peopleSet = new Set([...enrolledSet, ...lower(waitingEmails)]);
  const peopleActive = new Set(lower(activeEmails)).size;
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
        active_contacts: enrollmentCounts.filter((row) => row._id?.key === c.key && row._id?.status === 'active').reduce((sum, row) => sum + row.count, 0),
        paused_contacts: enrollmentCounts.filter((row) => row._id?.key === c.key && row._id?.status === 'paused').reduce((sum, row) => sum + row.count, 0),
        steps: stepsFor(c).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject, theme: step.theme, cta: step.cta })),
        journey: {
          enrolled: enrollmentCounts.filter((row) => row._id?.key === c.key).reduce((sum, row) => sum + row.count, 0),
          step_counts: stepsFor(c).map((_, index) => stepCounts.filter((row) => row._id?.key === c.key && row._id?.step === index).reduce((sum, row) => sum + row.count, 0)),
        },
      })),
    },
  });
}

export async function adminCampaignAnalytics(req, res) {
  const all = req.params.key === 'all';
  const campaign = all ? { key: 'all' } : await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const keys = all ? (await allCampaigns()).map((item) => item.key) : [campaign.key];
  const paged = ['page', 'limit', 'search'].some((name) => req.query[name] !== undefined);
  const [stats, events] = await Promise.all([
    campaignStats(keys, { historyLimit: paged ? Number.MAX_SAFE_INTEGER : 100 }),
    CampaignEvent.aggregate([
      { $match: { campaign_id: { $in: keys } } },
      { $group: { _id: { step: '$step_id', variant: '$variant', kind: '$kind' }, count: { $sum: 1 } } },
    ]),
  ]);
  if (!paged) return res.json({ success: true, data: { events, totals: stats.totals, by_role: stats.by_role, variants: stats.variants, steps: stats.steps, daily: stats.daily, history: stats.history, total_sends: stats.total_sends } });
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const emails = [...new Set(stats.history.map((row) => String(row.email || '').toLowerCase()))];
  const [enrollments, prospects, inquiries] = emails.length ? await Promise.all([
    EmailCampaignEnrollment.find({ campaign_key: { $in: keys }, email: { $in: emails } }).select('campaign_key email first_name user_id').lean(),
    ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name').lean(),
  ]) : [[], [], []];
  const linkedIds = [...new Set(enrollments.filter((row) => row.user_id).map((row) => String(row.user_id)))];
  const accounts = emails.length ? await User.find({ $or: [{ email: { $in: emails } }, { _id: { $in: linkedIds } }] }).select('email first_name last_name').lean() : [];
  const enrollmentBy = new Map(enrollments.map((row) => [row.campaign_key + '|' + String(row.email || '').toLowerCase(), row]));
  const prospectBy = new Map(prospects.map((row) => [String(row.email || '').toLowerCase(), row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountByEmail = new Map(accounts.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));
  const named = stats.history.map((row) => {
    const email = String(row.email || '').toLowerCase();
    const enrollment = enrollmentBy.get(row.campaign_id + '|' + email);
    const prospect = prospectBy.get(email);
    const account = (enrollment && enrollment.user_id && accountById.get(String(enrollment.user_id))) || accountByEmail.get(email);
    const name = (prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '') || (inquiryBy.get(email) && inquiryBy.get(email).full_name) || (enrollment && enrollment.first_name) || (account ? [account.first_name, account.last_name].filter(Boolean).join(' ') : '');
    return { ...row, name };
  });
  const matched = search ? named.filter((row) => String(row.email || '').toLowerCase().includes(search) || String(row.name || '').toLowerCase().includes(search)) : named;
  const pages = Math.max(1, Math.ceil(matched.length / limit));
  const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
  const history = matched.slice((page - 1) * limit, page * limit);
  return res.json({ success: true, data: { events, totals: stats.totals, by_role: stats.by_role, variants: stats.variants, steps: stats.steps, daily: stats.daily, history, total_sends: stats.total_sends, history_total: matched.length, history_page: page, history_pages: pages, history_limit: limit } });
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
