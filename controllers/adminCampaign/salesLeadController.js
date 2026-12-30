import { resolveCampaign } from '../../services/campaign/campaignCatalog.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { emitAdminPlatformLead } from '../../services/realtime/workspaceSocket.js';
import { campaignNotFound, normalEmail } from './helpers.js';

const SALES_SOURCES = ['landing_chat', 'direct_inquiry'];

export async function adminCampaignContactToSalesLead(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const email = normalEmail(req.body?.email);
  if (!email) return res.status(400).json({ success: false, message: 'Choose a contact.' });
  const [prospect, enrollment, existing] = await Promise.all([
    ProspectContact.findOne({ email }).select('first_name last_name phone role').lean(),
    EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email }).select('first_name role').lean(),
    EnterpriseInquiry.findOne({ email, source: { $in: SALES_SOURCES } }).sort({ createdAt: -1 }).select('_id').lean(),
  ]);
  if (!prospect && !enrollment) return res.status(404).json({ success: false, message: 'Contact not found.' });
  if (existing) return res.json({ success: true, data: { id: String(existing._id), already: true } });
  const fullName = (prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '') || enrollment?.first_name || '';
  const phone = prospect?.phone || '';
  const role = prospect?.role || enrollment?.role || campaign.role;
  const fields = {
    source: 'direct_inquiry',
    inquiry_topic: 'inquiry',
    pipeline_stage: 'new',
    status: 'pending',
    campaign_id: campaign.key,
    campaign_sales_ready: true,
  };
  const current = await EnterpriseInquiry.findOne({ email }).sort({ updatedAt: -1 }).select('_id full_name phone interest_role message').lean();
  let id;
  if (current) {
    const patch = { ...fields };
    if (!current.full_name && fullName) patch.full_name = fullName;
    if (!current.phone && phone) patch.phone = phone;
    if (!current.interest_role) patch.interest_role = role;
    if (!current.message) patch.message = 'Moved from a campaign contact.';
    await EnterpriseInquiry.updateOne({ _id: current._id }, { $set: patch });
    id = current._id;
  } else {
    const created = await EnterpriseInquiry.create({
      email,
      full_name: fullName,
      phone,
      preferred_contact: phone ? 'either' : 'email',
      interest_role: role,
      company_name: fullName || 'Campaign contact',
      message: 'Moved from a campaign contact.',
      ...fields,
    });
    id = created._id;
  }
  emitAdminPlatformLead({
    schema: 1,
    kind: 'landing_lead_created',
    inquiry_id: String(id),
    name: fullName,
    audience_role: role,
    href: `/admin/leads/detail/${id}`,
  });
  return res.json({ success: true, data: { id: String(id), already: false } });
}
