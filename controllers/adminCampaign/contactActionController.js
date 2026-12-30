import crypto from 'crypto';
import { importedBatches, resolveCampaign } from '../../services/campaign/campaignCatalog.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { isSuppressed, recordCampaignEvent } from '../../services/campaign/campaignLedger.js';
import { consentIsCurrent } from '../../services/campaign/campaignCore.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { greetingName } from '../../services/campaign/contactName.js';
import { normalizeImportRow } from '../../services/campaign/prospectImport.js';
import { activeElsewhere, OPEN_ENROLLMENT, roleMismatch, sendBlockReason } from '../../services/campaign/campaignEligibility.js';
import { campaignNotFound, normalEmail, blockedEmails } from './helpers.js';
import { clearCampaignStatsCache } from '../../services/campaign/campaignStats.js';

export async function enrollCampaignContacts(campaign, release, only = '') {
  const scope = campaign.import_batch ? { import_batch: campaign.import_batch } : { role: campaign.role, import_batch: { $nin: await importedBatches() } };
  const prospects = await ProspectContact.find({ ...scope, consent_basis: { $in: ['express', 'implied', 'account'] }, ...(only ? { email: only } : {}) }).lean();
  const now = Date.now();
  const eligible = prospects.filter((row) => consentIsCurrent(row, now));
  const emails = eligible.map((row) => normalEmail(row.email)).filter(Boolean);
  const [existing, users, optedOut, inquiries, blocked, elsewhere] = emails.length ? await Promise.all([
    EmailCampaignEnrollment.find({ campaign_key: campaign.key, email: { $in: emails } }).select('email status stop_reason').lean(),
    User.find({ email: { $in: emails } }).select('email _id role').lean(),
    EnterpriseInquiry.find({ email: { $in: emails }, email_opted_out: true }).select('email').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email _id').lean(),
    blockedEmails(emails),
    EmailCampaignEnrollment.find({ campaign_key: { $ne: campaign.key }, email: { $in: emails }, status: { $in: OPEN_ENROLLMENT } }).select('email').lean(),
  ]) : [[], [], [], [], new Set(), []];
  const elsewhereSet = new Set(elsewhere.map((row) => String(row.email || '').toLowerCase()));
  const enrolledSet = new Set(existing.filter((row) => !(row.status === 'stopped' && row.stop_reason === 'campaign_ended')).map((row) => row.email));
  const endedSet = new Set(existing.filter((row) => row.status === 'stopped' && row.stop_reason === 'campaign_ended').map((row) => normalEmail(row.email)));
  const userByEmail = new Map(users.map((row) => [String(row.email || '').toLowerCase(), row]));
  const optedOutSet = new Set(optedOut.map((row) => String(row.email || '').toLowerCase()));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row._id]));
  let enrolled = 0;
  const skipped = { already_in_campaign: 0, signed_up: 0, blocked: 0, in_other_campaign: 0 };
  const seen = new Set();
  const toInsert = [];
  const startedAt = new Date();
  for (const row of eligible) {
    const email = normalEmail(row.email);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    if (endedSet.has(email)) {
      skipped.already_in_campaign += 1;
      continue;
    }
    if (enrolledSet.has(email)) {
      skipped.already_in_campaign += 1;
      continue;
    }
    const account = userByEmail.get(email);
    if (account) {
      const reason = await sendBlockReason({ email, userId: account._id, campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: true });
      if (reason === 'paid') {
        skipped.signed_up += 1;
        continue;
      }
      if (reason) {
        skipped.blocked += 1;
        continue;
      }
    }
    if (blocked.has(email) || optedOutSet.has(email)) {
      skipped.blocked += 1;
      continue;
    }
    if (elsewhereSet.has(email)) {
      skipped.in_other_campaign += 1;
      continue;
    }
    if (roleMismatch(userByEmail.get(email)?.role, campaign.role)) {
      skipped.wrong_role = (skipped.wrong_role || 0) + 1;
      continue;
    }
    const named = greetingName(row.first_name);
    toInsert.push({
      campaign_key: campaign.key,
      email,
      inquiry_id: inquiryBy.get(email) || null,
      user_id: userByEmail.get(email)?._id || null,
      role: campaign.role,
      first_name: named === 'there' ? '' : named,
      region: row.region || '',
      variant: crypto.createHash('sha256').update(email).digest()[0] % 2 === 0 ? 'a' : 'b',
      step_index: 0,
      status: release.paused ? 'paused' : 'active',
      journey: 'acquisition',
      next_send_at: startedAt,
    });
  }
  if (toInsert.length) {
    try {
      const inserted = await EmailCampaignEnrollment.insertMany(toInsert, { ordered: false });
      enrolled = inserted.length;
    } catch (error) {
      if (!error?.writeErrors?.length) throw error;
      enrolled = Number(error.insertedDocs?.length || 0);
      const dupEmails = error.writeErrors.map((err) => toInsert[err.index]?.email).filter(Boolean);
      const nonDup = error.writeErrors.find((err) => err.code !== 11000);
      if (nonDup) throw error;
      const existingNow = dupEmails.length
        ? new Set((await EmailCampaignEnrollment.find({ campaign_key: campaign.key, email: { $in: dupEmails } }).select('email').lean()).map((r) => normalEmail(r.email)))
        : new Set();
      for (const email of dupEmails) {
        if (existingNow.has(email)) skipped.already_in_campaign += 1;
        else skipped.in_other_campaign += 1;
      }
    }
  }
  return { enrolled, skipped, paused: Boolean(release.paused) };
}

export async function adminCampaignEnrollNew(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  if (!release || release.status !== 'live' || release.ended) return res.status(400).json({ success: false, message: release?.ended ? 'This campaign has ended. Start it again first.' : 'Launch the campaign before starting it for new contacts.' });
  if (release.paused) return res.status(400).json({ success: false, message: 'This campaign is paused. Resume it before starting it for new contacts.' });
  const result = await enrollCampaignContacts(campaign, release, normalEmail(req.body?.email));
  clearCampaignStatsCache();
  return res.json({ success: true, data: result });
}

const CONTACT_ACTIONS = ['pause', 'resume', 'stop', 'reenroll'];

const REENROLL_BLOCKS = {
  suppressed: 'This contact unsubscribed, bounced or reported spam, so they can’t be re-enrolled.',
  opted_out: 'This contact unsubscribed, so they can’t be re-enrolled.',
  paid: 'This contact is a paying customer, so campaign emails stay stopped.',
  signed_up: 'This contact has signed up, so campaign emails stay stopped.',
  no_consent: 'This contact’s consent has expired, so they can’t be re-enrolled.',
  in_other_campaign: 'This contact is already in another running campaign.',
};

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
  const reason = await sendBlockReason({ email: row.email, userId: row.user_id, campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: Boolean(row.user_id) });
  if (reason) return REENROLL_BLOCKS[reason] || 'This contact can’t be re-enrolled.';
  await row.updateOne({ $set: { status: pausedCampaign ? 'paused' : 'active', step_index: 0, clicked: false, held: false, stopped_by_admin: false, stop_reason: '', next_send_at: new Date() }, $inc: { enrollment_cycle: 1 } });
  await recordCampaignEvent({ campaign_id: campaign.key, email: row.email, kind: 'restarted', detail: 'admin' }).catch(() => {});
  return '';
}

export async function adminCampaignContactAction(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const action = String(req.body?.action || '');
  if (!CONTACT_ACTIONS.includes(action)) return res.status(400).json({ success: false, message: 'Choose pause, resume, stop or re-enroll.' });
  const emails = [...new Set((Array.isArray(req.body?.emails) ? req.body.emails : [req.body?.email]).map((email) => normalEmail(email)).filter(Boolean))].slice(0, 200);
  if (!emails.length) return res.status(400).json({ success: false, message: 'Choose at least one contact.' });
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  let updated = 0;
  const skipped = [];
  const enrollments = await EmailCampaignEnrollment.find({ campaign_key: campaign.key, email: { $in: emails } });
  const enrollmentBy = new Map(enrollments.map((row) => [normalEmail(row.email), row]));
  for (const email of emails) {
    const row = enrollmentBy.get(email);
    if (!row) {
      skipped.push({ email, reason: 'Contact not found in this campaign.' });
      continue;
    }
    const reason = await applyContactAction(campaign, release, row, action);
    if (reason) skipped.push({ email, reason });
    else updated += 1;
  }
  if (emails.length === 1 && skipped.length) return res.status(400).json({ success: false, message: skipped[0].reason });
  clearCampaignStatsCache();
  return res.json({ success: true, data: { updated, skipped } });
}

export async function adminCampaignAddContact(req, res) {
  const campaign = await resolveCampaign(req.params.key);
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
  const [enrolled, knownProspect] = await Promise.all([
    EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email: parsed.email }).select('status').lean(),
    ProspectContact.findOne({ email: parsed.email }).select('role import_batch consent_basis consent_at').lean(),
  ]);
  const patch = {};
  if (!knownProspect) {
    patch.role = parsed.role;
    patch.consent_basis = parsed.basis;
    patch.consent_at = parsed.consentAt;
    patch.source = 'import';
    if (campaign.import_batch) patch.import_batch = campaign.import_batch;
  } else {
    if (!knownProspect.consent_basis) patch.consent_basis = parsed.basis;
    if (!knownProspect.consent_at) patch.consent_at = parsed.consentAt;
  }
  if (parsed.first_name) patch.first_name = parsed.first_name;
  if (parsed.last_name) patch.last_name = parsed.last_name;
  if (parsed.phone) patch.phone = parsed.phone;
  if (parsed.region) patch.region = parsed.region;
  if (Object.keys(patch).length) await ProspectContact.updateOne({ email: parsed.email }, { $set: patch }, { upsert: true });
  const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ');
  const existing = await EnterpriseInquiry.findOne({ email: parsed.email }).select('_id phone full_name').lean();
  let inquiryId = existing?._id || null;
  if (!existing) {
    const createdInquiry = await EnterpriseInquiry.create({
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
    inquiryId = createdInquiry._id;
  } else {
    const inquiryPatch = {};
    if (!existing.full_name && fullName) inquiryPatch.full_name = fullName;
    if (!existing.phone && parsed.phone) inquiryPatch.phone = parsed.phone;
    if (Object.keys(inquiryPatch).length) await EnterpriseInquiry.updateOne({ _id: existing._id }, { $set: inquiryPatch });
  }
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  let joined = false;
  const otherCampaign = !enrolled && await activeElsewhere(parsed.email, campaign.key);
  const account = await User.findOne({ email: parsed.email }).select('_id role').lean();
  const accountBlock = account?.role && roleMismatch(account.role, campaign.role)
    ? 'wrong_role'
    : account
      ? await sendBlockReason({ email: parsed.email, userId: account._id, campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: true })
      : '';
  if (!enrolled && !otherCampaign && release?.status === 'live' && !release.ended && !accountBlock) {
    try {
      await EmailCampaignEnrollment.create({
        campaign_key: campaign.key,
        email: parsed.email,
        user_id: account?._id || null,
        inquiry_id: inquiryId,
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
  clearCampaignStatsCache();
  return res.json({ success: true, data: { saved: true, joined, already_enrolled: Boolean(enrolled), in_other_campaign: Boolean(otherCampaign), live: release?.status === 'live' && !release.ended } });
}


export async function adminRemoveInvalidContacts(req, res) {
  const raw = Array.isArray(req.body?.emails) ? req.body.emails : req.body?.email ? [req.body.email] : [];
  const emails = [...new Set(raw.map((item) => normalEmail(item)).filter(Boolean))];
  if (!emails.length) {
    return res.status(400).json({ success: false, message: 'Provide at least one contact email to remove.' });
  }
  const totals = { enrollments: 0, prospects: 0, deliveries: 0, events: 0 };
  const accounts = new Set();
  for (let offset = 0; offset < emails.length; offset += 500) {
    const chunk = emails.slice(offset, offset + 500);
    for (const row of await User.find({ email: { $in: chunk } }).select('email').lean()) accounts.add(normalEmail(row.email));
    const [enrollmentRes, prospectRes, deliveryRes, eventRes] = await Promise.all([
      EmailCampaignEnrollment.deleteMany({ email: { $in: chunk } }),
      ProspectContact.deleteMany({ email: { $in: chunk } }),
      EmailDelivery.deleteMany({ recipient: { $in: chunk }, source: 'campaign' }),
      CampaignEvent.deleteMany({ email: { $in: chunk } }),
    ]);
    totals.enrollments += enrollmentRes.deletedCount || 0;
    totals.prospects += prospectRes.deletedCount || 0;
    totals.deliveries += deliveryRes.deletedCount || 0;
    totals.events += eventRes.deletedCount || 0;
  }
  const suppressionWrite = emails.length
    ? await EmailSuppression.bulkWrite(emails.map((email) => ({
      updateOne: {
        filter: { email },
        update: { $setOnInsert: { email, reason: 'bounce', source: 'admin_remove' } },
        upsert: true,
      },
    })), { ordered: false }).catch(() => null)
    : null;
  const suppressed = suppressionWrite?.upsertedCount || 0;
  clearCampaignStatsCache();
  return res.json({
    success: true,
    data: {
      removed: emails.length,
      enrollments_removed: totals.enrollments,
      prospects_removed: totals.prospects,
      deliveries_removed: totals.deliveries,
      events_removed: totals.events,
      suppressed,
      accounts_kept: accounts.size,
    },
  });
}
