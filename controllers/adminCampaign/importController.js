import crypto from 'crypto';
import mongoose from 'mongoose';
import ProspectContact from '../../models/ProspectContact.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import { CAMPAIGNS, batchCampaignName, importedCampaign, newBatchCampaign, resolveCampaign } from '../../services/campaign/campaignCatalog.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { canonicalCampaignRole, existingImportPatch, normalizeImportRow } from '../../services/campaign/prospectImport.js';
import { consentIsCurrent } from '../../services/campaign/campaignCore.js';
import { classifySelection, prospectsForSelection, selectionEmails, selectionLimitMessage } from '../../services/campaign/selectionPlan.js';
import { normalEmail } from './helpers.js';
import { startBatchCampaign } from './lifecycleController.js';
import { clearCampaignStatsCache } from '../../services/campaign/campaignStats.js';

const ACTIVE_STATUSES = ['active', 'paused'];

export async function adminImportProspects(req, res) {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (rows.length > 500) {
    return res.status(400).json({ success: false, message: 'Send 500 rows or fewer. Continue the same import with the same import id.' });
  }
  const baseName = String(req.body?.campaign_name || '').trim().slice(0, 80);
  const importId = String(req.body?.import_id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const campaignKey = String(req.body?.campaign_key || '').trim();
  let fixed = null;
  if (campaignKey) {
    fixed = await resolveCampaign(campaignKey);
    if (!fixed?.import_batch) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  }
  const targets = new Map();
  const given = req.body?.campaign_keys && typeof req.body.campaign_keys === 'object' ? req.body.campaign_keys : {};
  const savedKeys = importId ? (await mongoose.connection.collection('job_locks').findOne({ _id: `import:${importId}` }))?.campaign_keys || {} : {};
  if (!fixed) {
    for (const [role, key] of Object.entries(savedKeys)) {
      if (given[role]) continue;
      const found = await resolveCampaign(String(key || ''));
      if (found?.import_batch && found.role === role) targets.set(role, { campaign: found, fresh: null, contacts: 0 });
    }
    for (const [role, key] of Object.entries(given)) {
      const found = await resolveCampaign(String(key || ''));
      if (found?.import_batch && found.role === role) targets.set(role, { campaign: found, fresh: null, contacts: 0 });
    }
  }
  const targetFor = async (role) => {
    if (fixed) {
      if (!targets.has(fixed.role)) targets.set(fixed.role, { campaign: fixed, fresh: null, contacts: 0, createdNow: false });
      return targets.get(fixed.role);
    }
    if (!targets.has(role)) {
      const fresh = newBatchCampaign('imp', role, batchCampaignName(baseName, role, 'import'));
      await CampaignRelease.create(fresh);
      targets.set(role, { campaign: importedCampaign(fresh), fresh: null, contacts: 0, createdNow: true });
      if (importId) {
        const campaign_keys = Object.fromEntries([...targets.entries()].map(([savedRole, target]) => [savedRole, target.campaign.key]));
        await mongoose.connection.collection('job_locks').updateOne({ _id: `import:${importId}` }, { $set: { campaign_keys, updated_at: new Date() } }, { upsert: true });
      }
    }
    return targets.get(role);
  };
  const batchEmails = [...new Set(rows.map((row) => normalEmail(row?.email)).filter(Boolean))];
  const [suppressedRows, knownProspects, activeEnrollments, existingInquiries] = batchEmails.length ? await Promise.all([
    EmailSuppression.find({ email: { $in: batchEmails } }).select('email').lean(),
    ProspectContact.find({ email: { $in: batchEmails } }).select('email consent_basis consent_at').lean(),
    EmailCampaignEnrollment.find({ email: { $in: batchEmails }, status: { $in: ACTIVE_STATUSES } }).select('email role').lean(),
    EnterpriseInquiry.find({ email: { $in: batchEmails } }).select('_id email phone full_name email_opted_out').lean(),
  ]) : [[], [], [], []];
  const suppressedSet = new Set(suppressedRows.map((row) => normalEmail(row.email)));
  const knownByEmail = new Map(knownProspects.map((row) => [normalEmail(row.email), row]));
  const activeSet = new Set(activeEnrollments.map((row) => normalEmail(row.email)));
  const activeRoleByEmail = new Map(activeEnrollments.map((row) => [normalEmail(row.email), canonicalCampaignRole(row.role) || row.role || '']));
  const optedOutSet = new Set(existingInquiries.filter((row) => row.email_opted_out).map((row) => normalEmail(row.email)));
  const inquiryByEmail = new Map(existingInquiries.map((row) => [normalEmail(row.email), row]));
  const previewOnly = req.body?.preview === true;
  let imported = 0;
  let linked = 0;
  let newContacts = 0;
  let existingContacts = 0;
  let alreadyInCampaign = 0;
  let failed = 0;
  const skipped = { email: 0, suppressed: 0, role: 0, consent: 0 };
  const byRole = { agent: 0, mortgage_broker: 0, lawyer: 0, client: 0 };
  const newByRole = { agent: 0, mortgage_broker: 0, lawyer: 0, client: 0 };
  const seenInRequest = new Set();
  if (previewOnly) {
    const seen = new Set();
    for (const row of rows) {
      const parsed = normalizeImportRow(fixed ? { ...row, role: fixed.role } : row);
      if (!parsed.ok) {
        skipped[parsed.reason] += 1;
        continue;
      }
      if (seen.has(parsed.email)) continue;
      seen.add(parsed.email);
      if (suppressedSet.has(parsed.email) || optedOutSet.has(parsed.email)) {
        skipped.suppressed += 1;
        continue;
      }
      const inCampaign = activeSet.has(parsed.email);
      const known = knownByEmail.has(parsed.email);
      if (inCampaign) alreadyInCampaign += 1;
      if (known || inCampaign) existingContacts += 1;
      else {
        newContacts += 1;
        newByRole[parsed.role] += 1;
      }
      byRole[parsed.role] += 1;
    }
    return res.json({ success: true, data: { preview: true, received: rows.length, new_contacts: newContacts, added: newContacts, existing: existingContacts, already_in_campaign: alreadyInCampaign, skipped, by_role: byRole, new_by_role: newByRole } });
  }
  for (const row of rows) {
    try {
    const parsed = normalizeImportRow(fixed ? { ...row, role: fixed.role } : row);
    if (!parsed.ok) {
      skipped[parsed.reason] += 1;
      continue;
    }
    if (suppressedSet.has(parsed.email) || optedOutSet.has(parsed.email)) {
      skipped.suppressed += 1;
      continue;
    }
    const known = knownByEmail.get(parsed.email) || null;
    if (seenInRequest.has(parsed.email)) continue;
    seenInRequest.add(parsed.email);
    const inCampaign = activeSet.has(parsed.email);
    const enrolled = !known && inCampaign;
    if (inCampaign) alreadyInCampaign += 1;
    if (known || enrolled) {
      const patch = existingImportPatch(parsed, known);
      const update = {};
      if (Object.keys(patch).length) update.$set = patch;
      if (enrolled) {
        update.$setOnInsert = {
          role: activeRoleByEmail.get(parsed.email) || parsed.role,
          source: 'import',
        };
      }
      if (Object.keys(update).length) await ProspectContact.updateOne({ email: parsed.email }, update, { upsert: true });
      knownByEmail.set(parsed.email, { ...(known || {}), email: parsed.email, consent_basis: known?.consent_basis || parsed.basis, consent_at: known?.consent_at || parsed.consentAt });
      existingContacts += 1;
    } else {
      const target = await targetFor(parsed.role);
      await ProspectContact.updateOne(
        { email: parsed.email },
        { $set: {
          first_name: parsed.first_name,
          last_name: parsed.last_name,
          phone: parsed.phone,
          role: parsed.role,
          region: parsed.region,
          consent_basis: parsed.basis,
          consent_at: parsed.consentAt,
          source: 'import',
          import_batch: target.campaign.import_batch,
        } },
        { upsert: true },
      );
      knownByEmail.set(parsed.email, { email: parsed.email, consent_basis: parsed.basis, consent_at: parsed.consentAt });
      target.contacts += 1;
      newContacts += 1;
      newByRole[parsed.role] += 1;
    }
    const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ');
    const existing = inquiryByEmail.get(parsed.email) || null;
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
      inquiryByEmail.set(parsed.email, { _id: createdInquiry._id, email: parsed.email, full_name: fullName, phone: parsed.phone });
      linked += 1;
    } else {
      const patch = {};
      if (!existing.full_name && fullName) patch.full_name = fullName;
      if (!existing.phone && parsed.phone) patch.phone = parsed.phone;
      if (Object.keys(patch).length) {
        await EnterpriseInquiry.updateOne({ _id: existing._id }, { $set: patch });
        inquiryByEmail.set(parsed.email, { ...existing, ...patch });
      }
      linked += 1;
    }
    imported += 1;
    byRole[parsed.role] += 1;
    } catch {
      failed += 1;
    }
  }
  const campaigns = [];
  for (const target of targets.values()) {
    if (!target.contacts) {
      if (target.createdNow && target.campaign?.key) await CampaignRelease.deleteOne({ key: target.campaign.key, status: 'draft' });
      continue;
    }
    campaigns.push({ key: target.campaign.key, name: target.campaign.name, role: target.campaign.role, contacts: target.contacts, created: Boolean(target.createdNow) });
  }
  if (importId) {
    const campaign_keys = Object.fromEntries([...targets.entries()].map(([role, target]) => [role, target.campaign.key]));
    await mongoose.connection.collection('job_locks').updateOne({ _id: `import:${importId}` }, { $set: { campaign_keys, updated_at: new Date() } }, { upsert: true });
  }
  clearCampaignStatsCache();
  return res.json({ success: true, data: { imported, linked, skipped, failed, received: rows.length, processed: rows.length, by_role: byRole, new_by_role: newByRole, new_contacts: newContacts, added: newContacts, updated: existingContacts, existing: existingContacts, already_in_campaign: alreadyInCampaign, campaigns } });
}

export async function adminCampaignFromContacts(req, res) {
  const emails = selectionEmails(req.body?.emails);
  const limitMessage = selectionLimitMessage(emails);
  if (limitMessage) return res.status(400).json({ success: false, message: limitMessage });
  const baseName = String(req.body?.name || '').trim().slice(0, 80);
  const allowedRoles = new Set(CAMPAIGNS.map((item) => item.role));
  const [prospects, running, enrollments, suppressedRows, optedOutRows] = await Promise.all([
    ProspectContact.find({ email: { $in: emails } }).select('email role consent_basis consent_at first_name last_name phone').lean(),
    EmailCampaignEnrollment.find({ email: { $in: emails }, status: { $in: ACTIVE_STATUSES } }).select('email').lean(),
    EmailCampaignEnrollment.find({ email: { $in: emails }, journey: 'acquisition' }).select('email role first_name createdAt').lean(),
    EmailSuppression.find({ email: { $in: emails } }).select('email').lean(),
    EnterpriseInquiry.find({ email: { $in: emails }, email_opted_out: true }).select('email').lean(),
  ]);
  const busy = new Set(running.map((row) => normalEmail(row.email)));
  const suppressed = new Set([...suppressedRows, ...optedOutRows].map((row) => normalEmail(row.email)));
  const mappedProspects = prospectsForSelection(prospects, enrollments);
  const { groups, skipped } = classifySelection(emails, mappedProspects, busy, allowedRoles, consentIsCurrent, Date.now(), suppressed);
  const previewCampaigns = [...groups.entries()].map(([role, list]) => ({ role, name: batchCampaignName(baseName, role, 'selection'), contacts: list.length }));
  if (req.body?.preview === true) {
    return res.json({ success: true, data: { campaigns: previewCampaigns, skipped } });
  }
  const operationId = String(req.body?.operation_id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const fingerprint = crypto.createHash('sha256').update(`${baseName}|${req.body?.start === true ? '1' : '0'}|${[...emails].sort().join(',')}`).digest('hex');
  const lockId = `from-contacts:${operationId || fingerprint}`;
  const locks = mongoose.connection.collection('job_locks');
  const prior = await locks.findOne({ _id: lockId });
  if (prior?.result) return res.json(prior.result);
  try {
    await locks.findOneAndUpdate(
      { _id: lockId, started_at: { $lt: new Date(Date.now() - 60 * 1000) } },
      { $set: { started_at: new Date() } },
      { upsert: true },
    );
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, message: 'This campaign is already being created. Wait a moment, then retry.' });
    throw error;
  }
  const progress = prior?.progress && typeof prior.progress === 'object' ? { ...prior.progress } : {};
  if (!groups.size) {
    await locks.deleteOne({ _id: lockId });
    return res.status(400).json({ success: false, message: 'None of these contacts can start a new campaign. They are already in a running campaign, lack current consent, or are not saved contacts.', data: { skipped } });
  }
  const campaigns = [];
  try {
    for (const [role, list] of groups) {
      const saved = progress[role];
      if (saved?.assigned) {
        campaigns.push(saved.campaign);
        continue;
      }
      let fresh = saved?.campaign;
      if (!fresh) {
        const created = newBatchCampaign('sel', role, batchCampaignName(baseName, role, 'selection'));
        await CampaignRelease.create(created);
        fresh = { key: created.key, name: created.name, role, contacts: list.length, status: 'draft', import_batch: created.import_batch };
        progress[role] = { assigned: false, campaign: fresh };
        await locks.updateOne({ _id: lockId }, { $set: { progress } });
      }
      try {
        const selected = mappedProspects.filter((row) => list.includes(row.email));
        for (const row of selected) {
          await ProspectContact.updateOne(
            { email: row.email },
            {
              $set: { import_batch: fresh.import_batch },
              $setOnInsert: {
                role,
                first_name: row.first_name || '',
                last_name: row.last_name || '',
                phone: row.phone || '',
                consent_basis: row.consent_basis || 'account',
                consent_at: row.consent_at || new Date(),
                source: 'selection',
              },
            },
            { upsert: true },
          );
        }
      } catch (error) {
        await CampaignRelease.deleteOne({ key: fresh.key });
        delete progress[role];
        await locks.updateOne({ _id: lockId }, { $set: { progress, started_at: new Date(0) } });
        throw error;
      }
      const campaign = { key: fresh.key, name: fresh.name, role, contacts: list.length, status: 'draft' };
      progress[role] = { assigned: true, campaign };
      await locks.updateOne({ _id: lockId }, { $set: { progress } });
      campaigns.push(campaign);
    }
    const started = [];
    if (req.body?.start === true) {
      for (const item of campaigns) started.push(await startBatchCampaign(item.key));
    }
    const payload = { success: true, data: { campaigns, skipped, ...(started.length ? { started } : {}) } };
    await locks.updateOne({ _id: lockId }, { $set: { result: payload, finished_at: new Date() } });
    return res.json(payload);
  } catch (error) {
    if (!Object.keys(progress).length) await locks.deleteOne({ _id: lockId });
    else await locks.updateOne({ _id: lockId }, { $set: { started_at: new Date(0), progress } });
    throw error;
  }
}
