import express from 'express';
import { protect, ensureAdmin, requirePermission } from '../middleware/authMiddleware.js';
import { validateBody, validateQuery, validateActingUserId } from '../middleware/validate.js';
import { ADMIN_PERMISSION } from '../constants/adminPermissions.js';
import {
  adminSuspendUserSchema,
  adminPatchProfessionalSchema,
  adminPatchClientSchema,
  adminPatchLeadSchema,
  adminPatchPropertySchema,
  adminPatchSubscriptionSchema,
  adminPatchReferralSchema,
  adminRejectVerificationSchema,
  adminActingUserIdSchema,
  adminCalendlyCancelBookingBodySchema,
} from '../schemas/adminSchemas.js';
import {
  generateStorefrontDraftSchema,
  publishStorefrontSchema,
  saveStorefrontDraftSchema,
} from '../schemas/publicProfileSchemas.js';
import {
  referralPostBodySchema,
  referralPatchBodySchema,
  nurtureDraftBodySchema,
  nurtureRefineBodySchema,
  nurturePreviewBodySchema,
  nurtureSendBodySchema,
} from '../schemas/chatRouteSchemas.js';
import { leadConversationMessageSchema } from '../schemas/leadSchemas.js';
import { embedGenerateBodySchema, embedPatchBodySchema } from '../schemas/chatSchemas.js';
import { objectId } from '../schemas/common.js';
import { adminNurtureFollowupSchema, adminPipelineRoleSchema, adminPipelineStageSchema, adminSalesCallQueueSchema, adminSalesLeadCampaignSchema, adminSalesLeadCloseSchema, landingChatFaqGenerateSchema, landingChatPreviewSchema, landingChatSettingsSchema } from '../schemas/opsSchemas.js';
import { runProfileUpload } from '../middleware/uploadProfileImage.js';
import { runCallRecordingUpload } from '../middleware/uploadCallRecording.js';
import {
  getAdminOverview,
  getAdminAnalytics,
  suspendAdminUser,
  unsuspendAdminUser,
  listAdminProfessionals,
  getAdminProfessional,
  patchAdminProfessional,
  getAdminProfessionalStorefront,
  getAdminProfessionalStorefrontDraft,
  getAdminProfessionalStorefrontProperties,
  saveAdminProfessionalStorefrontDraft,
  publishAdminProfessionalStorefront,
  generateAdminProfessionalStorefrontDraft,
  uploadAdminProfessionalStorefrontImage,
  listAdminProfessionalChatbotEmbeds,
  generateAdminProfessionalChatbotEmbed,
  patchAdminProfessionalChatbotEmbed,
  deleteAdminProfessionalChatbotEmbed,
  listAdminClients,
  getAdminClient,
  patchAdminClient,
  listAdminLeads,
  getAdminLead,
  patchAdminLead,
  deleteAdminLead,
  getAdminLeadConversation,
  getAdminLeadDocuments,
  deleteAdminLeadDocument,
  getAdminLeadPropertyMatches,
  getAdminLeadInquiredProperty,
  analyzeAdminLeadInsights,
  adminPostLeadConversationMessage,
  adminNurtureDraft,
  adminNurtureRefine,
  adminNurturePreview,
  adminNurtureSend,
  adminNurtureLogs,
  adminListLeadReferrals,
  adminCreateLeadReferral,
  adminPatchReferralAsProfessional,
  adminProcessReferralAsProfessional,
  adminReferralLeadDetails,
  adminCancelLeadCalendlyBooking,
  adminGetLandingChatSettings,
  adminSaveLandingChatSettings,
  adminPreviewLandingChat,
  adminGenerateLandingChatFaqs,
  adminEnsureLandingEmbed,
  adminGetSalesSettings,
  adminSaveSalesSettings,
  adminSaveSalesVoiceSample,
  adminStartVoiceCall,
  adminStartVoicePreview,
  adminStartLiveKitVoice,
  adminStartTestVoice,
  adminTestCallMinutes,
  adminVoicePreviewTurn,
  adminStopVoiceCall,
  adminListVoiceCalls,
  adminVoiceSalesAnalytics,
  adminListCallRecordings,
  adminStoreCallRecording,
  adminRecordingPlayback,
  adminCallTranscript,
  adminListVoiceSuggestions,
  adminDecideVoiceSuggestion,
  adminListSalesPipeline,
  adminGetNurtureFollowup,
  adminSetNurtureFollowup,
  adminGetSalesLead,
  adminInsightSalesLead,
  adminCloseSalesLead,
  adminMoveSalesLeadStage,
  adminUpdateSalesLeadRole,
  adminDecideSalesCallQueue,
  adminListSalesCallQueue,
  adminPauseSalesCallList,
  adminLeadCampaignEnrollmentAction,
  adminAddSalesLeadToCampaign,
  adminSalesLeadCallLink,
  adminSaveSalesLeadCallPermission,
  adminDeleteSalesLead,
  adminDeleteBouncedSalesLeads,
  listAdminProperties,
  getAdminProperty,
  patchAdminProperty,
  deleteAdminProperty,
  listAdminSubscriptions,
  getAdminSubscription,
  patchAdminSubscription,
  listAdminReferrals,
  getAdminReferral,
  patchAdminReferral,
  listAdminVerifications,
  getAdminVerification,
  getAdminVerificationDocument,
  approveAdminVerification,
  rejectAdminVerification,
} from '../controllers/adminController.js';

const router = express.Router();
const P = ADMIN_PERMISSION;

router.use(protect, ensureAdmin);

router.get('/overview', requirePermission(P.ANALYTICS_READ), getAdminOverview);
router.get('/analytics', requirePermission(P.ANALYTICS_READ), getAdminAnalytics);

router.get('/verifications', requirePermission(P.VERIFICATIONS_READ), listAdminVerifications);
router.get('/verifications/:userId', requirePermission(P.VERIFICATIONS_READ), getAdminVerification);
router.get(
  '/verifications/:userId/documents/:docId',
  requirePermission(P.DOCUMENTS_READ),
  getAdminVerificationDocument,
);
router.post('/verifications/:userId/approve', requirePermission(P.VERIFICATIONS_APPROVE), approveAdminVerification);
router.post(
  '/verifications/:userId/reject',
  requirePermission(P.VERIFICATIONS_APPROVE),
  validateBody(adminRejectVerificationSchema),
  rejectAdminVerification,
);

router.post(
  '/accounts/:id/suspend',
  requirePermission(P.USERS_WRITE),
  validateBody(adminSuspendUserSchema),
  suspendAdminUser,
);
router.post('/accounts/:id/unsuspend', requirePermission(P.USERS_WRITE), unsuspendAdminUser);

router.get('/professionals', requirePermission(P.PROFESSIONALS_READ), listAdminProfessionals);
router.get('/professionals/:id', requirePermission(P.PROFESSIONALS_READ), getAdminProfessional);
router.patch(
  '/professionals/:id',
  requirePermission(P.PROFESSIONALS_WRITE),
  validateBody(adminPatchProfessionalSchema),
  patchAdminProfessional,
);
router.get(
  '/professionals/:id/storefront',
  requirePermission(P.PROFESSIONALS_READ),
  getAdminProfessionalStorefront,
);
router.get(
  '/professionals/:id/storefront/draft',
  requirePermission(P.PROFESSIONALS_READ),
  getAdminProfessionalStorefrontDraft,
);
router.get(
  '/professionals/:id/storefront/properties',
  requirePermission(P.PROFESSIONALS_READ),
  getAdminProfessionalStorefrontProperties,
);
router.put(
  '/professionals/:id/storefront/draft',
  requirePermission(P.PROFESSIONALS_WRITE),
  validateBody(saveStorefrontDraftSchema),
  saveAdminProfessionalStorefrontDraft,
);
router.post(
  '/professionals/:id/storefront/publish',
  requirePermission(P.PROFESSIONALS_WRITE),
  validateBody(publishStorefrontSchema),
  publishAdminProfessionalStorefront,
);
router.post(
  '/professionals/:id/storefront/generate',
  requirePermission(P.PROFESSIONALS_WRITE),
  validateBody(generateStorefrontDraftSchema),
  generateAdminProfessionalStorefrontDraft,
);
router.post(
  '/professionals/:id/storefront/upload-image',
  requirePermission(P.PROFESSIONALS_WRITE),
  runProfileUpload,
  uploadAdminProfessionalStorefrontImage,
);

router.get(
  '/professionals/:id/chatbot/embeds',
  requirePermission(P.PROFESSIONALS_READ),
  listAdminProfessionalChatbotEmbeds,
);
router.post(
  '/professionals/:id/chatbot/embeds/generate',
  requirePermission(P.PROFESSIONALS_WRITE),
  validateBody(embedGenerateBodySchema),
  generateAdminProfessionalChatbotEmbed,
);
router.patch(
  '/professionals/:id/chatbot/embeds/:embedId',
  requirePermission(P.PROFESSIONALS_WRITE),
  validateBody(embedPatchBodySchema, { noDefaults: true }),
  patchAdminProfessionalChatbotEmbed,
);
router.delete(
  '/professionals/:id/chatbot/embeds/:embedId',
  requirePermission(P.PROFESSIONALS_WRITE),
  deleteAdminProfessionalChatbotEmbed,
);

router.get('/clients', requirePermission(P.CLIENTS_READ), listAdminClients);
router.get('/clients/:id', requirePermission(P.CLIENTS_READ), getAdminClient);
router.patch(
  '/clients/:id',
  requirePermission(P.CLIENTS_WRITE),
  validateBody(adminPatchClientSchema),
  patchAdminClient,
);

router.get('/leads', requirePermission(P.LEADS_READ), listAdminLeads);
router.get('/leads/:id/conversation', requirePermission(P.LEADS_READ), getAdminLeadConversation);
router.get('/leads/:id/documents', requirePermission(P.LEADS_READ), getAdminLeadDocuments);
router.delete('/leads/:id/documents/:docId', requirePermission(P.LEADS_WRITE), deleteAdminLeadDocument);
router.get('/leads/:id/property-matches', requirePermission(P.LEADS_READ), getAdminLeadPropertyMatches);
router.get('/leads/:id/inquired-property', requirePermission(P.LEADS_READ), getAdminLeadInquiredProperty);
router.post('/leads/:id/insights/analyze', requirePermission(P.LEADS_WRITE), analyzeAdminLeadInsights);
router.post(
  '/leads/:id/conversation/message',
  requirePermission(P.LEADS_WRITE),
  validateBody(leadConversationMessageSchema),
  adminPostLeadConversationMessage,
);
router.post(
  '/leads/:id/nurture/draft',
  requirePermission(P.LEADS_WRITE),
  validateBody(nurtureDraftBodySchema),
  adminNurtureDraft,
);
router.post(
  '/leads/:id/nurture/refine',
  requirePermission(P.LEADS_WRITE),
  validateBody(nurtureRefineBodySchema),
  adminNurtureRefine,
);
router.post(
  '/leads/:id/nurture/preview',
  requirePermission(P.LEADS_WRITE),
  validateBody(nurturePreviewBodySchema),
  adminNurturePreview,
);
router.post(
  '/leads/:id/nurture/send',
  requirePermission(P.LEADS_WRITE),
  validateBody(nurtureSendBodySchema),
  adminNurtureSend,
);
router.get('/leads/:id/nurture/logs', requirePermission(P.LEADS_READ), adminNurtureLogs);
router.get('/leads/:id/referrals', requirePermission(P.LEADS_READ), adminListLeadReferrals);
router.post(
  '/leads/:id/referrals',
  requirePermission(P.LEADS_WRITE),
  validateBody(referralPostBodySchema),
  adminCreateLeadReferral,
);
router.post(
  '/leads/:id/calendly/cancel-booking',
  requirePermission(P.LEADS_WRITE),
  validateBody(adminCalendlyCancelBookingBodySchema),
  adminCancelLeadCalendlyBooking,
);
router.get(
  '/referrals/:id/lead-details',
  requirePermission(P.REFERRALS_READ),
  validateQuery(adminActingUserIdSchema),
  adminReferralLeadDetails,
);
router.post(
  '/referrals/:id/process',
  requirePermission(P.REFERRALS_WRITE),
  validateActingUserId(adminActingUserIdSchema),
  adminProcessReferralAsProfessional,
);
router.patch(
  '/referrals/:id/as-professional',
  requirePermission(P.REFERRALS_WRITE),
  validateActingUserId(adminActingUserIdSchema),
  validateBody(referralPatchBodySchema.keys({ acting_user_id: objectId.optional() })),
  adminPatchReferralAsProfessional,
);
router.get('/leads/:id', requirePermission(P.LEADS_READ), getAdminLead);
router.patch('/leads/:id', requirePermission(P.LEADS_WRITE), validateBody(adminPatchLeadSchema), patchAdminLead);
router.delete('/leads/:id', requirePermission(P.LEADS_WRITE), deleteAdminLead);

router.get('/properties', requirePermission(P.PROPERTIES_READ), listAdminProperties);
router.get('/properties/:id', requirePermission(P.PROPERTIES_READ), getAdminProperty);
router.patch(
  '/properties/:id',
  requirePermission(P.PROPERTIES_WRITE),
  validateBody(adminPatchPropertySchema),
  patchAdminProperty,
);
router.delete('/properties/:id', requirePermission(P.PROPERTIES_WRITE), deleteAdminProperty);

router.get('/subscriptions', requirePermission(P.SUBSCRIPTIONS_READ), listAdminSubscriptions);
router.get('/subscriptions/:userId', requirePermission(P.SUBSCRIPTIONS_READ), getAdminSubscription);
router.patch(
  '/subscriptions/:userId',
  requirePermission(P.SUBSCRIPTIONS_WRITE),
  validateBody(adminPatchSubscriptionSchema),
  patchAdminSubscription,
);

router.get('/referrals', requirePermission(P.REFERRALS_READ), listAdminReferrals);
router.get('/referrals/:id', requirePermission(P.REFERRALS_READ), getAdminReferral);
router.patch(
  '/referrals/:id',
  requirePermission(P.REFERRALS_WRITE),
  validateBody(adminPatchReferralSchema),
  patchAdminReferral,
);

router.get('/nurture-followup', requirePermission(P.LEADS_READ), adminGetNurtureFollowup);
router.patch(
  '/nurture-followup',
  requirePermission(P.LEADS_WRITE),
  validateBody(adminNurtureFollowupSchema),
  adminSetNurtureFollowup,
);
router.get('/sales-pipeline', requirePermission(P.LEADS_READ), adminListSalesPipeline);
router.get('/sales-pipeline/call-list', requirePermission(P.LEADS_READ), adminListSalesCallQueue);
router.post('/sales-pipeline/bounced/delete', requirePermission(P.LEADS_WRITE), adminDeleteBouncedSalesLeads);
router.post('/sales-pipeline/call-list/pause', requirePermission(P.LEADS_WRITE), adminPauseSalesCallList);
router.get('/sales-pipeline/:id', requirePermission(P.LEADS_READ), adminGetSalesLead);
router.delete('/sales-pipeline/:id', requirePermission(P.LEADS_WRITE), adminDeleteSalesLead);
router.post('/sales-pipeline/:id/insights', requirePermission(P.LEADS_WRITE), adminInsightSalesLead);
router.post('/sales-pipeline/:id/close', requirePermission(P.LEADS_WRITE), validateBody(adminSalesLeadCloseSchema), adminCloseSalesLead);
router.post('/sales-pipeline/:id/call-queue', requirePermission(P.LEADS_WRITE), validateBody(adminSalesCallQueueSchema), adminDecideSalesCallQueue);
router.post('/sales-pipeline/:id/campaign', requirePermission(P.LEADS_WRITE), validateBody(adminSalesLeadCampaignSchema), adminAddSalesLeadToCampaign);
router.post('/sales-pipeline/:id/campaign-enrollment', requirePermission(P.LEADS_WRITE), adminLeadCampaignEnrollmentAction);
router.get('/sales-pipeline/:id/call-link', requirePermission(P.LEADS_READ), adminSalesLeadCallLink);
router.post('/sales-pipeline/:id/call-permission', requirePermission(P.LEADS_WRITE), adminSaveSalesLeadCallPermission);
router.patch(
  '/sales-pipeline/:id/stage',
  requirePermission(P.LEADS_WRITE),
  validateBody(adminPipelineStageSchema),
  adminMoveSalesLeadStage,
);
router.patch(
  '/sales-pipeline/:id/role',
  requirePermission(P.LEADS_WRITE),
  validateBody(adminPipelineRoleSchema),
  adminUpdateSalesLeadRole,
);
router.get('/landing-chat/settings', adminGetLandingChatSettings);
router.put('/landing-chat/settings', validateBody(landingChatSettingsSchema), adminSaveLandingChatSettings);
router.post('/landing-chat/preview', validateBody(landingChatPreviewSchema), adminPreviewLandingChat);
router.post('/landing-chat/faqs/generate', validateBody(landingChatFaqGenerateSchema), adminGenerateLandingChatFaqs);
router.post('/landing-chat/embed', adminEnsureLandingEmbed);
router.get('/voice/sales-settings', adminGetSalesSettings);
router.put('/voice/sales-settings', adminSaveSalesSettings);
router.post('/voice/sales-settings/sample', runCallRecordingUpload, adminSaveSalesVoiceSample);
router.post('/voice/calls', adminStartVoiceCall);
router.post('/voice/calls/preview', (_req, res) => res.status(410).json({ success: false, message: 'Text preview is turned off.' }));
router.post('/voice/calls/livekit', adminStartLiveKitVoice);
router.post('/voice/test-calls', adminStartTestVoice);
router.get('/voice/test-calls/:id/minutes', adminTestCallMinutes);
router.post('/voice/calls/:id/turns', (_req, res) => res.status(410).json({ success: false, message: 'Text preview is turned off.' }));
router.post('/voice/calls/:id/stop', adminStopVoiceCall);
router.get('/voice/calls', adminListVoiceCalls);
router.get('/voice/sales-analytics', adminVoiceSalesAnalytics);
router.get('/voice/calls/:id/recordings', adminListCallRecordings);
router.post('/voice/calls/:id/recording', runCallRecordingUpload, adminStoreCallRecording);
router.get('/voice/recordings/:id/playback', adminRecordingPlayback);
router.get('/voice/calls/:id/transcript', adminCallTranscript);
router.get('/voice/calls/:id/suggestions', (_req, res) => res.status(410).json({ success: false, message: 'Voice suggestions are turned off.' }));
router.post('/voice/suggestions/:id/decision', (_req, res) => res.status(410).json({ success: false, message: 'Voice suggestions are turned off.' }));

import {
  adminCampaignOverview,
  adminCampaignList,
  adminCampaignDetail,
  adminCampaignPreview,
  adminCampaignPause,
  adminCampaignEnd,
  adminCampaignRestart,
  adminCampaignRestartPreview,
  adminCampaignContactAction,
  adminRemoveInvalidContacts,
  adminCampaignAddContact,
  adminCampaignAnalytics,
  adminCampaignContacts,
  adminGlobalContacts,
  adminCampaignEnrollNew,
  adminCampaignContactTimeline,
  adminCampaignContactToSalesLead,
  adminGetPromotion,
  adminSavePromotion,
  adminImportProspects,
  adminCampaignFromContacts,
  adminCampaignLaunch,
  adminCampaignDeleteDraft,
  adminCampaignAudiences,
  adminCampaignTemplate,
  adminSaveCampaignTemplate,
  adminPublishCampaignTemplate,
  adminSendCampaignTestEmail,
  adminGetWeeklySchedule,
  adminSaveWeeklySchedule,
  adminGetCampaignSchedule,
  adminSaveCampaignSchedule,
  adminDuplicateCampaign,
  adminGetRenewalOverview,
  adminGetRenewalSummary,
  adminSaveRenewalSettings,
  adminGetRenewalTemplates,
  adminPreviewRenewalTemplate,
  adminGetRenewalAnalytics,
  adminGetRenewalContacts,
  adminGetRenewalContactDetail,
  adminGetRenewalSentEmails,
  adminPauseRenewal,
  adminResumeRenewal,
  adminStopRenewal,
  adminStartRenewal,
  adminRenewalStopPreview,
  adminRenewalContactAction,
  adminListAbTests,
  adminUpsertAbTest,
  adminUpdateAbTest,
  adminDeleteAbTest,
  adminGetFrequencyRules,
  adminSaveFrequencyRules,
  adminLifecycleSummaries,
  adminLifecycleSummary,
  adminLifecycleOverview,
  adminLifecycleSaveSettings,
  adminLifecycleContacts,
  adminLifecycleContactDetail,
  adminLifecycleContactAction,
  adminLifecycleSentEmails,
  adminLifecycleAnalytics,
  adminLifecyclePause,
  adminLifecycleResume,
  adminLifecycleStopPreview,
  adminLifecycleStop,
  adminLifecycleStart,
  adminCampaignSentEmails,
} from '../controllers/adminCampaignController.js';
import { clearStudioReadsOnWrite, studioRead } from '../controllers/adminCampaign/studioReads.js';
import { adminCampaignPeople } from '../controllers/adminCampaign/campaignPeopleController.js';

router.use('/campaigns', clearStudioReadsOnWrite);

router.get('/campaigns/overview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminCampaignOverview));
router.get('/campaigns/list', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminCampaignList));
router.get('/campaigns/contacts', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminGlobalContacts));
router.get('/campaigns/lifecycle', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminLifecycleSummaries));
router.get('/campaigns/lifecycle/:key/summary', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminLifecycleSummary));
router.get('/campaigns/lifecycle/:key', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminLifecycleOverview));
router.put('/campaigns/lifecycle/:key/settings', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminLifecycleSaveSettings);
router.get('/campaigns/lifecycle/:key/analytics', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminLifecycleAnalytics));
router.get('/campaigns/lifecycle/:key/sent', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminLifecycleSentEmails));
router.get('/campaigns/lifecycle/:key/contacts', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminLifecycleContacts));
router.get('/campaigns/lifecycle/:key/contacts/:contactId', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminLifecycleContactDetail);
router.post('/campaigns/lifecycle/:key/contacts/:contactId/action', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminLifecycleContactAction);
router.get('/campaigns/lifecycle/:key/stop-preview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminLifecycleStopPreview);
router.post('/campaigns/lifecycle/:key/pause', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminLifecyclePause);
router.post('/campaigns/lifecycle/:key/resume', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminLifecycleResume);
router.post('/campaigns/lifecycle/:key/stop', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminLifecycleStop);
router.post('/campaigns/lifecycle/:key/start', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminLifecycleStart);
router.get('/campaigns/renewal/summary', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminGetRenewalSummary));
router.get('/campaigns/renewal', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminGetRenewalOverview));
router.put('/campaigns/renewal/settings', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSaveRenewalSettings);
router.get('/campaigns/renewal/templates', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminGetRenewalTemplates);
router.post('/campaigns/renewal/templates/:stepId/preview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminPreviewRenewalTemplate);
router.get('/campaigns/renewal/analytics', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminGetRenewalAnalytics));
router.get('/campaigns/renewal/sent', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminGetRenewalSentEmails));
router.get('/campaigns/renewal/contacts', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminGetRenewalContacts));
router.get('/campaigns/renewal/contacts/:userId', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminGetRenewalContactDetail);
router.post('/campaigns/renewal/contacts/:userId/action', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminRenewalContactAction);
router.get('/campaigns/renewal/stop-preview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminRenewalStopPreview);
router.post('/campaigns/renewal/pause', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminPauseRenewal);
router.post('/campaigns/renewal/resume', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminResumeRenewal);
router.post('/campaigns/renewal/stop', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminStopRenewal);
router.post('/campaigns/renewal/start', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminStartRenewal);
router.get('/campaigns/sent-emails', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminCampaignSentEmails));
router.get('/campaigns/:key/preview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignPreview);
router.post('/campaigns/:key/preview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignPreview);
router.get('/campaigns/:key/template', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignTemplate);
router.put('/campaigns/:key/template', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSaveCampaignTemplate);
router.post('/campaigns/:key/template/publish', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminPublishCampaignTemplate);
router.post('/campaigns/:key/template/test', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSendCampaignTestEmail);
router.post('/campaigns/:key/pause', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignPause);
router.post('/campaigns/:key/launch', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignLaunch);
router.post('/campaigns/:key/end', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignEnd);
router.get('/campaigns/:key/restart-preview', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignRestartPreview);
router.post('/campaigns/:key/restart', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignRestart);
router.get('/campaigns/:key/analytics', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminCampaignAnalytics));
router.get('/campaigns/:key/people', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignPeople);
router.get('/campaigns/:key/contacts', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminCampaignContacts));
router.get('/campaigns/:key/contacts/timeline', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignContactTimeline);
router.post('/campaigns/:key/contacts/sales-lead', requirePermission(P.LEADS_WRITE), adminCampaignContactToSalesLead);
router.post('/campaigns/contacts/remove', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminRemoveInvalidContacts);
router.post('/campaigns/:key/contacts/action', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignContactAction);
router.post('/campaigns/:key/contacts/enroll-new', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignEnrollNew);
router.post('/campaigns/:key/contacts', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignAddContact);
router.get('/campaigns/promotion', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminGetPromotion);
router.put('/campaigns/promotion', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSavePromotion);
router.get('/campaigns/audiences', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), studioRead(adminCampaignAudiences));
router.get('/campaigns/weekly-schedule', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminGetWeeklySchedule);
router.put('/campaigns/weekly-schedule', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSaveWeeklySchedule);
router.get('/campaigns/:key/schedule', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminGetCampaignSchedule);
router.put('/campaigns/:key/schedule', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSaveCampaignSchedule);
router.post('/campaigns/:key/duplicate', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminDuplicateCampaign);
router.get('/campaigns/ab-tests', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminListAbTests);
router.post('/campaigns/ab-tests', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminUpsertAbTest);
router.put('/campaigns/ab-tests/:id', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminUpdateAbTest);
router.delete('/campaigns/ab-tests/:id', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminDeleteAbTest);
router.get('/campaigns/frequency-rules', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminGetFrequencyRules);
router.put('/campaigns/frequency-rules', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminSaveFrequencyRules);
router.post('/campaigns/prospects/import', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminImportProspects);
router.post('/campaigns/from-contacts', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignFromContacts);
router.get('/campaigns/:key', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_READ), adminCampaignDetail);
router.delete('/campaigns/:key', requirePermission(ADMIN_PERMISSION.CAMPAIGNS_WRITE), adminCampaignDeleteDraft);

export default router;
