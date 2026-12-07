import express from 'express';
const router = express.Router();
import { protect, requireCompleteProfessionalProfile } from '../middleware/authMiddleware.js';
import { requireFeature } from '../middleware/subscriptionAccess.js';
import { validateBody } from '../middleware/validate.js';
import crypto from 'crypto';
import ChatbotEmbedUrl from '../models/ChatbotEmbedUrl.js';
import ProfessionalProfile from '../models/ProfessionalProfile.js';
import User from '../models/User.js';
import { PROFESSIONAL_TYPE, PROFESSIONAL_TYPE_VALUES } from '../constants/roles.js';
import { validateWidgetRoleAgainstProfile } from '../utils/embedWidgetRole.js';
import { embedGenerateBodySchema, embedPatchBodySchema } from '../schemas/chatSchemas.js';
import { FEATURES, getStorefrontVisitorCapabilities } from '../services/billing/entitlements.js';
import { loadAppliedAssistantSetting } from '../services/professionalAssistant/professionalAssistantService.js';
import { isEmbedPaused, mergeEmbedWidgetSettings, serializeOwnerEmbed } from '../services/chat/embedSettings.js';

const generateEmbedToken = async (req, res, next) => {
  try {
    // Enforce one embed token per user. Reuse existing until deleted.
    const existingEmbed = await ChatbotEmbedUrl.findOne({ user_id: req.user._id })
      .sort({ createdAt: -1 })
      .lean();
    if (existingEmbed) {
      return res.json({
        success: true,
        reused: true,
        token: existingEmbed.token,
        id: existingEmbed._id,
        widget_role: existingEmbed.widget_role,
        message: 'Existing embed token returned',
      });
    }

    const profile = await ProfessionalProfile.findOne({ user_id: req.user._id }).lean();
    const raw =
      req.body.widget_role != null && String(req.body.widget_role).trim() !== ''
        ? String(req.body.widget_role).trim()
        : profile?.professional_type || PROFESSIONAL_TYPE.AGENT;

    const genCheck = validateWidgetRoleAgainstProfile(raw, profile);
    if (!genCheck.ok) {
      return res.status(400).json({ success: false, message: genCheck.message });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const embed = await ChatbotEmbedUrl.create({
      user_id: req.user._id,
      token,
      widget_role: raw,
      allowed_domains: req.body.allowed_domains || [],
      widget_settings: req.body.widget_settings || {},
    });
    res.json({
      success: true,
      reused: false,
      token: embed.token,
      id: embed._id,
      widget_role: embed.widget_role,
      message: 'Embed token generated',
    });
  } catch (error) {
    next(error);
  }
};

const listEmbeds = async (req, res, next) => {
  try {
    const embeds = await ChatbotEmbedUrl.find({ user_id: req.user._id });
    res.json({ success: true, embeds: embeds.map(serializeOwnerEmbed) });
  } catch (error) {
    next(error);
  }
};

const resolveEmbed = async (req, res, next) => {
  try {
    const embed = await ChatbotEmbedUrl.findOne({ token: req.params.token });
    if (!embed) return res.status(404).json({ success: false, message: 'Invalid embed token' });

    const [user, prof, subscription] = await Promise.all([
      User.findById(embed.user_id).select('first_name last_name profile_image').lean(),
      ProfessionalProfile.findOne({ user_id: embed.user_id }).select('full_name professional_type').lean(),
      import('../services/billing/subscriptionReadService.js')
        .then(({ getSubscriptionForRead }) => getSubscriptionForRead({ _id: embed.user_id }, { refresh: false }))
        .catch(() => null),
    ]);

    const profileImage =
      typeof user?.profile_image === 'string' && user.profile_image.trim() ? user.profile_image.trim() : null;
    const hostDisplayName =
      (typeof prof?.full_name === 'string' && prof.full_name.trim()) ||
      [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() ||
      null;

    const resolvedWidgetRole =
      (prof?.professional_type && PROFESSIONAL_TYPE_VALUES.includes(prof.professional_type)
        ? prof.professional_type
        : null)
      || embed.widget_role
      || null;

    const capabilities = getStorefrontVisitorCapabilities(subscription);
    const assistantSetting = await loadAppliedAssistantSetting(embed.user_id);
    const assistantIdentity = assistantSetting
      ? {
          applied: true,
          bot_name: assistantSetting.bot_name,
          display_name: assistantSetting.display_name,
          bot_persona_title: assistantSetting.bot_persona_title,
          welcome_message: assistantSetting.welcome_message,
          consent_line: assistantSetting.consent_line || '',
          // Advanced AI / studio fields stay hidden unless the plan allows them.
          personalities: capabilities.advanced_ai ? (assistantSetting.personalities || []) : [],
          communication_style: capabilities.advanced_ai ? (assistantSetting.communication_style || '') : '',
          response_length: capabilities.ravi_studio
            ? (assistantSetting.response_length || 'balanced')
            : 'balanced',
          qualification_questions: capabilities.ravi_studio
            ? (assistantSetting.qualification_questions || [])
            : [],
          next_actions: capabilities.ravi_studio
            ? (assistantSetting.next_actions || [])
            : ['collect_contact', 'save_lead'],
          business_name: assistantSetting.business_name || '',
          brand_colors: assistantSetting.brand_colors || null,
          logo_url: assistantSetting.logo_url || '',
          avatar_url: assistantSetting.avatar_url || '',
          client_types: capabilities.ravi_studio ? (assistantSetting.client_types || []) : [],
          qualification_templates: capabilities.ravi_studio
            ? (assistantSetting.qualification_templates || null)
            : null,
          offer_property_matches: capabilities.advanced_ai
            && assistantSetting.offer_property_matches !== false,
        }
      : null;

    res.json({
      success: true,
      isValid: true,
      userId: embed.user_id,
      widget_role: resolvedWidgetRole,
      widget_settings: embed.widget_settings || {},
      is_active: !isEmbedPaused(embed),
      assistant_identity: assistantIdentity,
      capabilities,
      profile_image: profileImage,
      host_display_name: hostDisplayName,
    });
  } catch (error) {
    next(error);
  }
};

const updateEmbed = async (req, res, next) => {
  try {
    const body = { ...req.body };
    // Ownership and the public token never change through PATCH.
    delete body.user_id;
    delete body.token;
    if (Object.prototype.hasOwnProperty.call(body, 'widget_role')) {
      const wr = body.widget_role;
      if (wr != null && String(wr).trim() !== '') {
        const v = String(wr).trim();
        const profile = await ProfessionalProfile.findOne({ user_id: req.user._id }).lean();
        const patchCheck = validateWidgetRoleAgainstProfile(v, profile);
        if (!patchCheck.ok) {
          return res.status(400).json({ success: false, message: patchCheck.message });
        }
        body.widget_role = v;
      } else {
        delete body.widget_role;
      }
    }

    const embed = await ChatbotEmbedUrl.findOne({ _id: req.params.id, user_id: req.user._id });
    if (!embed) return res.status(404).json({ success: false, message: 'Embed not found' });
    if (body.widget_role !== undefined) embed.widget_role = body.widget_role;
    if (body.allowed_domains !== undefined) embed.allowed_domains = body.allowed_domains;
    if (body.widget_settings !== undefined || body.is_active !== undefined) {
      embed.widget_settings = mergeEmbedWidgetSettings(embed.widget_settings, body);
      embed.markModified('widget_settings');
    }
    await embed.save();
    res.json({ success: true, embed: serializeOwnerEmbed(embed) });
  } catch (error) {
    next(error);
  }
};

const deleteEmbed = async (req, res, next) => {
  try {
    await ChatbotEmbedUrl.findOneAndDelete({ _id: req.params.id, user_id: req.user._id });
    res.json({ success: true, message: 'Embed deleted' });
  } catch (error) {
    next(error);
  }
};

router.post(
  '/generate',
  protect,
  requireCompleteProfessionalProfile,
  requireFeature(FEATURES.CHATBOT_BASIC),
  validateBody(embedGenerateBodySchema),
  generateEmbedToken
);
router.get('/list', protect, requireCompleteProfessionalProfile, requireFeature(FEATURES.CHATBOT_BASIC), listEmbeds);
router.get('/resolve/:token', resolveEmbed);
router.patch('/:id', protect, requireCompleteProfessionalProfile, requireFeature(FEATURES.CHATBOT_BASIC), validateBody(embedPatchBodySchema, { noDefaults: true }), updateEmbed);
router.delete('/:id', protect, requireCompleteProfessionalProfile, requireFeature(FEATURES.CHATBOT_BASIC), deleteEmbed);

export default router;
