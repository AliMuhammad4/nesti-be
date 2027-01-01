import crypto from 'crypto';
import ClientProfile from '../models/ClientProfile.js';
import User from '../models/User.js';
import {
  calculateHomeownershipMetrics,
  sanitizeClientProfileData,
  updateClientProfileMetrics,
  validateClientProfileData,
} from '../services/client/financialService.js';
import { getClientProfileCompleteness } from '../services/matching/clientProfileMapper.js';
import {
  createClientCheckoutSession,
  getClientSubscriptionPresentationForUser,
  listClientPaidInvoicesForUser,
  cancelClientSubscription,
  changeClientSubscriptionPlan,
  resumeClientSubscription,
} from '../services/client/clientSubscriptionService.js';
import {
  confirmCardUpdateForUser,
  createCardUpdateSessionForUser,
  listPaymentMethodsForUser,
} from '../services/billing/paymentMethodService.js';
import { canonicalClientTier, publicClientPlans } from '../services/client/plans.js';
import { getClientRecommendationsForUser } from '../services/matching/matchRankingService.js';
import { getClientInquiriesForUser } from '../services/client/clientInquiryService.js';
import {
  submitClientAgentInquiry,
  submitClientLawyerInquiry,
  submitClientMortgageBrokerInquiry,
} from '../services/client/clientProfessionalInquiryService.js';
import { USER_ROLE } from '../constants/roles.js';
import { PHONE_INVALID_MESSAGE, PHONE_TAKEN_MESSAGE, isPhoneDuplicateError, normalizePhoneE164 } from '../utils/phone.js';
import { PERSON_NAME_MESSAGE, isValidPersonName } from '../utils/personName.js';

/** Fields the client may never set directly: ownership, ids and server-computed metrics. */
const PROTECTED_CLIENT_PROFILE_FIELDS = [
  'user_id',
  '_id',
  'id',
  '__v',
  'createdAt',
  'updatedAt',
  'down_payment_goal',
  'homeownership_progress_score',
  'months_to_goal',
];

function withoutProtectedClientProfileFields(body = {}) {
  const out = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
  for (const key of PROTECTED_CLIENT_PROFILE_FIELDS) delete out[key];
  return out;
}
import { isR2Configured, uploadBufferToR2 } from '../services/media/r2Client.js';

function safeUploadId(bytes = 6) {
  try {
    return crypto.randomBytes(bytes).toString('hex');
  } catch {
    return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }
}

export async function getClientProfile(req, res) {
  try {
    const userId = req.user._id;
    let profile = await ClientProfile.findOne({ user_id: userId });

    if (!profile) {
      return res.json({
        success: true,
        data: null,
      });
    }

    const metrics = calculateHomeownershipMetrics(profile);
    const completeness = getClientProfileCompleteness(profile?.toObject?.() || profile || {});

    return res.json({
      success: true,
      data: {
        ...profile.toObject(),
        ...metrics,
        profile_completeness: completeness.percentage,
        profile_completion_missing: completeness.missing.map((field) => field.label),
      },
    });
  } catch (error) {
    console.error('Error fetching client profile:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch client profile',
      error: error.message,
    });
  }
}

export async function upsertClientProfile(req, res) {
  try {
    const userId = req.user._id;
    const profileData = sanitizeClientProfileData(withoutProtectedClientProfileFields(req.body || {}));

    const validation = validateClientProfileData(profileData);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: validation.errors,
      });
    }

    let profile = await ClientProfile.findOne({ user_id: userId });

    if (profile) {
      Object.assign(profile, profileData);
      profile = updateClientProfileMetrics(profile);
      await profile.save();
    } else {
      profile = new ClientProfile({
        user_id: userId,
        ...profileData,
      });
      profile = updateClientProfileMetrics(profile);
      await profile.save();
    }

    const metrics = calculateHomeownershipMetrics(profile);
    const completeness = getClientProfileCompleteness(profile?.toObject?.() || profile || {});

    return res.json({
      success: true,
      message: 'Client profile saved successfully',
      data: {
        ...profile.toObject(),
        ...metrics,
        profile_completeness: completeness.percentage,
        profile_completion_missing: completeness.missing.map((field) => field.label),
      },
    });
  } catch (error) {
    console.error('Error saving client profile:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save client profile',
      error: error.message,
    });
  }
}

export async function updateClientSettings(req, res) {
  try {
    const userId = req.user._id;
    const {
      first_name,
      last_name,
      phone,
      annual_income,
      employment_status,
      current_savings,
      monthly_savings,
      dream_home_price,
      home_goal,
      home_goals,
      preferred_location,
      preferred_locations,
      purchase_timeline,
      mortgage_status,
      realtor_status,
      viewing_readiness,
      offer_readiness,
      motivation_reason,
      living_situation,
      purchase_purpose,
      preferred_contact_method,
      best_time_to_contact,
      working_styles,
      priority_tags,
      languages,
      preferred_experience,
      comfort_preferences,
    } = req.body || {};

    const userUpdates = {};
    if (first_name !== undefined) userUpdates.first_name = String(first_name || '').trim();
    if (last_name !== undefined) userUpdates.last_name = String(last_name || '').trim();
    if (phone !== undefined) {
      const normalizedPhone = normalizePhoneE164(phone);
      if (!normalizedPhone) {
        return res.status(400).json({ success: false, message: PHONE_INVALID_MESSAGE });
      }
      if (await User.exists({ phone: normalizedPhone, _id: { $ne: userId } })) {
        return res.status(400).json({ success: false, message: PHONE_TAKEN_MESSAGE });
      }
      userUpdates.phone = normalizedPhone;
    }

    if (!userUpdates.first_name && first_name !== undefined) {
      return res.status(400).json({ success: false, message: 'First name is required' });
    }
    if (!userUpdates.last_name && last_name !== undefined) {
      return res.status(400).json({ success: false, message: 'Last name is required' });
    }
    if (
      (userUpdates.first_name && !isValidPersonName(userUpdates.first_name))
      || (userUpdates.last_name && !isValidPersonName(userUpdates.last_name))
    ) {
      return res.status(400).json({ success: false, message: PERSON_NAME_MESSAGE });
    }

    const profileData = {
      annual_income,
      employment_status,
      current_savings,
      monthly_savings,
      dream_home_price,
      home_goal,
      home_goals,
      preferred_location,
      preferred_locations,
      purchase_timeline,
      mortgage_status,
      realtor_status,
      viewing_readiness,
      offer_readiness,
      motivation_reason,
      living_situation,
      purchase_purpose,
      preferred_contact_method,
      best_time_to_contact,
      working_styles,
      priority_tags,
      languages,
      preferred_experience,
      comfort_preferences,
    };
    // Only the fields that were sent are saved; anything left out keeps its stored value.
    Object.keys(profileData).forEach((key) => {
      if (profileData[key] === undefined) delete profileData[key];
    });

    const sanitizedProfileData = sanitizeClientProfileData(profileData);

    Object.keys(sanitizedProfileData).forEach((key) => {
      if (sanitizedProfileData[key] === undefined) delete sanitizedProfileData[key];
    });

    const validation = validateClientProfileData(sanitizedProfileData);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: validation.errors,
      });
    }

    const user = Object.keys(userUpdates).length
      ? await User.findByIdAndUpdate(userId, userUpdates, { returnDocument: 'after' }).select('-password -otp -reset_password_token')
      : await User.findById(userId).select('-password -otp -reset_password_token');

    let profile = await ClientProfile.findOne({ user_id: userId });
    if (profile) {
      Object.assign(profile, sanitizedProfileData);
      profile = updateClientProfileMetrics(profile);
      await profile.save();
    } else {
      profile = new ClientProfile({ user_id: userId, ...sanitizedProfileData });
      profile = updateClientProfileMetrics(profile);
      await profile.save();
    }

    const metrics = calculateHomeownershipMetrics(profile);
    const completeness = getClientProfileCompleteness(profile?.toObject?.() || profile || {});

    return res.json({
      success: true,
      message: 'Client settings saved successfully',
      user,
      data: {
        ...profile.toObject(),
        ...metrics,
        profile_completeness: completeness.percentage,
        profile_completion_missing: completeness.missing.map((field) => field.label),
      },
    });
  } catch (error) {
    // The unique phone index caught a number another account saved at the same moment.
    if (isPhoneDuplicateError(error)) {
      return res.status(400).json({ success: false, message: PHONE_TAKEN_MESSAGE });
    }
    console.error('Error saving client settings:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save client settings',
      error: error.message,
    });
  }
}

export async function getClientInquiries(req, res) {
  try {
    if (String(req.user?.role || '').toLowerCase() !== USER_ROLE.CLIENT) {
      return res.status(403).json({
        success: false,
        message: 'Only clients can view inquiries',
      });
    }

    const inquiries = await getClientInquiriesForUser(req.user._id, {
      type: String(req.query.type || '').trim(),
      limit: req.query.limit,
      page: req.query.page,
      threadId: req.query.thread_id,
    });

    return res.json({
      success: true,
      ...inquiries,
    });
  } catch (error) {
    console.error('Error fetching client inquiries:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch client inquiries',
      error: error.message,
    });
  }
}

export async function getClientRecommendations(req, res) {
  try {
    if (String(req.user?.role || '').toLowerCase() !== USER_ROLE.CLIENT) {
      return res.status(403).json({
        success: false,
        message: 'Only clients can view professional recommendations',
      });
    }

    const userId = req.user._id;
    const recommendations = await getClientRecommendationsForUser(userId, {
      role: String(req.query.role || '').trim(),
      limit: req.query.limit,
      page: req.query.page,
    });

    return res.json({
      success: true,
      ...recommendations,
    });
  } catch (error) {
    console.error('Error fetching client recommendations:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch client recommendations',
      error: error.message,
    });
  }
}

export async function submitClientLawyerInquiryFromProfile(req, res) {
  try {
    if (String(req.user?.role || '').toLowerCase() !== USER_ROLE.CLIENT) {
      return res.status(403).json({
        success: false,
        message: 'Only clients can submit lawyer inquiries',
      });
    }

    const result = await submitClientLawyerInquiry({
      clientUserId: req.user._id,
      professionalUserId: String(req.params?.professionalId || '').trim(),
      body: req.body || {},
    });
    return res.status(result.status || 200).json(result.body || result);
  } catch (error) {
    console.error('Error submitting client lawyer inquiry:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit inquiry',
      error: error.message,
    });
  }
}

export async function uploadClientAgentInquiryPropertyImages(req, res) {
  try {
    if (String(req.user?.role || '').toLowerCase() !== USER_ROLE.CLIENT) {
      return res.status(403).json({
        success: false,
        message: 'Only clients can upload property images',
      });
    }

    if (!isR2Configured()) {
      return res.status(503).json({
        success: false,
        message: 'Image upload is not configured (missing Cloudflare R2 environment variables).',
      });
    }

    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      return res.status(400).json({ success: false, message: 'Upload at least one property image.' });
    }

    const folder = `nesti/client-agent-inquiries/${String(req.user._id)}/${Date.now()}_${safeUploadId(4)}`;
    const uploaded = await Promise.all(
      files.slice(0, 8).map(async (file, idx) => {
        const objectKey = `${folder}/property_${idx}_${safeUploadId(4)}`;
        const result = await uploadBufferToR2(file.buffer, {
          key: objectKey,
          mimeType: file.mimetype,
        });
        const url = result?.secure_url || result?.url || '';
        return {
          url,
          secure_url: url,
          public_id: result?.public_id || objectKey,
          width: null,
          height: null,
          format: String(file.mimetype || '').split('/')[1] || '',
          bytes: result?.bytes != null ? Number(result.bytes) : Number(file.size || 0) || null,
          original_filename: file.originalname || '',
          uploaded_at: new Date().toISOString(),
        };
      }),
    );

    return res.json({ success: true, images: uploaded.filter((img) => img.url) });
  } catch (error) {
    console.error('Error uploading client agent inquiry images:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Failed to upload property images',
    });
  }
}

export async function submitClientAgentInquiryFromProfile(req, res) {
  try {
    if (String(req.user?.role || '').toLowerCase() !== USER_ROLE.CLIENT) {
      return res.status(403).json({
        success: false,
        message: 'Only clients can submit agent inquiries',
      });
    }

    const result = await submitClientAgentInquiry({
      clientUserId: req.user._id,
      professionalUserId: String(req.params?.professionalId || '').trim(),
      body: req.body || {},
    });
    return res.status(result.status || 200).json(result.body || result);
  } catch (error) {
    console.error('Error submitting client agent inquiry:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit inquiry',
      error: error.message,
    });
  }
}

export async function submitClientMortgageBrokerInquiryFromProfile(req, res) {
  try {
    if (String(req.user?.role || '').toLowerCase() !== USER_ROLE.CLIENT) {
      return res.status(403).json({
        success: false,
        message: 'Only clients can submit mortgage broker inquiries',
      });
    }

    const result = await submitClientMortgageBrokerInquiry({
      clientUserId: req.user._id,
      professionalUserId: String(req.params?.professionalId || '').trim(),
      body: req.body || {},
    });
    return res.status(result.status || 200).json(result.body || result);
  } catch (error) {
    console.error('Error submitting client mortgage broker inquiry:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit inquiry',
      error: error.message,
    });
  }
}

export async function listPublicClientPlans(_req, res) {
  return res.json({
    success: true,
    data: publicClientPlans(),
  });
}

export async function createClientSubscriptionCheckout(req, res) {
  try {
    const userId = req.user._id;
    const { tier, billing_period: billingPeriod } = req.body;
    if (!canonicalClientTier(tier)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid tier. Must be essential, plus, or premium',
      });
    }

    const { checkoutTouch } = await import('../services/campaign/campaignJourney.js');
    const result = await createClientCheckoutSession(userId, tier, billingPeriod, await checkoutTouch(req.user, req.body?.campaign_token));

    return res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error('Error creating client checkout session:', error);
    const status = Number(error.statusCode) || 500;
    return res.status(status).json({
      success: false,
      ...(error.code ? { code: error.code } : {}),
      message: error.message || 'Failed to create checkout session',
    });
  }
}

export async function getClientSubscription(req, res) {
  try {
    const userId = req.user._id;
    const refresh = ['1', 'true', 'yes'].includes(String(req.query?.refresh || '').trim().toLowerCase());
    const subscription = await getClientSubscriptionPresentationForUser(userId, { refreshFromStripe: refresh });

    return res.json({
      success: true,
      data: subscription,
    });
  } catch (error) {
    console.error('Error fetching client subscription:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch subscription',
      error: error.message,
    });
  }
}

export async function getClientSubscriptionInvoices(req, res) {
  try {
    const userId = req.user._id;
    const invoices = await listClientPaidInvoicesForUser(userId, req.query?.limit);

    return res.json({
      success: true,
      data: invoices,
    });
  } catch (error) {
    console.error('Error fetching client subscription invoices:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch subscription invoices',
      error: error.message,
    });
  }
}

export async function cancelClientSubscriptionEndpoint(req, res) {
  try {
    const userId = req.user._id;
    const cancellationReason = String(req.body?.reason || "").trim();
    if (!cancellationReason) {
      return res.status(400).json({
        success: false,
        message: "Cancellation reason is required.",
      });
    }

    const subscription = await cancelClientSubscription(userId, cancellationReason);

    return res.json({
      success: true,
      message: 'Subscription will be canceled at the end of the current period',
      data: subscription,
    });
  } catch (error) {
    console.error('Error canceling client subscription:', error);
    const status = Number(error.statusCode) || 500;
    return res.status(status).json({
      success: false,
      ...(error.code ? { code: error.code } : {}),
      message: error.message || 'Failed to cancel subscription',
    });
  }
}

export async function resumeClientSubscriptionEndpoint(req, res) {
  try {
    const userId = req.user._id;
    const subscription = await resumeClientSubscription(userId);

    return res.json({
      success: true,
      message: 'Subscription will continue renewing automatically',
      data: subscription,
    });
  } catch (error) {
    console.error('Error resuming client subscription:', error);
    const statusCode = Number(error?.statusCode) || 500;
    return res.status(statusCode).json({
      success: false,
      message: error.message || 'Failed to resume subscription',
    });
  }
}

export async function changeClientSubscriptionPlanEndpoint(req, res) {
  try {
    const userId = req.user._id;
    const { tier } = req.body;

    if (!canonicalClientTier(tier)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid tier. Must be essential, plus, or premium',
      });
    }

    const result = await changeClientSubscriptionPlan(userId, tier);
    if (!result.ok) {
      return res.status(result.code || 400).json({
        success: false,
        message: result.message,
      });
    }

    return res.json({
      success: true,
      message: result.changeType === 'downgrade'
        ? `${result.planName} will start on your next renewal date.`
        : result.changeType === 'revert_unpaid_upgrade'
          ? `Restored to ${result.planName}. The unpaid upgrade invoice was removed.`
          : `Upgraded to ${result.planName}. Stripe will invoice the prorated difference today.`,
      changeType: result.changeType,
      effectiveAt: result.effectiveAt || null,
      invoice: result.invoice || null,
      data: result.subscription,
    });
  } catch (error) {
    console.error('Error changing client subscription plan:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to change subscription plan',
    });
  }
}

// Card on file (Stripe-hosted setup page; no Customer Portal). Scoped to the
// client's own ClientSubscription customer inside paymentMethodService.
export async function getClientPaymentMethods(req, res) {
  try {
    const data = await listPaymentMethodsForUser(req.user);
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(502).json({ success: false, message: error?.message || 'Unable to load payment methods.' });
  }
}

export async function createClientCardUpdateSession(req, res) {
  try {
    const result = await createCardUpdateSessionForUser(req.user);
    if (!result.ok) return res.status(result.code || 400).json({ success: false, message: result.message });
    return res.json({ success: true, url: result.url });
  } catch (error) {
    return res.status(502).json({ success: false, message: error?.message || 'Unable to start the card update.' });
  }
}

export async function confirmClientCardUpdate(req, res) {
  try {
    const result = await confirmCardUpdateForUser(req.user, req.body?.session_id);
    if (!result.ok) return res.status(result.code || 400).json({ success: false, message: result.message });
    return res.json({ success: true, message: 'Your card on file was updated.' });
  } catch (error) {
    return res.status(502).json({ success: false, message: error?.message || 'Unable to confirm the card update.' });
  }
}
