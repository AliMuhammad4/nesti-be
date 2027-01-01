import { sentEmailHistory } from '../../services/campaign/sentEmailHistory.js';

export async function adminCampaignSentEmails(req, res) {
  const data = await sentEmailHistory({
    campaign: String(req.query.campaign || 'all').trim() || 'all',
    page: req.query.page,
    limit: req.query.limit,
    search: req.query.search,
    status: String(req.query.status || 'all'),
  });
  if (!data) return res.status(404).json({ success: false, message: 'Campaign not found' });
  return res.json({ success: true, data });
}
