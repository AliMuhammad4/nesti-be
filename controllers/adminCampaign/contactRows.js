import { CAMPAIGNS, allCampaigns, stepsFor } from '../../services/campaign/campaignCatalog.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import { consentIsCurrent } from '../../services/campaign/campaignCore.js';
import { canonicalCampaignRole } from '../../services/campaign/prospectImport.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { normalEmail, releaseRows, releaseMap, releaseState } from './helpers.js';

export const GLOBAL_CONTACT_STATUSES = ['new', 'active', 'paused', 'completed', 'stopped'];

function roleStepNumber(enrollment) {
  const index = Number(enrollment?.step_index) || 0;
  if (enrollment?.clicked || index < 3) return index + 1;
  const path = [0, 1, 2, 3, 7, 10];
  const at = path.indexOf(index);
  return at >= 0 ? at + 1 : index + 1;
}

export const ROLE_CAMPAIGN_KEY = Object.fromEntries(CAMPAIGNS.map((c) => [c.role, c.key]));

export async function loadGlobalContactBundle() {
  const [prospects, enrollments, releases, campaigns] = await Promise.all([
    ProspectContact.find({}).sort({ createdAt: -1 }).select('email first_name last_name phone role consent_basis consent_at import_batch createdAt').lean(),
    EmailCampaignEnrollment.find({ journey: 'acquisition' }).sort({ createdAt: -1 }).select('campaign_key email role first_name status held stopped_by_admin step_index clicked createdAt').lean(),
    releaseRows(),
    allCampaigns(),
  ]);
  const batchKey = new Map(campaigns.filter((item) => item.import_batch).map((item) => [item.import_batch, item.key]));
  const campaignByKey = new Map(campaigns.map((item) => [item.key, item]));
  const enrolled = new Map(enrollments.map((row) => [`${row.campaign_key}|${row.email}`, row]));
  const releaseByKey = releaseMap(releases);
  const now = Date.now();
  const rows = prospects.map((row) => {
    const email = normalEmail(row.email);
    const campaignKey = (row.import_batch && batchKey.get(row.import_batch)) || ROLE_CAMPAIGN_KEY[row.role] || '';
    const campaign = campaignByKey.get(campaignKey) || null;
    const enrollment = campaignKey ? enrolled.get(`${campaignKey}|${email}`) : null;
    const release = releaseByKey.get(campaignKey);
    const consented = Boolean(row.consent_basis) && consentIsCurrent(row, now);
    const steps = campaign ? stepsFor(campaign) : [];
    const step = enrollment ? steps[enrollment.step_index] : null;
    return {
      email,
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
      phone: row.phone || '',
      role: canonicalCampaignRole(row.role) || row.role || '',
      campaign_key: campaignKey,
      campaign_status: releaseState(release),
      status: enrollment ? enrollment.status : 'new',
      held: Boolean(enrollment?.held),
      enrolled: Boolean(enrollment),
      consented,
      consent_basis: row.consent_basis || '',
      step_day: step ? step.day + 1 : null,
      step_number: enrollment && step ? roleStepNumber(enrollment) : null,
      steps_total: enrollment?.clicked ? steps.length : 6,
      added_at: row.createdAt,
      joined_at: enrollment?.createdAt || null,
    };
  });
  return { rows, prospects, enrollments, releases, campaigns };
}

export async function globalContactRows() {
  return (await loadGlobalContactBundle()).rows;
}
export async function enrolledOnlyRows(prospectRows, bundle = null) {
  const seen = new Set(prospectRows.map((row) => `${row.campaign_key}|${row.email}`));
  const [enrollments, releases, campaigns] = bundle
    ? [bundle.enrollments, bundle.releases, bundle.campaigns]
    : await Promise.all([
      EmailCampaignEnrollment.find({ journey: 'acquisition' }).sort({ createdAt: -1 }).select('campaign_key email role first_name status held stopped_by_admin step_index clicked createdAt').lean(),
      releaseRows(),
      allCampaigns(),
    ]);
  const roleByKey = Object.fromEntries(campaigns.map((item) => [item.key, item.role]));
  const releaseByKey = releaseMap(releases);
  const extra = enrollments.filter((row) => roleByKey[row.campaign_key] && !seen.has(`${row.campaign_key}|${normalEmail(row.email)}`));
  const emails = [...new Set(extra.map((row) => normalEmail(row.email)))];
  const emailSet = new Set(emails);
  const [prospects, inquiries] = emails.length ? await Promise.all([
    bundle?.prospects ? bundle.prospects.filter((row) => emailSet.has(row.email)) : ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name phone').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name phone').lean(),
  ]) : [[], []];
  const prospectBy = new Map(prospects.map((row) => [String(row.email || '').toLowerCase(), row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  return extra.map((row) => {
    const email = normalEmail(row.email);
    const campaign = campaigns.find((item) => item.key === row.campaign_key) || null;
    const release = releaseByKey.get(row.campaign_key);
    const prospect = prospectBy.get(email);
    const inquiry = inquiryBy.get(email);
    const steps = campaign ? stepsFor(campaign) : [];
    const step = steps[row.step_index];
    return {
      email,
      name: (prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '') || inquiry?.full_name || row.first_name || '',
      phone: prospect?.phone || inquiry?.phone || '',
      role: roleByKey[row.campaign_key],
      campaign_key: row.campaign_key,
      campaign_status: releaseState(release),
      status: row.status,
      held: Boolean(row.held),
      enrolled: true,
      consented: true,
      consent_basis: '',
      step_day: step ? step.day + 1 : null,
      step_number: step ? roleStepNumber(row) : null,
      steps_total: row.clicked ? steps.length : 6,
      added_at: row.createdAt,
      joined_at: row.createdAt,
    };
  });
}

export function mergeGlobalContactRows(prospectRows, extraRows) {
  const rank = (row) => {
    if (row?.status === 'active' || row?.status === 'paused') return 3;
    if (row?.enrolled) return 2;
    return 1;
  };
  const stamp = (row) => new Date(row?.joined_at || row?.added_at || 0).getTime();
  const byEmail = new Map();
  for (const row of [...(prospectRows || []), ...(extraRows || [])]) {
    const email = normalEmail(row?.email);
    if (!email) continue;
    const current = byEmail.get(email);
    if (!current) {
      byEmail.set(email, { ...row, email });
      continue;
    }
    const nextRank = rank(row);
    const currentRank = rank(current);
    if (nextRank > currentRank || (nextRank === currentRank && stamp(row) >= stamp(current))) {
      byEmail.set(email, { ...row, email, name: row.name || current.name, phone: row.phone || current.phone });
    } else if (!current.name && row.name) {
      byEmail.set(email, { ...current, name: row.name, phone: current.phone || row.phone });
    }
  }
  return [...byEmail.values()];
}

export function newContactCounts(rows) {
  const counts = { realtors: 0, mortgage_brokers: 0, lawyers: 0, clients: 0 };
  for (const row of rows) if (!row.enrolled && row.consented && row.campaign_key) counts[row.campaign_key] = (counts[row.campaign_key] || 0) + 1;
  return counts;
}
