import express from 'express';
import logger from '../utils/logger.js';
import StripeWebhookEvent from '../models/StripeWebhookEvent.js';
import { getStripeClient } from '../services/billing/stripeClient.js';
import { notifyBillingStripeEvent } from '../services/billing/billingNotifications.js';
import {
  syncCheckoutSession,
  syncStripeSubscription,
  syncSubscriptionSchedule,
  updateInvoicePaymentState,
} from '../services/billing/subscriptionService.js';
import {
  syncStorefrontTemplateCheckoutSession,
  syncStorefrontTemplateSubscription,
} from '../services/billing/storefrontTemplatePurchases.js';
import { syncClientStripeSubscription } from '../services/client/clientSubscriptionService.js';

const router = express.Router();

const HANDLED_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'subscription_schedule.created',
  'subscription_schedule.updated',
  'subscription_schedule.completed',
  'subscription_schedule.released',
  'subscription_schedule.canceled',
  'invoice.paid',
  'invoice.payment_failed',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
]);

const STALE_PROCESSING_MS = 5 * 60 * 1000;

function isSubscriptionScheduleEvent(event) {
  return String(event?.type || '').startsWith('subscription_schedule.');
}

function webhookSecrets() {
  const secret = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  return secret ? [secret] : [];
}

function constructStripeEvent(rawBody, signature) {
  const secrets = webhookSecrets();
  if (!secrets.length) {
    const error = new Error('Stripe webhook secret is not configured');
    error.statusCode = 503;
    throw error;
  }
  const stripe = getStripeClient();
  let lastError = null;
  for (const secret of secrets) {
    try {
      return stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch (err) {
      lastError = err;
    }
  }
  const error = new Error(lastError?.message || 'Invalid Stripe signature');
  error.statusCode = 400;
  throw error;
}

async function claimStripeEvent(event) {
  const eventId = String(event?.id || '').trim();
  if (!eventId) return { shouldProcess: true, eventId: '' };

  const existing = await StripeWebhookEvent.findOne({ event_id: eventId });
  if (existing) {
    if (existing.status === 'completed') {
      return { shouldProcess: false, eventId };
    }

    const isStaleProcessing =
      existing.status === 'processing'
      && Date.now() - new Date(existing.updatedAt).getTime() > STALE_PROCESSING_MS;

    if (existing.status === 'failed' || isStaleProcessing) {
      existing.status = 'processing';
      existing.error = '';
      existing.event_type = String(event?.type || '');
      await existing.save();
      return { shouldProcess: true, eventId };
    }

    // Do not acknowledge an event that another request has only claimed but not
    // completed. A non-2xx response keeps Stripe retrying if that worker crashes.
    return { shouldProcess: false, retryLater: true, eventId };
  }

  await StripeWebhookEvent.create({
    event_id: eventId,
    event_type: String(event?.type || ''),
    status: 'processing',
  });
  return { shouldProcess: true, eventId };
}

async function finalizeStripeEvent(eventId, error) {
  if (!eventId) return;
  await StripeWebhookEvent.updateOne(
    { event_id: eventId },
    {
      $set: {
        status: error ? 'failed' : 'completed',
        error: error?.message || '',
      },
    },
  ).catch((err) => {
    logger.warn('Stripe webhook event finalize failed', {
      event_id: eventId,
      error: err?.message,
    });
  });
}

async function processStripeEvent(event) {
  let result = null;
  switch (event.type) {
    case 'checkout.session.completed':
      if (String(event.data.object?.metadata?.purchase_type || '') === 'storefront_template') {
        result = await syncStorefrontTemplateCheckoutSession(event.data.object);
      } else {
        result = await syncCheckoutSession(event.data.object, event.id, event.created);
      }
      break;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      // Route by metadata, then fall back to which DB collection owns this Stripe sub id
      const stripeSub = event.data.object;
      if (
        String(stripeSub?.metadata?.purchase_type || '').trim() === 'storefront_template'
        || String(stripeSub?.metadata?.subscription_type || '').trim() === 'storefront_template'
      ) {
        result = await syncStorefrontTemplateSubscription(stripeSub, {
          last_stripe_event_id: event.id,
          eventCreated: event.created,
        });
        break;
      }
      const subscriptionType = String(stripeSub?.metadata?.subscription_type || '')
        .trim()
        .toLowerCase();
      const stripeSubscriptionId = String(stripeSub?.id || '').trim();

      let routeToClient = subscriptionType === 'client';
      if (!routeToClient && subscriptionType !== 'professional' && stripeSubscriptionId) {
        const ClientSubscription = (await import('../models/ClientSubscription.js')).default;
        const existingClient = await ClientSubscription.findOne({
          stripe_subscription_id: stripeSubscriptionId,
        })
          .select('_id')
          .lean();
        routeToClient = Boolean(existingClient);
      }

      if (routeToClient) {
        result = await syncClientStripeSubscription(stripeSub, { last_stripe_event_id: event.id, eventCreated: event.created });
      } else {
        result = await syncStripeSubscription(stripeSub, { last_stripe_event_id: event.id, eventCreated: event.created });
      }
      try {
        const { backfillPaymentAttribution } = await import('../services/campaign/campaignJourney.js');
        const customerId = String(typeof stripeSub?.customer === 'object' ? stripeSub.customer?.id || '' : stripeSub?.customer || '');
        if (customerId) await backfillPaymentAttribution({ customerId });
        let userId = result?.user_id || result?.userId || null;
        if (!userId && stripeSubscriptionId) {
          const Subscription = (await import('../models/Subscription.js')).default;
          const ClientSubscription = (await import('../models/ClientSubscription.js')).default;
          const row = routeToClient
            ? await ClientSubscription.findOne({ stripe_subscription_id: stripeSubscriptionId }).select('user_id status').lean()
            : await Subscription.findOne({ stripe_subscription_id: stripeSubscriptionId }).select('user_id status').lean();
          userId = row?.user_id || null;
        }
        const cancelScheduled = event.type === 'customer.subscription.updated'
          && stripeSub?.cancel_at_period_end === true
          && event.data.previous_attributes?.cancel_at_period_end === false;
        const cancelledNow = event.type === 'customer.subscription.deleted'
          && !stripeSub?.cancel_at_period_end
          && !['payment_failed', 'payment_disputed'].includes(String(stripeSub?.cancellation_details?.reason || ''));
        if (userId && (cancelScheduled || cancelledNow)) {
          const { recordSubscriptionCancellationBehavioral } = await import('../services/campaign/behavioralTriggers.js');
          await recordSubscriptionCancellationBehavioral(userId, stripeSubscriptionId);
        }
        if (userId && String(stripeSub?.status || '') === 'active') {
          const { reconcilePaidMembership } = await import('../services/campaign/renewalCampaign.js');
          await reconcilePaidMembership(userId);
        }
        if (userId) {
          const { syncLeadJoinedForUser } = await import('../services/campaign/leadSubscriptionSync.js');
          await syncLeadJoinedForUser(userId);
        }
      } catch (error) {
        logger.warn('Campaign payment backfill skipped', { error: error?.message });
      }
      break;
    }
    case 'subscription_schedule.created':
    case 'subscription_schedule.updated':
    case 'subscription_schedule.completed':
    case 'subscription_schedule.released':
    case 'subscription_schedule.canceled':
      try {
        result = await syncSubscriptionSchedule(event.data.object, event.id, event.created);
      } catch (err) {
        logger.warn('Stripe subscription schedule sync skipped', {
          event_id: event.id,
          event_type: event.type,
          schedule_id: event.data.object?.id,
          error: err?.message,
        });
      }
      break;
    case 'invoice.paid':
      result = await updateInvoicePaymentState(event.data.object, 'paid', event.id, event.created);
      try {
        const { recordPaidInvoice } = await import('../services/campaign/campaignJourney.js');
        await recordPaidInvoice(event.data.object);
      } catch (error) {
        logger.warn('Campaign payment record skipped', { error: error?.message });
      }
      try {
        const amountPaid = Number(event.data.object?.amount_paid || 0);
        if (amountPaid > 0) {
          const SubscriptionPayment = (await import('../models/SubscriptionPayment.js')).default;
          const payment = await SubscriptionPayment.findOne({ stripe_invoice_id: String(event.data.object?.id || '') }).select('user_id amount_cents').lean();
          if (payment?.user_id && Number(payment.amount_cents || amountPaid) > 0) {
            const { reconcilePaidMembership } = await import('../services/campaign/renewalCampaign.js');
            await reconcilePaidMembership(payment.user_id);
          }
        }
      } catch (error) {
        logger.warn('Renewal payment exit skipped', { error: error?.message });
      }
      break;
    case 'invoice.payment_failed':
      result = await updateInvoicePaymentState(event.data.object, 'failed', event.id, event.created);
      break;
    case 'charge.refunded': {
      const { recordChargeRefund } = await import('../services/campaign/campaignJourney.js');
      result = await recordChargeRefund(event.data.object);
      break;
    }
    case 'charge.dispute.created':
    case 'charge.dispute.updated':
    case 'charge.dispute.closed': {
      const { recordDispute } = await import('../services/campaign/campaignJourney.js');
      result = await recordDispute(event.data.object, { closed: event.type === 'charge.dispute.closed' });
      break;
    }
    default:
      return null;
  }

  setImmediate(() => {
    void notifyBillingStripeEvent(event).catch((err) => logger.warn('Stripe billing notification skipped', { event_id: event?.id, error: err?.message }));
  });
  return result;
}

router.post('/', async (req, res) => {
  const signature = req.get('stripe-signature');

  let event;
  try {
    event = constructStripeEvent(req.body, signature);
  } catch (err) {
    const status = err.statusCode === 503 ? 503 : 400;
    if (status === 503) logger.error('Stripe webhook secret is not configured');
    else logger.warn('Stripe webhook signature verification failed', { error: err.message });
    return res.status(status).json({
      success: false,
      message: status === 503 ? 'Stripe webhook not configured' : 'Invalid Stripe signature',
    });
  }

  let eventId = '';
  try {
    const claim = await claimStripeEvent(event);
    eventId = claim.eventId;
    if (!claim.shouldProcess) {
      if (claim.retryLater) {
        return res.status(409).json({ received: false, processing: true });
      }
      return res.json({ received: true, duplicate: true });
    }

    if (!HANDLED_EVENT_TYPES.has(event.type)) {
      await finalizeStripeEvent(eventId, null);
      return res.json({ received: true, ignored: true });
    }

    await processStripeEvent(event);
    await finalizeStripeEvent(eventId, null);
    return res.json({ received: true });
  } catch (err) {
    if (isSubscriptionScheduleEvent(event)) {
      await finalizeStripeEvent(eventId, null);
      logger.warn('Stripe subscription schedule webhook acknowledged after non-critical processing error', {
        event_id: event?.id,
        event_type: event?.type,
        error: err.message,
        stack: err.stack,
      });
      return res.json({ received: true, schedule_sync_deferred: true });
    }

    await finalizeStripeEvent(eventId, err);
    logger.error('Stripe webhook processing failed', {
      event_id: event?.id,
      event_type: event?.type,
      error: err.message,
      stack: err.stack,
    });
    return res.status(500).json({ success: false, message: 'Stripe webhook processing failed' });
  }
});

export default router;
