import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientProfile from '../../models/ClientProfile.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import LeadMatch from '../../models/LeadMatch.js';
import ConnectionRequest from '../../models/ConnectionRequest.js';
import ProfileViewEvent from '../../models/ProfileViewEvent.js';
import ChatConversation from '../../models/ChatConversation.js';
import ChatMessage from '../../models/ChatMessage.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { enqueueEmail, holdQueuedCampaignEmail } from '../email/emailDeliveryService.js';
import { campaignHoldReason } from './campaignSendStatus.js';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';
import { renderBrandedContentEmail } from './campaignMail.js';
import { isUserSuspendedOrBlocked } from './renewal/renewalAccountGuard.js';
import { lifecycleCustomPath, lifecycleTemplateFor, renderLifecycleBrandedEmail } from './lifecycleTemplates.js';
import { MATCHING_ALLOWANCES, getPlanLimitsForSubscription } from '../billing/entitlements.js';
import { BILLING_PLANS } from '../billing/plans.js';
import { countCapturedLeads, countNurtureSends, countChatbotConversations } from '../billing/planQuota.js';
import { clickUrl, ctaButton, postalFooter, preferencesUrlFor, unsubscribeUrlFor } from './campaignCore.js';
import { isSuppressed, recordCampaignEvent } from './campaignLedger.js';
import { BEHAVIORAL_WINDOWS, DAY, PAID_STATUSES, profileIsIncomplete } from './behavioralQualify.js';
import { preferenceAllows } from './emailPreferences.js';
import { lifecycleSendAllowed } from './lifecycleAdmin/lifecycleControl.js';
import logger from '../../utils/logger.js';


function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function firstNameOf(user) {
  const text = String(user?.first_name || '').trim().split(/\s+/)[0] || '';
  return text ? escapeHtml(text) : 'there';
}

function behavioralStepKey(campaignId, stepId) {
  const text = String(stepId || campaignId || '').toLowerCase();
  if (text.includes('incomplete')) return 'incomplete_profile';
  if (text.includes('match') && !text.includes('allowance') && !text.includes('limit')) return 'new_potential_match';
  if (text.includes('approaching') || text.includes('80')) return 'approaching_allowance';
  if (text.includes('limit') || text.includes('reached') || text.includes('allowance')) return 'limit_reached';
  if (text.includes('storefront')) return 'storefront_viewed';
  if (text.includes('ravi')) return 'frequent_ravi';
  if (text.includes('30')) return 'inactive_30d';
  if (text.includes('14') || text.includes('inactive')) return 'inactive_14d';
  if (text.includes('cancel')) return 'subscription_cancellation';
  return '';
}

function personaFromRole(role) {
  if (role === 'mortgage_broker') return 'mortgage_broker';
  if (role === 'lawyer') return 'lawyer';
  if (role === 'client') return 'buyer';
  return 'realtor';
}

async function alreadySent(key) {
  if (await EmailDelivery.exists({ idempotency_key: key })) return true;
  return Boolean(await CampaignEvent.exists({ kind: 'queued', detail: key }));
}

async function sendBehavioral({ user, campaignId, stepId, subject, bodyHtml, text, key, path = '', category = 'behavioral', checkOverlap = false, now = new Date() }) {
  if (isUserSuspendedOrBlocked(user) || user.role === 'admin') return false;
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) return false;
  if (!(await lifecycleSendAllowed('behavioral_automation', { userId: user._id, email, stepId: behavioralStepKey(campaignId, stepId) }))) return false;
  if (await alreadySent(key)) return false;
  if (await isSuppressed(email)) return false;
  if (category && !(await preferenceAllows(email, category))) return false;
  const holdReason = await campaignHoldReason(email, now, { roleOverlap: true, onboardingOverlap: checkOverlap, userId: user._id });
  const mappedStep = behavioralStepKey(campaignId, stepId);
  const saved = mappedStep ? await lifecycleTemplateFor('behavioral_automation', mappedStep) : null;
  const persona = personaFromRole(user?.role);
  let htmlMessage = '';
  let message = text;
  let finalSubject = subject;
  if (saved) {
    const rendered = renderLifecycleBrandedEmail({
      groupKey: 'behavioral_automation',
      stepId: mappedStep,
      template: saved,
      email,
      firstName: user?.first_name,
      persona,
      ctaPath: lifecycleCustomPath('behavioral_automation', saved) || path,
      preview: false,
    });
    htmlMessage = rendered.html;
    message = rendered.text;
    finalSubject = rendered.subject;
  } else {
    const plainBody = String(text || '').replace(/\r?\nhttps?:\/\/\S+/g, '').trim();
    const hrefMatch = String(bodyHtml || '').match(/href="([^"]+)"/);
    const ctaHref = hrefMatch ? hrefMatch[1] : (absoluteAppUrl(user?.role === 'client' ? '/client-dashboard' : '/dashboard') || 'https://www.nesti.ca/dashboard');
    const rendered = renderBrandedContentEmail({
      subject: saved?.subject || subject,
      preheader: saved?.preheader || '',
      body: plainBody || saved?.body || subject,
      cta: saved?.cta || 'Explore My Dashboard',
      style: saved?.style || null,
      ctaHref,
      email,
      firstName: user?.first_name,
      preview: false,
    });
    htmlMessage = rendered.html;
    message = rendered.text;
    finalSubject = rendered.subject;
  }
  const result = await enqueueEmail({
    email,
    subject: finalSubject,
    htmlMessage,
    message,
    source: 'campaign_journey',
    idempotencyKey: key,
  });
  if (!result?.queued || result?.duplicate) return false;
  if (holdReason) await holdQueuedCampaignEmail(key, holdReason);
  await recordCampaignEvent({
    campaign_id: campaignId,
    step_id: stepId,
    variant: 'a',
    email,
    kind: 'queued',
    detail: key,
    occurred_at: now,
  }).catch(() => null);
  return true;
}

export async function triggerIncompleteProfiles(now = new Date()) {
  const users = await User.find({
    is_active: { $ne: false },
    role: { $in: ['agent', 'mortgage_broker', 'lawyer', 'client'] },
    createdAt: { $gte: new Date(now.getTime() - BEHAVIORAL_WINDOWS.incompleteWithinDays * DAY), $lte: new Date(now.getTime() - BEHAVIORAL_WINDOWS.incompleteAfterDays * DAY) },
  }).sort({ createdAt: -1 }).limit(300).select('email first_name last_name role phone is_active suspended_at status').lean();
  const clientIds = users.filter((user) => user.role === 'client').map((user) => user._id);
  const professionalIds = users.filter((user) => user.role !== 'client').map((user) => user._id);
  const [clientProfiles, professionalProfiles] = await Promise.all([
    clientIds.length ? ClientProfile.find({ user_id: { $in: clientIds } }).lean() : [],
    professionalIds.length ? ProfessionalProfile.find({ user_id: { $in: professionalIds } }).lean() : [],
  ]);
  const clientBy = new Map(clientProfiles.map((row) => [String(row.user_id), row]));
  const professionalBy = new Map(professionalProfiles.map((row) => [String(row.user_id), row]));
  let sent = 0;
  for (const user of users) {
    if (!profileIsIncomplete(user, clientBy.get(String(user._id)), professionalBy.get(String(user._id)))) continue;
    const path = user.role === 'client' ? '/client-dashboard' : '/profile';
    const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'incomplete_profile' }, path);
    const subject = 'Finish your Nesti profile to unlock better matches';
    const ok = await sendBehavioral({
      user,
      campaignId: 'behavioral',
      stepId: 'incomplete_profile',
      subject,
      bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>Your Nesti profile is still missing a few details. Completing it helps Nesti match you with the right people and opportunities.</p>${ctaButton(link, 'Complete my profile')}`,
      text: `${subject}\n${link}`,
      key: `behavior:incomplete_profile:${user._id}`,
      path,
      category: 'behavioral',
      now,
    });
    if (ok) sent += 1;
  }
  return sent;
}

export async function triggerNewPotentialMatches(now = new Date()) {
  const since = new Date(now.getTime() - BEHAVIORAL_WINDOWS.matchLookbackMs);
  const matches = await LeadMatch.find({ createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(100).select('_id user_id lead_type match_score').lean();
  let sent = 0;
  for (const match of matches) {
    if (!match.user_id) continue;
    if (await alreadySent(`match-live:${match._id}`)) continue;
    const user = await User.findById(match.user_id).select('email first_name role is_active suspended_at status').lean();
    if (!user?.email || user.is_active === false) continue;
    const path = `/dashboard?lead=${match._id}`;
    const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'new_potential_match' }, path);
    const subject = 'A new potential match is waiting on Nesti';
    const ok = await sendBehavioral({
      user,
      campaignId: 'behavioral',
      stepId: 'new_potential_match',
      subject,
      bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>A new potential match has been added to your Nesti dashboard. Review the details while interest is fresh.</p>${ctaButton(link, 'View my match')}`,
      text: `${subject}\n${link}`,
      key: `behavior:new_match:${match._id}`,
      path,
      category: 'behavioral',
      now,
    });
    if (ok) sent += 1;
  }
  return sent;
}

export async function triggerMatchingAllowanceAndLimits(now = new Date()) {
  const year = new Date(now);
  year.setUTCMonth(0, 1);
  year.setUTCHours(0, 0, 0, 0);
  const yearNum = year.getUTCFullYear();
  const monthTag = now.toISOString().slice(0, 7);
  const subs = await Subscription.find({ status: { $in: PAID_STATUSES } }).lean();
  let sent = 0;

  for (const sub of subs) {
    const user = await User.findById(sub.user_id).select('email first_name role is_active suspended_at status').lean();
    if (!user?.email || user.is_active === false) continue;
    const planKey = String(sub.plan_key || 'basic').toLowerCase();
    const allowance = planKey === 'basic'
      ? MATCHING_ALLOWANCES.basic_client_opportunities
      : planKey === 'standard'
        ? MATCHING_ALLOWANCES.standard_client_opportunities
        : null;

    if (allowance != null) {
      const used = await LeadMatch.countDocuments({ user_id: user._id, createdAt: { $gte: year } });
      const nextPlan = planKey === 'standard' ? BILLING_PLANS.enterprise : BILLING_PLANS.standard;
      const upgradePath = `/checkout?plan=${nextPlan.plan_key}&billing_period=month`;
      if (used >= allowance) {
        const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'matching_allowance_reached' }, upgradePath);
        const subject = 'You have reached your matching allowance on Nesti';
        const ok = await sendBehavioral({
          user,
          campaignId: 'behavioral',
          stepId: 'matching_allowance_reached',
          subject,
          bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You have used ${used} of your ${allowance} client matching opportunities this year. Upgrade to ${nextPlan.name} (${nextPlan.display_amount}/month USD) to keep receiving matches.</p>${ctaButton(link, `Upgrade to ${nextPlan.name}`)}`,
          text: `${subject}\n${used} of ${allowance}\n${link}`,
          key: `behavior:match_allowance_reached:${user._id}:${yearNum}`,
          path: upgradePath,
          category: 'promotional',
          now,
        });
        if (ok) sent += 1;
      } else if (used >= Math.max(1, Math.floor(allowance * 0.8))) {
        const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'allowance_approaching' }, upgradePath);
        const subject = 'Your Nesti subscription allowance is approaching its limit';
        const ok = await sendBehavioral({
          user,
          campaignId: 'behavioral',
          stepId: 'allowance_approaching',
          subject,
          bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You have used ${used} of ${allowance} client opportunities included on your current plan. Moving to ${nextPlan.name} (${nextPlan.display_amount}/month USD) gives you room to keep growing without pause.</p>${ctaButton(link, `Explore ${nextPlan.name}`)}`,
          text: `${subject}\n${used} of ${allowance}\n${link}`,
          key: `behavior:allowance_approaching:matches:${user._id}:${monthTag}`,
          path: upgradePath,
          category: 'promotional',
          now,
        });
        if (ok) sent += 1;
      }
    }

    const limits = getPlanLimitsForSubscription(sub) || {};
    if (limits.captured_leads && Number.isFinite(limits.captured_leads)) {
      const captured = await countCapturedLeads(user._id);
      const ratio = captured / limits.captured_leads;
      if (ratio >= 0.8 && ratio < 1) {
        const nextPlan = planKey === 'standard' ? BILLING_PLANS.enterprise : BILLING_PLANS.standard;
        const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'allowance_approaching' }, `/checkout?plan=${nextPlan.plan_key}&billing_period=month`);
        const subject = 'Your Nesti lead allowance is almost full';
        const ok = await sendBehavioral({
          user,
          campaignId: 'behavioral',
          stepId: 'allowance_approaching',
          subject,
          bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You have captured ${captured} of your ${limits.captured_leads} included leads. Upgrade to ${nextPlan.name} (${nextPlan.display_amount}/month USD) before hitting your cap.</p>${ctaButton(link, `Upgrade to ${nextPlan.name}`)}`,
          text: `${subject}\n${captured} of ${limits.captured_leads}\n${link}`,
          key: `behavior:allowance_approaching:leads:${user._id}:${monthTag}`,
          path: `/checkout?plan=${nextPlan.plan_key}&billing_period=month`,
          category: 'promotional',
          now,
        });
        if (ok) sent += 1;
      }
    }

    if (limits.followup_actions && Number.isFinite(limits.followup_actions)) {
      const sends = await countNurtureSends(user._id);
      const ratio = sends / limits.followup_actions;
      if (ratio >= 0.8 && ratio < 1) {
        const nextPlan = planKey === 'standard' ? BILLING_PLANS.enterprise : BILLING_PLANS.standard;
        const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'allowance_approaching' }, `/checkout?plan=${nextPlan.plan_key}&billing_period=month`);
        const subject = 'Your automated follow-up allowance is nearing its limit';
        const ok = await sendBehavioral({
          user,
          campaignId: 'behavioral',
          stepId: 'allowance_approaching',
          subject,
          bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You have sent ${sends} of ${limits.followup_actions} automated follow-ups on your current plan. Upgrade to ${nextPlan.name} (${nextPlan.display_amount}/month USD) to keep automation running.</p>${ctaButton(link, `Upgrade to ${nextPlan.name}`)}`,
          text: `${subject}\n${sends} of ${limits.followup_actions}\n${link}`,
          key: `behavior:allowance_approaching:nurture:${user._id}:${monthTag}`,
          path: `/checkout?plan=${nextPlan.plan_key}&billing_period=month`,
          category: 'promotional',
          now,
        });
        if (ok) sent += 1;
      }
    }

    if (limits.chatbot_conversations && Number.isFinite(limits.chatbot_conversations)) {
      const chats = await countChatbotConversations(user._id);
      const ratio = chats / limits.chatbot_conversations;
      if (ratio >= 0.8 && ratio < 1) {
        const nextPlan = planKey === 'standard' ? BILLING_PLANS.enterprise : BILLING_PLANS.standard;
        const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'allowance_approaching' }, `/checkout?plan=${nextPlan.plan_key}&billing_period=month`);
        const subject = 'Your RAVI conversation allowance is nearing its limit';
        const ok = await sendBehavioral({
          user,
          campaignId: 'behavioral',
          stepId: 'allowance_approaching',
          subject,
          bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>Your account has used ${chats} of ${limits.chatbot_conversations} RAVI conversations included on your current plan. Upgrade to ${nextPlan.name} (${nextPlan.display_amount}/month USD) to keep conversations running.</p>${ctaButton(link, `Upgrade to ${nextPlan.name}`)}`,
          text: `${subject}\n${chats} of ${limits.chatbot_conversations}\n${link}`,
          key: `behavior:allowance_approaching:chatbot:${user._id}:${monthTag}`,
          path: `/checkout?plan=${nextPlan.plan_key}&billing_period=month`,
          category: 'promotional',
          now,
        });
        if (ok) sent += 1;
      }
    }
  }

  const peerRows = await ConnectionRequest.aggregate([
    { $match: { kind: 'peer', createdAt: { $gte: year } } },
    { $group: { _id: '$from_user_id', total: { $sum: 1 } } },
    { $match: { total: { $gte: MATCHING_ALLOWANCES.free_peer_requests } } },
    { $limit: 100 },
  ]);
  for (const row of peerRows) {
    const user = await User.findById(row._id).select('email first_name role is_active suspended_at status').lean();
    if (!user?.email || user.is_active === false) continue;
    const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'matching_allowance_reached' }, '/checkout?plan=standard&billing_period=month');
    const subject = 'You have reached your peer connection allowance';
    const ok = await sendBehavioral({
      user,
      campaignId: 'behavioral',
      stepId: 'matching_allowance_reached',
      subject,
      bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You have used ${row.total} of ${MATCHING_ALLOWANCES.free_peer_requests} included peer connection requests this year. Upgrade your Nesti membership to keep expanding your network.</p>${ctaButton(link, 'Expand my network')}`,
      text: `${subject}\n${link}`,
      key: `behavior:peer_allowance_reached:${user._id}:${yearNum}`,
      path: '/checkout?plan=standard&billing_period=month',
      category: 'promotional',
      now,
    });
    if (ok) sent += 1;
  }

  return sent;
}

export async function triggerPremiumStorefrontViewed(now = new Date()) {
  const since = new Date(now.getTime() - BEHAVIORAL_WINDOWS.storefrontDays * DAY);
  const views = await ProfileViewEvent.find({
    event_type: 'profile_view',
    visitor_user_id: { $ne: null },
    timestamp: { $gte: since },
  }).sort({ timestamp: -1 }).limit(500).select('user_id visitor_user_id').lean();
  const weekTag = `${now.toISOString().slice(0, 7)}-W${Math.ceil(now.getUTCDate() / 7)}`;
  const seen = new Set();
  let sent = 0;

  for (const view of views) {
    const visitorId = String(view.visitor_user_id || '');
    if (!visitorId || visitorId === String(view.user_id || '') || seen.has(visitorId)) continue;
    seen.add(visitorId);
    const user = await User.findById(visitorId).select('email first_name role is_active suspended_at status').lean();
    if (!user?.email || user.is_active === false || user.role === 'admin' || user.role === 'client') continue;
    const sub = await Subscription.findOne({ user_id: user._id }).select('plan_key status').lean();
    if (sub && PAID_STATUSES.includes(String(sub.status || '')) && sub.plan_key === 'enterprise') continue;
    const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'premium_storefront_viewed' }, '/pricing');
    const subject = 'Build a storefront that turns visitors into clients';
    const ok = await sendBehavioral({
      user,
      campaignId: 'behavioral',
      stepId: 'premium_storefront_viewed',
      subject,
      bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You recently explored a live Nesti storefront. You can launch your own interactive storefront with built-in AI lead capture and booking directly from your Nesti workspace.</p>${ctaButton(link, 'Explore storefront plans')}`,
      text: `${subject}\n${link}`,
      key: `behavior:storefront_viewed:${user._id}:${weekTag}`,
      path: '/pricing',
      category: 'promotional',
      checkOverlap: true,
      now,
    });
    if (ok) sent += 1;
  }
  return sent;
}

export async function recordStorefrontViewBehavioral(userId, now = new Date()) {
  if (!userId) return false;
  const user = await User.findById(userId).select('email first_name role is_active suspended_at status').lean();
  if (!user?.email || user.is_active === false || user.role === 'admin') return false;
  const weekTag = `${now.toISOString().slice(0, 7)}-W${Math.ceil(now.getUTCDate() / 7)}`;
  const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'premium_storefront_viewed' }, '/pricing');
  const subject = 'Build a storefront that turns visitors into clients';
  return sendBehavioral({
    user,
    campaignId: 'behavioral',
    stepId: 'premium_storefront_viewed',
    subject,
    bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>You recently explored a premium Nesti storefront. Launch your own storefront with RAVI, instant booking, and lead capture.</p>${ctaButton(link, 'Explore storefront plans')}`,
    text: `${subject}\n${link}`,
    key: `behavior:storefront_viewed:${user._id}:${weekTag}`,
    path: '/pricing',
    category: 'promotional',
    checkOverlap: true,
    now,
  });
}

export async function triggerFrequentRaviUsage(now = new Date()) {
  const since = new Date(now.getTime() - BEHAVIORAL_WINDOWS.raviDays * DAY);
  const monthTag = now.toISOString().slice(0, 7);
  const convRows = await ChatConversation.aggregate([
    { $match: { last_interaction_at: { $gte: since } } },
    { $group: { _id: '$user_id', conversations: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $limit: 100 },
  ]);
  let sent = 0;

  for (const row of convRows) {
    if (!row._id) continue;
    const [msgCount, callCount] = await Promise.all([
      ChatMessage.countDocuments({ conversation_id: { $in: row.ids }, createdAt: { $gte: since } }),
      ProfessionalCall.countDocuments({ user_id: String(row._id), createdAt: { $gte: since } }),
    ]);
    const totalActivity = Number(row.conversations || 0) + Number(callCount || 0);
    if (msgCount < 5 && totalActivity < 3) continue;
    const user = await User.findById(row._id).select('email first_name role is_active suspended_at status').lean();
    if (!user?.email || user.is_active === false || user.role === 'admin') continue;
    const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'frequent_ravi_usage' }, '/meet-ravi');
    const summaryParts = [
      row.conversations ? `${row.conversations} RAVI conversation${row.conversations === 1 ? '' : 's'}` : '',
      msgCount ? `${msgCount} messages` : '',
      callCount ? `${callCount} AI voice call${callCount === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(', ');
    const subject = 'You are getting real momentum with RAVI';
    const ok = await sendBehavioral({
      user,
      campaignId: 'behavioral',
      stepId: 'frequent_ravi_usage',
      subject,
      bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>Over the last 7 days, RAVI handled ${summaryParts} on your Nesti account. Unlock more automation, follow-ups, and AI capacity whenever you are ready to scale.</p>${ctaButton(link, 'See what else RAVI can do')}`,
      text: `${subject}\n${summaryParts}\n${link}`,
      key: `behavior:frequent_ravi:${user._id}:${monthTag}`,
      path: '/meet-ravi',
      category: 'behavioral',
      checkOverlap: true,
      now,
    });
    if (ok) sent += 1;
  }
  return sent;
}

export async function triggerInactive14And30Days(now = new Date()) {
  const users = await User.find({
    last_login_at: { $gte: new Date(now.getTime() - BEHAVIORAL_WINDOWS.inactiveWithinDays * DAY), $lte: new Date(now.getTime() - BEHAVIORAL_WINDOWS.inactiveAfterDays * DAY) },
    is_active: { $ne: false },
    role: { $ne: 'admin' },
  }).sort({ last_login_at: 1 }).limit(150).select('email first_name role last_login_at is_active suspended_at status').lean();
  let sent = 0;

  for (const user of users) {
    if (!user.email || !user.last_login_at) continue;
    const sinceMs = new Date(user.last_login_at).getTime();
    const idleDays = Math.floor((now.getTime() - sinceMs) / DAY);
    const home = user.role === 'client' ? '/client-dashboard' : '/dashboard';

    if (idleDays >= BEHAVIORAL_WINDOWS.inactiveLongDays) {
      const [matches, chats] = await Promise.all([
        LeadMatch.countDocuments({ user_id: user._id }),
        ChatConversation.countDocuments({ user_id: user._id }),
      ]);
      const facts = [
        matches ? `${matches} match${matches === 1 ? '' : 'es'} in your workspace` : '',
        chats ? `${chats} RAVI conversation${chats === 1 ? '' : 's'} saved` : '',
      ].filter(Boolean);
      const detailLine = facts.length
        ? `Your account still has ${facts.join(' and ')} waiting for you.`
        : 'Your Nesti workspace, settings, and tools are ready whenever you want to pick back up.';
      const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'inactive_30d' }, home);
      const subject = 'We kept your Nesti workspace ready for you';
      const ok = await sendBehavioral({
        user,
        campaignId: 'behavioral',
        stepId: 'inactive_30d',
        subject,
        bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>It has been over 30 days since your last visit to Nesti. ${detailLine}</p>${ctaButton(link, 'Return to Nesti')}`,
        text: `${subject}\n${detailLine}\n${link}`,
        key: `behavior:inactive_30d:${user._id}:${sinceMs}`,
        path: home,
        category: 'behavioral',
        now,
      });
      if (ok) sent += 1;
    } else if (idleDays >= 14) {
      const link = clickUrl({ email: user.email, campaign_id: 'behavioral', step_id: 'inactive_14d' }, home);
      const subject = 'It has been two weeks — check in on your Nesti dashboard';
      const ok = await sendBehavioral({
        user,
        campaignId: 'behavioral',
        stepId: 'inactive_14d',
        subject,
        bodyHtml: `<p>Hi ${firstNameOf(user)},</p><p>It has been 14 days since you last signed in to Nesti. Take two minutes to check your matches, messages, and next steps.</p>${ctaButton(link, 'Open my dashboard')}`,
        text: `${subject}\n${link}`,
        key: `behavior:inactive_14d:${user._id}:${sinceMs}`,
        path: home,
        category: 'behavioral',
        now,
      });
      if (ok) sent += 1;
    }
  }
  return sent;
}

export async function recordSubscriptionCancellationBehavioral(userId, subscriptionId, now = new Date()) {
  if (!userId || !subscriptionId) return false;
  const user = await User.findById(userId).select('email first_name role is_active suspended_at status').lean();
  if (!user?.email || user.role === 'admin') return false;
  return sendBehavioral({
    user,
    campaignId: 'behavioral',
    stepId: 'subscription_cancellation',
    subject: 'We would love to hear from you',
    bodyHtml: '',
    text: '',
    path: '/contact',
    key: `behavior:cancellation:${userId}:${subscriptionId}`,
    now,
  });
}

export async function runBehavioralTriggers(now = new Date()) {
  const results = {};
  const run = async (name, fn) => {
    try {
      return await fn();
    } catch (error) {
      logger.warn(`Behavioral ${name} skipped`, { error: error?.message });
      return 0;
    }
  };
  results.incomplete_profile = await run('incomplete profile', () => triggerIncompleteProfiles(now));
  results.new_potential_match = await run('new match', () => triggerNewPotentialMatches(now));
  results.allowance_and_limits = await run('allowance', () => triggerMatchingAllowanceAndLimits(now));
  results.premium_storefront_viewed = await run('storefront', () => triggerPremiumStorefrontViewed(now));
  results.frequent_ravi_usage = await run('ravi', () => triggerFrequentRaviUsage(now));
  results.inactive_14_30 = await run('inactive', () => triggerInactive14And30Days(now));
  return results;
}
