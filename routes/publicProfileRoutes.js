import express from 'express';
import {
  getPublicProfileBySlug,
  getPublicProfileShellBySlug,
  getPublishedStorefrontBySlug,
  getPublicProfessionalNetwork,
  getPublicProfessionalsList,
  getSellerProperties,
  trackProfileView,
  checkSlugAvailability,
  submitPublicLead,
  submitPublicFeedback,
  getApprovedPublicFeedback,
} from '../controllers/publicProfileController.js';
import { optionalAuth } from '../middleware/authMiddleware.js';
import ChatbotEmbedUrl from '../models/ChatbotEmbedUrl.js';
import User from '../models/User.js';
import { validateBody } from '../middleware/validate.js';
import { submitPublicFeedbackSchema, submitPublicLeadSchema } from '../schemas/publicProfileSchemas.js';
import { publicLandingChatConfigService } from '../services/admin/adminLandingChatService.js';
import { handleLandingChatTurn, loadLandingChatSession } from '../services/chat/nestiLanding/landingChatTurnService.js';
import { enterpriseInquiryCreateSchema } from '../schemas/opsSchemas.js';
import { createDirectAdminInquiry, unsubscribeNewsletterAddress } from '../services/admin/directInquiryService.js';
import { optOutOfNurtureByToken, optOutOfNurtureProfileByToken, optOutOfSalesLeadByToken } from '../services/nurture/nurtureUnsubscribe.js';
import { publicChatSessionLimiter, publicLeadSubmitLimiter } from '../middleware/rateLimit.js';
import { uploadPropertyImages } from '../middleware/uploadPropertyImages.js';
import { postPublicProfilePropertyImagesUpload } from '../controllers/chatPropertyImageController.js';

const router = express.Router();

router.get('/landing-chat/config', async (_req, res, next) => {
  try {
    const result = await publicLandingChatConfigService();
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

router.post('/landing-chat/session', publicChatSessionLimiter, async (req, res, next) => {
  try {
    const result = await loadLandingChatSession({
      embedToken: req.body?.embedToken || req.body?.embed_token,
      sessionId: req.body?.session_id || req.body?.id,
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

router.post('/landing-chat/message', async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await handleLandingChatTurn({
      message: body.message,
      embedToken: body.embedToken || body.embed_token,
      sessionId: body.session_id || body.id,
      visitorId: body.visitorId || body.visitor_id,
      clientIp: req.ip,
      opening: Boolean(body.opening),
      formContact: body.formContact || body.form_contact || {
        name: body.name,
        email: body.email,
        phone: body.phone,
        audience_role: body.audience_role,
      },
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

async function isProfessionalEmbed(embedToken) {
  const token = String(embedToken || '').trim();
  if (!token) return false;
  const embed = await ChatbotEmbedUrl.findOne({ token }).select('user_id').lean();
  if (!embed?.user_id) return false;
  const owner = await User.findById(embed.user_id).select('role').lean();
  return Boolean(owner) && owner.role !== 'admin';
}

router.post('/direct-inquiry', validateBody(enterpriseInquiryCreateSchema), async (req, res, next) => {
  try {
    const { embed_token: embedToken, ...body } = req.body || {};
    if (await isProfessionalEmbed(embedToken)) {
      return res.json({ success: true, message: 'Inquiry received', admin_copy: false });
    }
    const email = String(body.email || '').trim().toLowerCase();
    const message = String(body.message || '').trim();
    const newsletter = String(body.inquiry_topic || body.source || '').toLowerCase() === 'newsletter';
    if (!email) return res.status(400).json({ success: false, message: 'Email is required' });
    if (!newsletter && !message) {
      return res.status(400).json({ success: false, message: 'A message is required' });
    }
    const inquiry = await createDirectAdminInquiry({
      ...body,
      email,
      full_name: body.full_name,
      interest_role: body.interest_role || 'client',
      message: message || (newsletter ? 'Newsletter signup' : ''),
    });
    if (!inquiry) return res.status(400).json({ success: false, message: 'Could not save that request' });
    res.json({
      success: true,
      message: newsletter ? 'You are on the list' : 'Inquiry received',
      id: String(inquiry._id),
      ...(newsletter && inquiry.unsubscribe_url
        ? { unsubscribe_url: inquiry.unsubscribe_url }
        : {}),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/newsletter/unsubscribe', async (req, res, next) => {
  try {
    const removed = await unsubscribeNewsletterAddress(req.query.token);
    if (!removed) return res.status(404).json({ success: false, message: 'That unsubscribe link is not valid' });
    res.json({ success: true, message: 'You have been removed from The Ravinna Report' });
  } catch (error) {
    next(error);
  }
});

router.get('/followups/unsubscribe', async (req, res, next) => {
  try {
    const removed = await optOutOfNurtureByToken(req.query.token);
    const profileRemoved = removed ? false : await optOutOfNurtureProfileByToken(req.query.token);
    if (removed || profileRemoved) return res.json({ success: true, message: 'You will not receive more follow-up emails from this professional.' });
    const salesRemoved = await optOutOfSalesLeadByToken(req.query.token);
    if (!salesRemoved) return res.status(404).json({ success: false, message: 'That unsubscribe link is not valid' });
    res.json({ success: true, message: 'You will not receive more emails from Nesti about your inquiry.' });
  } catch (error) {
    next(error);
  }
});

router.get('/professionals', getPublicProfessionalsList);
router.get('/professional-network', getPublicProfessionalNetwork);
router.get('/professionals/:slug/properties', getSellerProperties);
router.get('/professionals/:slug/shell', getPublicProfileShellBySlug);
router.get('/professionals/:slug/storefront', getPublishedStorefrontBySlug);
router.get('/professionals/:slug/feedback', getApprovedPublicFeedback);
router.get('/professionals/:slug', getPublicProfileBySlug);
router.post('/professionals/:slug/property-images', publicLeadSubmitLimiter, uploadPropertyImages.array('images', 8), postPublicProfilePropertyImagesUpload);
router.post('/professionals/:slug/lead', publicLeadSubmitLimiter, optionalAuth, validateBody(submitPublicLeadSchema), submitPublicLead);
router.post('/professionals/:slug/feedback', validateBody(submitPublicFeedbackSchema), submitPublicFeedback);
router.post('/professionals/:slug/analytics', optionalAuth, trackProfileView);
router.post('/slug/check', optionalAuth, checkSlugAvailability);

const BOT_AGENT = /bot|crawl|spider|slurp|preview|scan|safelinks|proofpoint|mimecast|barracuda|urldefense|python|curl|wget|httpclient|okhttp|go-http|java\/|headless|phantom|facebookexternalhit|linkchecker|monitor/i;
const CLICK_DEDUPE_MS = 10 * 60 * 1000;
const VISIT_DEDUPE_MS = 30 * 60 * 1000;

function humanRequest(req) {
  if (req.method !== 'GET' && req.method !== 'POST') return false;
  const agent = String(req.get('user-agent') || '');
  return Boolean(agent) && !BOT_AGENT.test(agent);
}

router.get('/email/click', async (req, res) => {
  const { readCampaignToken } = await import('../services/campaign/campaignCore.js');
  const { recordCampaignEvent } = await import('../services/campaign/campaignLedger.js');
  const { tokenEmail } = await import('../services/campaign/campaignEligibility.js');
  const EmailCampaignEnrollment = (await import('../models/EmailCampaignEnrollment.js')).default;
  const CampaignEvent = (await import('../models/CampaignEvent.js')).default;
  const data = readCampaignToken(req.query.token);
  if (!data?.path || !String(data.path).startsWith('/')) return res.status(400).json({ success: false, message: 'That link is not valid' });
  const email = req.method === 'GET' ? await tokenEmail(data) : '';
  const link = data.link === 'free' ? 'free' : data.link === 'paid' ? 'paid' : '';
  if (email && humanRequest(req)) {
    const repeat = await CampaignEvent.exists({
      campaign_id: data.campaign_id || '',
      step_id: data.step_id || '',
      email,
      kind: 'clicked',
      link,
      createdAt: { $gte: new Date(Date.now() - CLICK_DEDUPE_MS) },
    }).catch(() => null);
    if (!repeat) {
      await recordCampaignEvent({
        campaign_id: data.campaign_id,
        step_id: data.step_id,
        variant: data.variant,
        cycle: Number(data.cycle) || 0,
        email,
        kind: 'clicked',
        link,
      }).catch(() => {});
      if (data.campaign_id) {
        await EmailCampaignEnrollment.updateOne(
          { campaign_key: data.campaign_id, email },
          { $set: { clicked: true } },
        ).catch(() => {});
      }
    }
  }
  const target = new URL(data.path, 'http://nesti.local');
  if (data.campaign_id) target.searchParams.set('campaign_id', data.campaign_id);
  if (data.step_id) target.searchParams.set('step_id', data.step_id);
  if (data.variant) target.searchParams.set('variant', data.variant);
  if (req.query.token) target.searchParams.set('ct', String(req.query.token));
  const { absoluteAppUrl } = await import('../services/email/publicAppOrigin.js');
  return res.redirect(absoluteAppUrl(`${target.pathname}${target.search}`));
});

router.post('/email/visit', async (req, res) => {
  const { readCampaignToken } = await import('../services/campaign/campaignCore.js');
  const { recordCampaignEvent } = await import('../services/campaign/campaignLedger.js');
  const { tokenEmail } = await import('../services/campaign/campaignEligibility.js');
  const CampaignEvent = (await import('../models/CampaignEvent.js')).default;
  const data = readCampaignToken(req.body?.token || req.query.token);
  const page = String(req.body?.page || '').replace(/[^a-z0-9/_-]/gi, '').slice(0, 80);
  if (!data?.campaign_id || !page || !humanRequest(req)) return res.json({ success: true });
  const email = await tokenEmail(data);
  if (!email) return res.json({ success: true });
  const repeat = await CampaignEvent.exists({
    campaign_id: data.campaign_id,
    email,
    kind: 'visited',
    detail: page,
    createdAt: { $gte: new Date(Date.now() - VISIT_DEDUPE_MS) },
  }).catch(() => null);
  if (!repeat) {
    await recordCampaignEvent({
      campaign_id: data.campaign_id,
      step_id: data.step_id,
      variant: data.variant,
      cycle: Number(data.cycle) || 0,
      email,
      kind: 'visited',
      detail: page,
      link: data.link === 'free' ? 'free' : data.link === 'paid' ? 'paid' : '',
    }).catch(() => {});
  }
  return res.json({ success: true });
});

async function handleEmailUnsubscribe(req, res) {
  const { readCampaignToken } = await import('../services/campaign/campaignCore.js');
  const { optOutMarketingEmail, recordCampaignEvent } = await import('../services/campaign/campaignLedger.js');
  const token = String(req.query.token || req.body?.token || '');
  if (req.method !== 'POST') {
    if (req.accepts(['json', 'html']) === 'html') {
      const { absoluteAppUrl } = await import('../services/email/publicAppOrigin.js');
      const page = absoluteAppUrl(`/unsubscribe?token=${encodeURIComponent(token)}`);
      if (page) return res.redirect(page);
    }
    const preview = readCampaignToken(token);
    if (!preview?.email || preview.kind !== 'unsub') return res.status(404).json({ success: false, message: 'That unsubscribe link is not valid' });
    return res.json({ success: true, confirm: true, message: 'Confirm to stop marketing emails from Nesti.' });
  }
  const data = readCampaignToken(token);
  if (!data?.email || data.kind !== 'unsub') return res.status(404).json({ success: false, message: 'That unsubscribe link is not valid' });
  await optOutMarketingEmail(data.email, 'campaign');
  const EmailCampaignEnrollment = (await import('../models/EmailCampaignEnrollment.js')).default;
  const keys = await EmailCampaignEnrollment.distinct('campaign_key', { email: String(data.email).toLowerCase() }).catch(() => []);
  for (const campaignId of keys.length ? keys : [data.campaign_id || '']) {
    await recordCampaignEvent({ email: data.email, kind: 'unsubscribed', campaign_id: campaignId || '' }).catch(() => {});
  }
  res.json({ success: true, message: 'You will not receive more marketing emails from Nesti.' });
}

router.get('/email/unsubscribe', handleEmailUnsubscribe);

router.post('/email/unsubscribe', handleEmailUnsubscribe);

router.get('/email/preferences', async (req, res, next) => {
  try {
    const { publicGetEmailPreferences } = await import('../controllers/emailPreferencesController.js');
    await publicGetEmailPreferences(req, res);
  } catch (error) {
    next(error);
  }
});

router.post('/email/preferences', async (req, res, next) => {
  try {
    const { publicSaveEmailPreferences } = await import('../controllers/emailPreferencesController.js');
    await publicSaveEmailPreferences(req, res);
  } catch (error) {
    next(error);
  }
});

router.post('/email/storefront-view', optionalAuth, async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id || null;
    if (!userId) return res.json({ success: true, data: { tracked: false } });
    const { recordStorefrontViewBehavioral } = await import('../services/campaign/behavioralTriggers.js');
    const sent = await recordStorefrontViewBehavioral(userId);
    return res.json({ success: true, data: { tracked: true, sent: Boolean(sent) } });
  } catch {
    return res.json({ success: true, data: { tracked: false } });
  }
});

router.get('/call-request', async (req, res) => {
  const { readCallRequestService } = await import('../services/admin/callPermissionService.js');
  const result = await readCallRequestService(req.query.token);
  return res.status(result.status).json(result.body);
});

router.post('/call-request', async (req, res) => {
  const { saveCallRequestService } = await import('../services/admin/callPermissionService.js');
  const result = await saveCallRequestService(req.body || {});
  return res.status(result.status).json(result.body);
});

router.get('/email/contact', async (req, res) => {
  const { readCampaignToken } = await import('../services/campaign/campaignCore.js');
  const { tokenEmail } = await import('../services/campaign/campaignEligibility.js');
  const ProspectContact = (await import('../models/ProspectContact.js')).default;
  const data = readCampaignToken(req.query.token);
  const email = data ? await tokenEmail(data) : '';
  if (!email) return res.json({ success: true, data: null });
  const contact = await ProspectContact.findOne({ email }).select('first_name email').lean();
  return res.json({ success: true, data: { email, first_name: contact?.first_name || '' } });
});

export default router;
