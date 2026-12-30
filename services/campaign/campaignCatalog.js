import crypto from 'crypto';
import { defaultCampaignContent } from './campaignCopy.js';
import CampaignRelease from '../../models/CampaignRelease.js';

const DAY = 24 * 60 * 60 * 1000;

const STEPS = [
  { day: 0, id: 'd1', subject: 'The industry has changed. Have you?', cta: 'Discover My Membership', theme: 'opener' },
  { day: 2, id: 'd3', subject: 'The cost of doing everything manually', cta: 'Compare Memberships', theme: 'manual' },
  { day: 4, id: 'd5', subject: 'Meet RAVI, the AI that never clocks out', cta: 'Unlock AI Tools', theme: 'ravi' },
  { day: 6, id: 'd7', subject: 'Your next client or professional connection', cta: 'Unlock My Matches', theme: 'matches' },
  { day: 8, id: 'd9', subject: 'Premium storefronts and property planning', cta: 'Explore Premium Features', theme: 'premium' },
  { day: 10, id: 'd11', subject: 'Compare Nesti memberships', cta: 'Choose My Membership', theme: 'compare' },
  { day: 12, id: 'd13', subject: 'See what each membership includes', cta: 'Unlock My Recommended Plan', theme: 'value' },
  { day: 14, id: 'd15', subject: 'Save 20% with annual billing', cta: 'Claim My 20% Savings', theme: 'annual' },
  { day: 16, id: 'd17', subject: 'Experience Nesti before committing', cta: 'Start My Trial', theme: 'trial' },
  { day: 18, id: 'd19', subject: 'Your questions, answered', cta: 'Find My Ideal Membership', theme: 'objections' },
  { day: 20, id: 'd21', subject: 'A personal invitation from Ravinna Raveenthiran', cta: 'Become a Nesti Member', theme: 'founder' },
];

export const CAMPAIGNS = [
  { key: 'realtors', role: 'agent', audience: 'professional', recommended: 'standard', page: '/real-estate-agents' },
  { key: 'mortgage_brokers', role: 'mortgage_broker', audience: 'professional', recommended: 'standard', page: '/mortgage-brokers' },
  { key: 'lawyers', role: 'lawyer', audience: 'professional', recommended: 'standard', page: '/real-estate-lawyers' },
  { key: 'clients', role: 'client', audience: 'client', recommended: 'plus', page: '/clients' },
];

export function campaignByKey(key) {
  return CAMPAIGNS.find((row) => row.key === key) || null;
}

export const CAMPAIGN_NAMES = { realtors: 'Agents', mortgage_brokers: 'Brokers', lawyers: 'Lawyers', clients: 'Clients' };

export function importedCampaign(release) {
  const base = CAMPAIGNS.find((row) => row.role === release?.role);
  if (!release?.key || !release.import_batch || !base) return null;
  return { ...base, key: release.key, name: release.name || release.key, base_key: base.key, import_batch: release.import_batch, type: String(release.key).startsWith('sel_') ? 'selection' : 'import' };
}

let importedCache = null;
let importedCacheAt = 0;
const CATALOG_CACHE_MS = 15 * 1000;

export function clearCatalogCache() {
  importedCache = null;
  importedCacheAt = 0;
}

export async function importedCampaigns() {
  if (importedCache && Date.now() - importedCacheAt < CATALOG_CACHE_MS) return importedCache;
  const rows = await CampaignRelease.find({ import_batch: { $nin: ['', null] } }).sort({ createdAt: 1 }).lean();
  importedCache = rows.map(importedCampaign).filter(Boolean);
  importedCacheAt = Date.now();
  return importedCache;
}

export async function importedBatches() {
  return (await importedCampaigns()).map((row) => row.import_batch);
}

export async function allCampaigns() {
  return [...CAMPAIGNS, ...(await importedCampaigns())];
}

export async function resolveCampaign(key) {
  const fixed = campaignByKey(key);
  if (fixed) return fixed;
  const value = String(key || '');
  if (!value) return null;
  return importedCampaign(await CampaignRelease.findOne({ key: value }).lean());
}

export function roleLabel(role) {
  const base = CAMPAIGNS.find((row) => row.role === role);
  return base ? CAMPAIGN_NAMES[base.key] : String(role || '');
}

export function batchCampaignName(baseName, role, kind) {
  const label = roleLabel(role);
  const base = String(baseName || '').trim().slice(0, 80);
  if (base) return `${base} · ${label}`;
  const day = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Karachi' });
  return `${label} ${kind} · ${day}`;
}

export function newBatchCampaign(prefix, role, name) {
  const batch = crypto.randomBytes(6).toString('hex');
  return { key: `${prefix}_${batch}`, name, role, import_batch: batch, status: 'draft' };
}

export function campaignLabel(campaign) {
  return campaign?.name || CAMPAIGN_NAMES[campaign?.key] || campaign?.key || '';
}

export function stepsFor(campaign) {
  return STEPS.map((step) => ({
    ...step,
    cta: campaign.audience === 'client' && step.id === 'd17' ? 'Join Free' : step.cta,
    subject: defaultCampaignContent(campaign, step, 'a').subject,
  }));
}

export function nextStepDelayMs(fromIndex, toIndex) {
  const steps = STEPS;
  const from = steps[fromIndex]?.day || 0;
  const to = steps[toIndex]?.day || from;
  return Math.max(0, (to - from) * DAY);
}

export function reducedIndexes() {
  return STEPS.map((step, index) => ({ id: step.id, index })).filter((row) => ['d7', 'd15', 'd21'].includes(row.id)).map((row) => row.index);
}
