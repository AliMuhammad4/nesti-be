import { consentIsCurrent } from './campaignCore.js';

export const ROLE_ALIASES = {
  agent: 'agent',
  realtor: 'agent',
  realtors: 'agent',
  real_estate_agent: 'agent',
  mortgage_broker: 'mortgage_broker',
  mortgage_brokers: 'mortgage_broker',
  broker: 'mortgage_broker',
  lawyer: 'lawyer',
  lawyers: 'lawyer',
  real_estate_lawyer: 'lawyer',
  client: 'client',
  clients: 'client',
  investor: 'client',
  buyer: 'client',
  home_buyer: 'client',
  seller: 'client',
};

export function canonicalCampaignRole(role) {
  const roleKey = String(role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ROLE_ALIASES[roleKey] || '';
}

export function normalizeImportRow(row = {}, now = Date.now()) {
  const email = String(row.email || '').trim().toLowerCase();
  if (!email || !email.includes('@') || email.startsWith('@') || email.endsWith('@')) {
    return { ok: false, reason: 'email' };
  }
  const role = canonicalCampaignRole(row.role);
  if (!role) return { ok: false, reason: 'role' };
  const basis = ['express', 'implied', 'account'].includes(row.consent_basis) ? row.consent_basis : '';
  const consentAt = row.consent_at ? new Date(row.consent_at) : null;
  if (!basis || !consentAt || Number.isNaN(consentAt.getTime()) || !consentIsCurrent({ consent_basis: basis, consent_at: consentAt }, now)) {
    return { ok: false, reason: 'consent' };
  }
  return {
    ok: true,
    email,
    role,
    basis,
    consentAt,
    first_name: String(row.first_name || '').trim().slice(0, 80),
    last_name: String(row.last_name || '').trim().slice(0, 80),
    phone: String(row.phone || '').trim().slice(0, 40),
    region: String(row.region || '').trim().slice(0, 80),
    company: String(row.company || row.company_name || '').trim().slice(0, 120),
  };
}

export function existingImportPatch(parsed, known) {
  const patch = {};
  if (!known?.consent_basis) patch.consent_basis = parsed.basis;
  if (!known?.consent_at) patch.consent_at = parsed.consentAt;
  if (parsed.first_name) patch.first_name = parsed.first_name;
  if (parsed.last_name) patch.last_name = parsed.last_name;
  if (parsed.phone) patch.phone = parsed.phone;
  if (parsed.region) patch.region = parsed.region;
  return patch;
}
