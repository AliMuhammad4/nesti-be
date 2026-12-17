import { importedBatches, resolveCampaign, stepsFor } from '../../services/campaign/campaignCatalog.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { campaignNotFound, normalEmail } from './helpers.js';
import { GLOBAL_CONTACT_STATUSES, ROLE_CAMPAIGN_KEY, globalContactRows, enrolledOnlyRows, newContactCounts } from './contactRows.js';

export async function adminCampaignContacts(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const status = GLOBAL_CONTACT_STATUSES.includes(req.query.status) ? req.query.status : '';
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const base = { campaign_key: campaign.key };
  const steps = stepsFor(campaign);
  const [enrollments, imported, globalRows] = await Promise.all([
    EmailCampaignEnrollment.find(base).sort({ createdAt: -1 })
      .select('email first_name status step_index variant next_send_at clicked createdAt held stopped_by_admin user_id').lean(),
    ProspectContact.countDocuments(campaign.import_batch ? { import_batch: campaign.import_batch, consent_basis: { $ne: '' } } : { role: campaign.role, import_batch: { $nin: await importedBatches() }, consent_basis: { $ne: '' } }),
    globalContactRows(),
  ]);
  const enrolledBy = new Map(enrollments.map((row) => [normalEmail(row.email), row]));
  const roleProspects = globalRows.filter((row) => row.campaign_key === campaign.key);
  const prospectEmails = new Set(roleProspects.map((row) => row.email));
  const roster = roleProspects.map((row) => ({ prospect: row, enrollment: enrolledBy.get(row.email) || null, at: row.added_at }));
  for (const row of enrollments) {
    const email = normalEmail(row.email);
    if (!prospectEmails.has(email)) roster.push({ prospect: null, enrollment: row, at: row.createdAt });
  }
  roster.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  const emails = [...new Set(roster.flatMap(({ prospect, enrollment }) => [prospect?.email, enrollment?.email].filter(Boolean)))];
  const [prospects, inquiries, sent] = emails.length ? await Promise.all([
    ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name phone').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name phone company_name').lean(),
    EmailDelivery.aggregate([
      { $match: { source: 'campaign', status: 'sent', recipient: { $in: emails }, idempotency_key: { $regex: `^campaign:${campaign.key}:` } } },
      { $group: { _id: '$recipient', last: { $max: '$updatedAt' } } },
    ]),
  ]) : [[], [], []];
  const prospectBy = new Map(prospects.map((row) => [row.email, row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const sentBy = new Map(sent.map((row) => [row._id, row.last]));
  const all = roster.map(({ prospect, enrollment, at }) => {
    const email = enrollment?.email || prospect.email;
    const stored = prospectBy.get(email) || prospectBy.get(prospect?.email);
    const inquiry = inquiryBy.get(String(email).toLowerCase());
    const step = enrollment ? steps[enrollment.step_index] : null;
    const prospectName = stored ? [stored.first_name, stored.last_name].filter(Boolean).join(' ') : prospect?.name || '';
    return {
      email,
      name: prospectName || inquiry?.full_name || enrollment?.first_name || '',
      phone: stored?.phone || inquiry?.phone || '',
      company: inquiry?.company_name || '',
      status: enrollment ? enrollment.status : 'new',
      enrolled: Boolean(enrollment),
      consented: prospect ? prospect.consented : true,
      step_day: step ? step.day + 1 : null,
      step_number: step ? enrollment.step_index + 1 : null,
      steps_total: steps.length,
      variant: enrollment?.variant,
      clicked: Boolean(enrollment?.clicked),
      held: Boolean(enrollment?.held),
      last_sent_at: enrollment ? sentBy.get(email) || null : null,
      next_send_at: enrollment?.status === 'active' ? enrollment.next_send_at : null,
      joined_at: enrollment?.createdAt || null,
      added_at: at || null,
    };
  });
  const enrolledCounts = { all: 0, active: 0, paused: 0, completed: 0, stopped: 0 };
  for (const row of all) {
    if (!row.enrolled) continue;
    if (row.status in enrolledCounts) enrolledCounts[row.status] += 1;
    enrolledCounts.all += 1;
  }
  const scoped = search ? all.filter((row) => row.email.toLowerCase().includes(search) || row.name.toLowerCase().includes(search)) : all;
  const counts = { ...enrolledCounts, total: scoped.length, new: 0 };
  for (const row of scoped) if (row.status === 'new') counts.new += 1;
  const filtered = status ? scoped.filter((row) => row.status === status) : scoped;
  const items = filtered.slice((page - 1) * limit, page * limit);
  return res.json({ success: true, data: { items, total: filtered.length, page, pages: Math.max(1, Math.ceil(filtered.length / limit)), limit, counts, imported, new_contacts: newContactCounts(globalRows)[campaign.key] || 0 } });
}

export async function adminGlobalContacts(req, res) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const status = GLOBAL_CONTACT_STATUSES.includes(req.query.status) ? req.query.status : '';
  const role = Object.keys(ROLE_CAMPAIGN_KEY).includes(req.query.role) ? req.query.role : '';
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const prospectRows = await globalContactRows();
  const all = [...prospectRows, ...await enrolledOnlyRows(prospectRows)].sort((a, b) => new Date(b.added_at || 0) - new Date(a.added_at || 0));
  const scoped = all.filter((row) => (!role || row.role === role) && (!search || row.email.includes(search) || row.name.toLowerCase().includes(search)));
  const counts = { all: scoped.length, new: 0, active: 0, paused: 0, completed: 0, stopped: 0 };
  for (const row of scoped) if (row.status in counts && row.status !== 'all') counts[row.status] += 1;
  const filtered = status ? scoped.filter((row) => row.status === status) : scoped;
  const items = filtered.slice((page - 1) * limit, page * limit);
  return res.json({ success: true, data: { items, total: filtered.length, page, pages: Math.max(1, Math.ceil(filtered.length / limit)), limit, counts, new_by_campaign: newContactCounts(all) } });
}
