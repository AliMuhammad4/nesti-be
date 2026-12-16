import CampaignPromotion from '../../models/CampaignPromotion.js';

export async function adminGetPromotion(_req, res) {
  const row = await CampaignPromotion.findOne({ key: 'annual' }).lean();
  return res.json({ success: true, data: row || { key: 'annual', annual_percent_off: 20, active: true } });
}

export async function adminSavePromotion(req, res) {
  const percent = Number(req.body?.annual_percent_off);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    return res.status(400).json({ success: false, message: 'Annual discount must be between 0 and 100.' });
  }
  const row = await CampaignPromotion.findOneAndUpdate(
    { key: 'annual' },
    { $set: {
      annual_percent_off: percent,
      active: req.body?.active !== false,
      eligible: req.body?.eligible || 'all',
      starts_at: req.body?.starts_at ? new Date(req.body.starts_at) : null,
      ends_at: req.body?.ends_at ? new Date(req.body.ends_at) : null,
    } },
    { upsert: true, new: true },
  );
  return res.json({ success: true, data: row });
}
