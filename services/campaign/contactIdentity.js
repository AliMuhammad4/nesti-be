import User from '../../models/User.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';

const PERSON_ROLE_LABELS = {
  agent: 'Agent',
  realtor: 'Agent',
  mortgage_broker: 'Broker',
  lawyer: 'Lawyer',
  client: 'Client',
};

const ROLE_CAMPAIGN_NAMES = {
  realtors: 'Agents',
  mortgage_brokers: 'Brokers',
  lawyers: 'Lawyers',
  clients: 'Clients',
};

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

function fullName(row) {
  return [row?.first_name, row?.last_name].filter(Boolean).join(' ').trim();
}

export function personRoleLabel(role) {
  return PERSON_ROLE_LABELS[role] || (role ? String(role).replaceAll('_', ' ') : '');
}

export function roleCampaignName(campaignKey) {
  return ROLE_CAMPAIGN_NAMES[campaignKey] || '';
}

export function pickContactName({ account, prospect, inquiry, enrollment } = {}) {
  return fullName(account)
    || fullName(prospect)
    || String(inquiry?.full_name || '').trim()
    || String(enrollment?.first_name || '').trim()
    || '';
}

export function pickContactPhone({ account, profile, prospect, inquiry } = {}) {
  return String(account?.phone || profile?.phone || prospect?.phone || inquiry?.phone || '').trim();
}

export async function loadContactIdentities(emails) {
  const addresses = [...new Set((emails || []).map(normal).filter(Boolean))];
  const identities = new Map();
  if (!addresses.length) return identities;
  const [accountRows, prospects, inquiries] = await Promise.all([
    User.aggregate([
      { $match: { email: { $in: addresses } } },
      { $project: { _id: 1, email: 1, first_name: 1, last_name: 1, phone: 1, role: 1 } },
      { $lookup: { from: ProfessionalProfile.collection.name, localField: '_id', foreignField: 'user_id', pipeline: [{ $project: { _id: 0, user_id: 1, phone: 1 } }], as: 'profiles' } },
    ]),
    ProspectContact.find({ email: { $in: addresses } }).select('email first_name last_name phone').lean(),
    EnterpriseInquiry.find({ email: { $in: addresses } }).select('email full_name phone').lean(),
  ]);
  const accounts = accountRows.map(({ profiles, ...row }) => row);
  const profiles = accountRows.flatMap((row) => row.profiles || []);
  const accountByEmail = new Map(accounts.map((row) => [normal(row.email), row]));
  const prospectByEmail = new Map(prospects.map((row) => [normal(row.email), row]));
  const inquiryByEmail = new Map();
  for (const row of inquiries) {
    const email = normal(row.email);
    if (email && !inquiryByEmail.has(email)) inquiryByEmail.set(email, row);
  }
  const profileByUser = new Map(profiles.map((row) => [String(row.user_id), row]));
  for (const email of addresses) {
    const account = accountByEmail.get(email) || null;
    const prospect = prospectByEmail.get(email) || null;
    const inquiry = inquiryByEmail.get(email) || null;
    const profile = account ? profileByUser.get(String(account._id)) || null : null;
    identities.set(email, {
      email,
      name: pickContactName({ account, prospect, inquiry }),
      phone: pickContactPhone({ account, profile, prospect, inquiry }),
      role: account?.role || prospect?.role || '',
      user_id: account?._id ? String(account._id) : '',
    });
  }
  return identities;
}
