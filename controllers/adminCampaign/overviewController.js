import { CAMPAIGNS, campaignByKey, stepsFor } from '../../services/campaign/campaignCatalog.js';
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
import { TORONTO, campaignNotFound, releaseRows, releaseMap, sendMoment } from './helpers.js';

async function overviewActions(now, releaseByKey) {
  const keys = CAMPAIGNS.map((c) => c.key);
  const [enrollments, clickerEmails, drafts, published] = await Promise.all([
    EmailCampaignEnrollment.find({ status: 'active', campaign_key: { $in: keys } }).select('campaign_key email variant step_index next_send_at').lean(),
    CampaignEvent.distinct('email', { kind: 'clicked', campaign_id: { $in: keys } }),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: 'draft' }).select('campaign_key step_id variant revision').lean(),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: 'published' }).select('campaign_key step_id variant revision').lean(),
  ]);
  const currentKey = (row) => {
    const step = stepsFor(CAMPAIGNS.find((item) => item.key === row.campaign_key))[row.step_index];
    return step ? `campaign:${row.campaign_key}:${step.id}:${row.email}:${row.variant}` : '';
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
  const scope = CAMPAIGNS.some((c) => c.key === requested) ? [requested] : [];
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
  const actions = await overviewActions(now, releaseByKey);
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
      daily: stats.daily,
      actions,
      campaigns: CAMPAIGNS.map((c) => ({
        key: c.key,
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
  const campaign = all ? { key: 'all' } : campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const keys = all ? CAMPAIGNS.map((item) => item.key) : [campaign.key];
  const [stats, events] = await Promise.all([
    campaignStats(keys, { historyLimit: 100 }),
    CampaignEvent.aggregate([
      { $match: { campaign_id: { $in: keys } } },
      { $group: { _id: { step: '$step_id', variant: '$variant', kind: '$kind' }, count: { $sum: 1 } } },
    ]),
  ]);
  return res.json({ success: true, data: { events, totals: stats.totals, steps: stats.steps, daily: stats.daily, history: stats.history, total_sends: stats.total_sends } });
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
