import { CAMPAIGNS, allCampaigns, stepsFor } from '../../services/campaign/campaignCatalog.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import User from '../../models/User.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { campaignNotFound, normalEmail } from './helpers.js';
import { GLOBAL_CONTACT_STATUSES, ROLE_CAMPAIGN_KEY, loadGlobalContactBundle, enrolledOnlyRows, mergeGlobalContactRows, newContactCounts } from './contactRows.js';
import { consentIsCurrent } from '../../services/campaign/campaignCore.js';
import { loadContactIdentities } from '../../services/campaign/contactIdentity.js';
import { loadSendStatus, roleSendNote } from '../../services/campaign/campaignSendStatus.js';
import { prefixRange } from '../../services/campaign/deliveryKeyRange.js';

function roleStepNumber(enrollment) {
  const index = Number(enrollment?.step_index) || 0;
  if (enrollment?.clicked || index < 3) return index + 1;
  const path = [0, 1, 2, 3, 7, 10];
  const at = path.indexOf(index);
  return at >= 0 ? at + 1 : index + 1;
}

async function enrichAccountFlags(items) {
  const emails = [...new Set(items.map((row) => normalEmail(row.email)).filter(Boolean))];
  if (!emails.length) return items;
  const [users, identities, sendStatuses] = await Promise.all([
    User.aggregate([
      { $match: { email: { $in: emails } } },
      { $project: { _id: 1, email: 1, profile_image: 1 } },
      { $lookup: { from: SubscriptionPayment.collection.name, localField: '_id', foreignField: 'user_id', pipeline: [{ $match: { amount_cents: { $gt: 0 } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: 'paid' } },
    ]),
    loadContactIdentities(emails),
    loadSendStatus(emails),
  ]);
  const userByEmail = new Map(users.map((row) => [normalEmail(row.email), row]));
  const paidIds = new Set(users.filter((row) => row.paid?.length).map((row) => String(row._id)));
  return items.map((row) => {
    const email = normalEmail(row.email);
    const account = userByEmail.get(email);
    const identity = identities.get(email);
    const sendStatus = sendStatuses.get(email);
    const paying = Boolean((account && paidIds.has(String(account._id))) || row.stop_reason === 'paid');
    const signedUp = Boolean(account || paying || row.stop_reason === 'signed_up');
    return {
      ...row,
      email,
      name: identity?.name || row.name || '',
      phone: identity?.phone || row.phone || '',
      signed_up: signedUp,
      paying,
      profile_image: account?.profile_image || '',
      campaigns: sendStatus?.campaigns || [],
      marketing_week_count: sendStatus?.marketing_week_count || 0,
      marketing_week_cap: sendStatus?.marketing_week_cap || 3,
      status_note: roleSendNote(row, sendStatus),
    };
  });
}

export async function adminCampaignContacts(req, res) {
  const builtIn = CAMPAIGNS.find((item) => item.key === req.params.key) || null;
  const earlyRows = builtIn && !builtIn.import_batch ? Promise.all([
    EmailCampaignEnrollment.find({ campaign_key: builtIn.key }).sort({ createdAt: -1 })
      .select('email first_name status step_index variant next_send_at clicked createdAt held stopped_by_admin user_id stop_reason').lean(),
    ProspectContact.find({ role: builtIn.role }).sort({ createdAt: -1 }).select('email first_name last_name phone consent_basis consent_at import_batch createdAt').lean(),
  ]) : null;
  if (earlyRows) earlyRows.catch(() => {});
  const known = await allCampaigns();
  const campaign = known.find((item) => item.key === req.params.key) || null;
  if (!campaign) return campaignNotFound(res);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const status = GLOBAL_CONTACT_STATUSES.includes(req.query.status) ? req.query.status : '';
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const steps = stepsFor(campaign);
  const batchIds = known.map((item) => item.import_batch).filter(Boolean);
  const batchSet = new Set(batchIds.map((id) => String(id)));
  let enrollments;
  let scopedProspects;
  if (earlyRows && builtIn && builtIn.key === campaign.key) {
    const [earlyEnrollments, roleProspects] = await earlyRows;
    enrollments = earlyEnrollments;
    scopedProspects = roleProspects.filter((row) => row.import_batch == null || !batchSet.has(String(row.import_batch)));
  } else {
    const prospectScope = campaign.import_batch ? { import_batch: campaign.import_batch } : { role: campaign.role, import_batch: { $nin: batchIds } };
    [enrollments, scopedProspects] = await Promise.all([
      EmailCampaignEnrollment.find({ campaign_key: campaign.key }).sort({ createdAt: -1 })
        .select('email first_name status step_index variant next_send_at clicked createdAt held stopped_by_admin user_id stop_reason').lean(),
      ProspectContact.find(prospectScope).sort({ createdAt: -1 }).select('email first_name last_name phone consent_basis consent_at import_batch createdAt').lean(),
    ]);
  }
  const nowMs = Date.now();
  const imported = scopedProspects.filter((row) => row.consent_basis).length;
  const enrolledBy = new Map(enrollments.map((row) => [normalEmail(row.email), row]));
  const prospectEmails = new Set();
  const roster = [];
  let newContacts = 0;
  for (const row of scopedProspects) {
    const email = normalEmail(row.email);
    if (!email) continue;
    prospectEmails.add(email);
    const enrollment = enrolledBy.get(email) || null;
    const consented = Boolean(row.consent_basis) && consentIsCurrent(row, nowMs);
    if (!enrollment && consented) newContacts += 1;
    roster.push({ prospect: { ...row, email, consented }, enrollment, at: row.createdAt });
  }
  for (const row of enrollments) {
    const email = normalEmail(row.email);
    if (!prospectEmails.has(email)) roster.push({ prospect: null, enrollment: row, at: row.createdAt });
  }
  roster.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  const emails = [...new Set(roster.flatMap(({ prospect, enrollment }) => [prospect?.email, enrollment?.email].filter(Boolean)))];
  const missingProspectEmails = emails.filter((email) => !prospectEmails.has(email));
  const extrasPromise = emails.length ? Promise.all([
    missingProspectEmails.length ? ProspectContact.find({ email: { $in: missingProspectEmails } }).select('email first_name last_name phone').lean() : [],
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name phone company_name').lean(),
  ]) : Promise.resolve([[], []]);
  let earlySent = null;
  if (!search) {
    const prelim = roster.map(({ prospect, enrollment }) => ({ enrolled: Boolean(enrollment), status: enrollment ? enrollment.status : 'new', email: normalEmail(enrollment?.email || prospect?.email || '') }));
    const prelimScoped = prelim;
    const prelimFiltered = status ? prelimScoped.filter((row) => row.status === status) : prelimScoped;
    const prelimPage = prelimFiltered.slice((page - 1) * limit, page * limit);
    const prelimEmails = [...new Set(prelimPage.filter((row) => row.enrolled).map((row) => row.email).filter(Boolean))];
    earlySent = prelimEmails.length ? EmailDelivery.aggregate([
      { $match: { status: 'sent', recipient: { $in: prelimEmails }, $or: [{ source: 'campaign', ...prefixRange('campaign:' + campaign.key + ':') }, { source: 'campaign_journey', ...prefixRange('click-followup:' + campaign.key + ':') }] } },
      { $group: { _id: '$recipient', last: { $max: '$updatedAt' } } },
    ]).exec() : Promise.resolve([]);
    earlySent.catch(() => {});
  }
  const [extraProspects, inquiries] = await extrasPromise;
  const prospectBy = new Map([...scopedProspects, ...extraProspects].map((row) => [normalEmail(row.email), row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const all = roster.map(({ prospect, enrollment, at }) => {
    const email = enrollment?.email || prospect.email;
    const stored = prospectBy.get(normalEmail(email));
    const inquiry = inquiryBy.get(String(email).toLowerCase());
    const step = enrollment ? steps[enrollment.step_index] : null;
    const prospectName = stored ? [stored.first_name, stored.last_name].filter(Boolean).join(' ') : '';
    return {
      email,
      name: prospectName || inquiry?.full_name || enrollment?.first_name || '',
      phone: stored?.phone || inquiry?.phone || '',
      company: inquiry?.company_name || '',
      status: enrollment ? enrollment.status : 'new',
      enrolled: Boolean(enrollment),
      consented: prospect ? prospect.consented : true,
      step_day: step ? step.day + 1 : null,
      step_number: step ? roleStepNumber(enrollment) : null,
      steps_total: enrollment?.clicked ? steps.length : 6,
      variant: enrollment?.variant,
      clicked: Boolean(enrollment?.clicked),
      held: Boolean(enrollment?.held),
      stop_reason: enrollment?.stop_reason || '',
      last_sent_at: null,
      next_send_at: enrollment?.status === 'active' ? enrollment.next_send_at : null,
      joined_at: enrollment?.createdAt || null,
      added_at: at || null,
    };
  });
  const scoped = search ? all.filter((row) => row.email.toLowerCase().includes(search) || row.name.toLowerCase().includes(search)) : all;
  const counts = { all: 0, active: 0, paused: 0, completed: 0, stopped: 0, total: scoped.length, new: 0 };
  for (const row of scoped) {
    if (row.status === 'new') counts.new += 1;
    if (!row.enrolled) continue;
    if (row.status in counts) counts[row.status] += 1;
    counts.all += 1;
  }
  const filtered = status ? scoped.filter((row) => row.status === status) : scoped;
  const pageRows = filtered.slice((page - 1) * limit, page * limit);
  const pageEmails = [...new Set(pageRows.filter((row) => row.enrolled).map((row) => normalEmail(row.email)).filter(Boolean))];
  const sent = earlySent ? await earlySent : (pageEmails.length
    ? await EmailDelivery.aggregate([
      { $match: { status: 'sent', recipient: { $in: pageEmails }, $or: [{ source: 'campaign', ...prefixRange('campaign:' + campaign.key + ':') }, { source: 'campaign_journey', ...prefixRange('click-followup:' + campaign.key + ':') }] } },
      { $group: { _id: '$recipient', last: { $max: '$updatedAt' } } },
    ])
    : []);
  const sentBy = new Map(sent.map((row) => [normalEmail(row._id), row.last]));
  for (const row of pageRows) {
    if (row.enrolled) row.last_sent_at = sentBy.get(normalEmail(row.email)) || null;
  }
  const items = await enrichAccountFlags(pageRows);
  return res.json({ success: true, data: { items, total: filtered.length, page, pages: Math.max(1, Math.ceil(filtered.length / limit)), limit, counts, imported, new_contacts: newContacts } });
}

export async function adminGlobalContacts(req, res) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const status = GLOBAL_CONTACT_STATUSES.includes(req.query.status) ? req.query.status : '';
  const role = Object.keys(ROLE_CAMPAIGN_KEY).includes(req.query.role) ? req.query.role : '';
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const bundle = await loadGlobalContactBundle();
  const prospectRows = bundle.rows;
  const all = mergeGlobalContactRows(prospectRows, await enrolledOnlyRows(prospectRows, bundle)).sort((a, b) => new Date(b.added_at || 0) - new Date(a.added_at || 0));
  const scoped = all.filter((row) => (!role || row.role === role) && (!search || row.email.includes(search) || row.name.toLowerCase().includes(search)));
  const counts = { all: scoped.length, new: 0, active: 0, paused: 0, completed: 0, stopped: 0 };
  for (const row of scoped) if (row.status in counts && row.status !== 'all') counts[row.status] += 1;
  const filtered = status ? scoped.filter((row) => row.status === status) : scoped;
  const items = await enrichAccountFlags(filtered.slice((page - 1) * limit, page * limit));
  return res.json({ success: true, data: { items, total: filtered.length, page, pages: Math.max(1, Math.ceil(filtered.length / limit)), limit, counts, new_by_campaign: newContactCounts(all) } });
}
