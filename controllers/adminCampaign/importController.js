import ProspectContact from '../../models/ProspectContact.js';
import { isSuppressed } from '../../services/campaign/campaignLedger.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { normalizeImportRow } from '../../services/campaign/prospectImport.js';

export async function adminImportProspects(req, res) {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  let imported = 0;
  let linked = 0;
  const skipped = { email: 0, suppressed: 0, role: 0, consent: 0 };
  const byRole = { agent: 0, mortgage_broker: 0, lawyer: 0, client: 0 };
  for (const row of rows.slice(0, 500)) {
    const parsed = normalizeImportRow(row);
    if (!parsed.ok) {
      skipped[parsed.reason] += 1;
      continue;
    }
    if (await isSuppressed(parsed.email)) {
      skipped.suppressed += 1;
      continue;
    }
    const optedOut = await EnterpriseInquiry.exists({ email: parsed.email, email_opted_out: true });
    if (optedOut) {
      skipped.suppressed += 1;
      continue;
    }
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
      } },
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
      linked += 1;
    } else {
      const patch = {};
      if (!existing.full_name && fullName) patch.full_name = fullName;
      if (!existing.phone && parsed.phone) patch.phone = parsed.phone;
      if (Object.keys(patch).length) await EnterpriseInquiry.updateOne({ _id: existing._id }, { $set: patch });
      linked += 1;
    }
    imported += 1;
    byRole[parsed.role] += 1;
  }
  return res.json({ success: true, data: { imported, linked, skipped, received: rows.length, by_role: byRole } });
}
