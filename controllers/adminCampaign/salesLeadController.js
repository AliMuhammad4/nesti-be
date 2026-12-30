import { resolveCampaign } from '../../services/campaign/campaignCatalog.js';
import { emitAdminPlatformLead } from '../../services/realtime/workspaceSocket.js';
import { campaignNotFound, normalEmail } from './helpers.js';

export async function adminCampaignContactToSalesLead(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const email = normalEmail(req.body?.email);
  if (!email) return res.status(400).json({ success: false, message: 'Choose a contact.' });
  const { ensureCampaignLead } = await import('../../services/campaign/campaignLeadSync.js');
  const lead = await ensureCampaignLead({ email, campaignId: campaign.key, kind: 'manual' });
  if (!lead) return res.status(409).json({ success: false, message: 'This contact cannot be moved to sales leads.' });
  const { clearSalesPipelineCache } = await import('../../services/admin/adminSalesPipelineService.js');
  clearSalesPipelineCache();
  emitAdminPlatformLead({
    schema: 1,
    kind: 'landing_lead_created',
    inquiry_id: String(lead._id),
    name: lead.full_name || '',
    audience_role: lead.interest_role || campaign.role,
    href: `/admin/leads/detail/${lead._id}`,
  });
  return res.json({ success: true, data: { id: String(lead._id), already: Boolean(lead.createdAt && lead.updatedAt && String(lead.createdAt) !== String(lead.updatedAt)) } });
}
