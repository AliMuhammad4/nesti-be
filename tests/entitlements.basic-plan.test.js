import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEATURES,
  SUBSCRIPTION_PLAN,
  BASIC_FEATURES,
  STANDARD_FEATURES,
  hasFeature,
  getPlanLimits,
  getPlanLimitsForSubscription,
  getEffectivePlan,
  getStorefrontVisitorCapabilities,
} from '../services/billing/entitlements.js';

function mockSubscription(planKey, status = 'active') {
  return { plan_key: planKey, status };
}

test('Basic plan limits are 150 saved leads', () => {
  const limits = getPlanLimits(SUBSCRIPTION_PLAN.BASIC);
  assert.equal(limits.captured_leads, 150);
  assert.equal(limits.followup_actions, null);
});

test('Standard plan limits are unlimited saved leads', () => {
  const limits = getPlanLimits(SUBSCRIPTION_PLAN.STANDARD);
  assert.equal(limits.captured_leads, null);
  assert.equal(limits.followup_actions, null);
});

test('Enterprise plan limits are unlimited', () => {
  const limits = getPlanLimits(SUBSCRIPTION_PLAN.ENTERPRISE);
  assert.equal(limits.captured_leads, null);
  assert.equal(limits.followup_actions, null);
});

test('Basic includes PRO_CHAT_DM but not Standard-only features', () => {
  assert.equal(BASIC_FEATURES.has(FEATURES.PRO_CHAT_DM), true);
  assert.equal(BASIC_FEATURES.has(FEATURES.REFERRALS_MANUAL), true);
  assert.equal(BASIC_FEATURES.has(FEATURES.REFERRALS_INVITES), false);
  assert.equal(BASIC_FEATURES.has(FEATURES.CRM_LEAD_CONVERSATION), false);
  assert.equal(BASIC_FEATURES.has(FEATURES.PUBLIC_PROFILE), false);
  assert.equal(BASIC_FEATURES.has(FEATURES.DASHBOARD_ANALYTICS), true);
  assert.equal(BASIC_FEATURES.has(FEATURES.WORKSPACE_ANALYTICS_PAGE), false);
  assert.equal(BASIC_FEATURES.has(FEATURES.REPORTS_AI_MONTHLY), false);
  assert.equal(BASIC_FEATURES.has(FEATURES.PRO_CHAT), false);
  assert.equal(BASIC_FEATURES.has(FEATURES.LEADS_INSIGHTS_ADVANCED), false);
});

test('Standard includes moved features and group chat', () => {
  assert.equal(STANDARD_FEATURES.has(FEATURES.REFERRALS_MANUAL), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.REFERRALS_INVITES), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.CRM_LEAD_CONVERSATION), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.PUBLIC_PROFILE), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.DASHBOARD_ANALYTICS), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.WORKSPACE_ANALYTICS_PAGE), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.REPORTS_AI_MONTHLY), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.PRO_CHAT), true);
  assert.equal(STANDARD_FEATURES.has(FEATURES.LEADS_FOLLOWUP_AUTOMATED), true);
});

test('hasFeature gates lead conversation by plan; the free web page is on every plan', () => {
  const basicSub = mockSubscription('basic');
  const standardSub = mockSubscription('standard');

  assert.equal(hasFeature(basicSub, FEATURES.CRM_LEAD_CONVERSATION), false);
  assert.equal(hasFeature(standardSub, FEATURES.CRM_LEAD_CONVERSATION), true);
  assert.equal(hasFeature(basicSub, FEATURES.PUBLIC_PROFILE), true);
  assert.equal(hasFeature(standardSub, FEATURES.PUBLIC_PROFILE), true);
  // After the trial ends the free web page stays on; with no subscription row
  // (credentials not approved yet) it stays off.
  assert.equal(hasFeature({ status: 'expired', plan_key: 'basic' }, FEATURES.PUBLIC_PROFILE), true);
  assert.equal(hasFeature(null, FEATURES.PUBLIC_PROFILE), false);
  assert.equal(hasFeature({ status: 'expired', plan_key: 'basic' }, FEATURES.CHATBOT_BASIC), false);
  assert.equal(hasFeature(basicSub, FEATURES.PRO_CHAT_DM), true);
  assert.equal(hasFeature(basicSub, FEATURES.PRO_CHAT), false);
  assert.equal(hasFeature(basicSub, FEATURES.REFERRALS_MANUAL), true);
  assert.equal(hasFeature(basicSub, FEATURES.REFERRALS_INVITES), false);
  assert.equal(hasFeature(standardSub, FEATURES.REFERRALS_INVITES), true);
});

test('a basic trial can preview the website builder without publishing it', () => {
  const trialSub = {
    status: 'free_trial',
    plan_key: 'basic',
    trial_end: new Date(Date.now() + 86400000),
  };
  assert.equal(getEffectivePlan(trialSub), SUBSCRIPTION_PLAN.BASIC);
  assert.equal(hasFeature(trialSub, FEATURES.PUBLIC_PROFILE), true);
  assert.equal(hasFeature(trialSub, FEATURES.ASSISTANT_PROFESSIONAL), true);
  assert.equal(hasFeature(trialSub, FEATURES.VOICE_AGENT), false);
  assert.equal(hasFeature(mockSubscription('basic'), FEATURES.ASSISTANT_PROFESSIONAL), false);
  const trialLimits = getPlanLimitsForSubscription(trialSub);
  assert.equal(trialLimits.captured_leads, 150);
});

test('enterprise unlocks the voice agent and call history', () => {
  const enterprise = mockSubscription('enterprise');
  assert.equal(hasFeature(enterprise, FEATURES.VOICE_AGENT), true);
  assert.equal(hasFeature(enterprise, FEATURES.CALL_HISTORY), true);
  assert.equal(hasFeature(mockSubscription('standard'), FEATURES.VOICE_AGENT), false);
});

test('storefront visitor capabilities hide voice and advanced AI on Basic', () => {
  const basic = getStorefrontVisitorCapabilities(mockSubscription('basic'));
  const standard = getStorefrontVisitorCapabilities(mockSubscription('standard'));
  const enterprise = getStorefrontVisitorCapabilities(mockSubscription('enterprise'));

  assert.equal(basic.crm_inquiry, true);
  assert.equal(basic.ravi_studio, false);
  assert.equal(basic.advanced_ai, false);
  assert.equal(basic.calendar, false);
  assert.equal(basic.voice, false);

  assert.equal(standard.ravi_studio, true);
  assert.equal(standard.advanced_ai, true);
  assert.equal(standard.calendar, true);
  assert.equal(standard.voice, false);

  assert.equal(enterprise.voice, true);
  assert.equal(enterprise.calendar, true);
});
