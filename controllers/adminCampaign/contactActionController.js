import crypto from 'crypto';
import { campaignByKey } from '../../services/campaign/campaignCatalog.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import { isSuppressed, recordCampaignEvent } from '../../services/campaign/campaignLedger.js';
import { consentIsCurrent } from '../../services/campaign/campaignCore.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { greetingName } from '../../services/campaign/contactName.js';
import { normalizeImportRow } from '../../services/campaign/prospectImport.js';
import { campaignNotFound, normalEmail, blockedEmails } from './helpers.js';

export async function adminCampaignEnrollNew(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  if (!release || release.status !== 'live' || release.ended) return res.status(400).json({ success: false, message: release?.ended ? 'This campaign has ended. Start it again first.' : 'Launch the campaign before starting it for new contacts.' });
  if (release.paused) return res.status(400).json({ success: false, message: 'This campaign is paused. Resume it before starting it for new contacts.' });
  const only = normalEmail(req.body?.email);
  const prospects = await ProspectContact.find({ role: campaign.role, consent_basis: { $in: ['express', 'implied', 'account'] }, ...(only ? { email: only } : {}) }).lean();
  const now = Date.now();
  const eligible = prospects.filter((row) => consentIsCurrent(row, now));
  const emails = eligible.map((row) => normalEmail(row.email)).filter(Boolean);
  const [existing, users, optedOut, inquiries, blocked] = emails.length ? await Promise.all([
    EmailCampaignEnrollment.find({ campaign_key: campaign.key, email: { $in: emails } }).select('email').lean(),
    User.find({ email: { $in: emails } }).select('email').lean(),
    EnterpriseInquiry.find({ email: { $in: emails }, email_opted_out: true }).select('email').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email _id').lean(),
    blockedEmails(emails),
  ]) : [[], [], [], [], new Set()];
  const enrolledSet = new Set(existing.map((row) => row.email));
  const userSet = new Set(users.map((row) => String(row.email || '').toLowerCase()));
  const optedOutSet = new Set(optedOut.map((row) => String(row.email || '').toLowerCase()));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row._id]));
  let enrolled = 0;
  const skipped = { already_in_campaign: 0, signed_up: 0, blocked: 0 };
  const seen = new Set();
  for (const row of eligible) {
    const email = normalEmail(row.email);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    if (enrolledSet.has(email)) {
      skipped.already_in_campaign += 1;
      continue;
    }
    if (userSet.has(email)) {
      skipped.signed_up += 1;
      continue;
    }
    if (blocked.has(email) || optedOutSet.has(email)) {
      skipped.blocked += 1;
      continue;
    }
    const named = greetingName(row.first_name);
    try {
      await EmailCampaignEnrollment.create({
        campaign_key: campaign.key,
        email,
        inquiry_id: inquiryBy.get(email) || null,
        role: campaign.role,
        first_name: named === 'there' ? '' : named,
        region: row.region || '',
        variant: crypto.createHash('sha256').update(email).digest()[0] % 2 === 0 ? 'a' : 'b',
        step_index: 0,
        status: release.paused ? 'paused' : 'active',
        journey: 'acquisition',
        next_send_at: new Date(),
      });
      enrolled += 1;
    } catch (error) {
      if (error?.code !== 11000) throw error;
      skipped.already_in_campaign += 1;
    }
  }
  return res.json({ success: true, data: { enrolled, skipped, paused: Boolean(release.paused) } });
}

const CONTACT_ACTIONS = ['pause', 'resume', 'stop', 'reenroll'];

async function applyContactAction(campaign, release, row, action) {
  const pausedCampaign = Boolean(release?.paused || release?.ended);
  if (action === 'pause') {
    if (row.status !== 'active') return 'Only active contacts can be paused.';
    await row.updateOne({ $set: { status: 'paused', held: true } });
    return '';
  }
  if (action === 'resume') {
    if (row.status !== 'paused' || !row.held) return 'Only contacts you paused can be resumed here.';
    await row.updateOne({ $set: { status: pausedCampaign ? 'paused' : 'active', held: false } });
    return '';
  }
  if (action === 'stop') {
    if (!['active', 'paused'].includes(row.status)) return 'This contact is already stopped or finished.';
    await row.updateOne({ $set: { status: 'stopped', held: false, stopped_by_admin: true } });
    await recordCampaignEvent({ campaign_id: campaign.key, email: row.email, kind: 'stopped', detail: 'admin' }).catch(() => {});
    return '';
  }
  if (!['stopped', 'completed'].includes(row.status)) return 'Only stopped or finished contacts can be re-enrolled.';
  const blocked = await blockedEmails([row.email]);
  if (blocked.has(row.email)) return 'This contact unsubscribed, bounced or reported spam, so they can’t be re-enrolled.';
  if (!row.user_id && !row.stopped_by_admin && await User.exists({ email: row.email })) return 'This contact has signed up, so campaign emails stay stopped.';
  await row.updateOne({ $set: { status: pausedCampaign ? 'paused' : 'active', step_index: 0, clicked: false, held: false, stopped_by_admin: false, next_send_at: new Date() } });
  await recordCampaignEvent({ campaign_id: campaign.key, email: row.email, kind: 'restarted', detail: 'admin' }).catch(() => {});
  return '';
}

export async function adminCampaignContactAction(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const action = String(req.body?.action || '');
  if (!CONTACT_ACTIONS.includes(action)) return res.status(400).json({ success: false, message: 'Choose pause, resume, stop or re-enroll.' });
  const emails = [...new Set((Array.isArray(req.body?.emails) ? req.body.emails : [req.body?.email]).map((email) => normalEmail(email)).filter(Boolean))].slice(0, 200);
  if (!emails.length) return res.status(400).json({ success: false, message: 'Choose at least one contact.' });
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  let updated = 0;
  const skipped = [];
  for (const email of emails) {
    const row = await EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email });
    if (!row) {
      skipped.push({ email, reason: 'Contact not found in this campaign.' });
      continue;
    }
    const reason = await applyContactAction(campaign, release, row, action);
    if (reason) skipped.push({ email, reason });
    else updated += 1;
  }
  if (emails.length === 1 && skipped.length) return res.status(400).json({ success: false, message: skipped[0].reason });
  return res.json({ success: true, data: { updated, skipped } });
}

export async function adminCampaignAddContact(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const body = req.body || {};
  const parsed = normalizeImportRow({ ...body, role: campaign.role });
  if (!parsed.ok) {
    const message = parsed.reason === 'email' ? 'Enter a valid email.' : 'Choose a consent basis and a consent date that is still valid. Implied consent counts for 183 days.';
    return res.status(400).json({ success: false, message });
  }
  if (await isSuppressed(parsed.email) || await EnterpriseInquiry.exists({ email: parsed.email, email_opted_out: true })) {
    return res.status(400).json({ success: false, message: 'This person unsubscribed, so they can’t be added.' });
  }
  const enrolled = await EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email: parsed.email }).select('status').lean();
  await ProspectContact.updateOne(
    { email: parsed.email },
    { $set: { first_name: parsed.first_name, last_name: parsed.last_name, phone: parsed.phone, role: parsed.role, region: parsed.region, consent_basis: parsed.basis, consent_at: parsed.consentAt, source: 'import' } },
    { upsert: true },
  );
  const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ');
  const existing = await EnterpriseInquiry.findOne({ email: parsed.email }).select('_id phone full_name').lean();
  if (!existing) {
    await EnterpriseInquiry.create({
      email: parsed.email,
      full_name: fullName,
      phone: parsed.phone,
      preferred_contact: parsed.phone ? 'either' : 'email',
      interest_role: parsed.role,
      company_name: parsed.company || 'Imported contact',
      source: 'contact',
      pipeline_stage: 'new',
      message: 'Imported from a campaign list.',
      voice_pipeline: { follow_up_consent: parsed.basis === 'express', role: parsed.role, role_known: true },
    });
  } else {
    const patch = {};
    if (!existing.full_name && fullName) patch.full_name = fullName;
    if (!existing.phone && parsed.phone) patch.phone = parsed.phone;
    if (Object.keys(patch).length) await EnterpriseInquiry.updateOne({ _id: existing._id }, { $set: patch });
  }
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  let joined = false;
  if (!enrolled && release?.status === 'live' && !release.ended && !(await User.exists({ email: parsed.email }))) {
    try {
      await EmailCampaignEnrollment.create({
        campaign_key: campaign.key,
        email: parsed.email,
        inquiry_id: existing?._id || null,
        role: campaign.role,
        first_name: greetingName(parsed.first_name) === 'there' ? '' : greetingName(parsed.first_name),
        region: parsed.region,
        variant: crypto.createHash('sha256').update(parsed.email).digest()[0] % 2 === 0 ? 'a' : 'b',
        step_index: 0,
        status: release.paused ? 'paused' : 'active',
        journey: 'acquisition',
        next_send_at: new Date(),
      });
      joined = true;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  return res.json({ success: true, data: { saved: true, joined, already_enrolled: Boolean(enrolled), live: release?.status === 'live' && !release.ended } });
}
