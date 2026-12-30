import crypto from 'crypto';
import express from 'express';
import { suppressEmail, journeyCampaignOrigin, recordCampaignEvent } from '../services/campaign/campaignLedger.js';
import { parseDeliveryKey } from '../services/campaign/campaignStats.js';
import CampaignEvent from '../models/CampaignEvent.js';
import EmailDelivery from '../models/EmailDelivery.js';
import logger from '../utils/logger.js';

const router = express.Router();

const TOLERANCE_SECONDS = 5 * 60;

const TRACKED = {
  'email.delivered': 'delivered',
  'email.opened': 'opened',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
};

export function verifySignature(raw, req) {
  const secret = String(process.env.RESEND_WEBHOOK_SECRET || '').trim();
  if (!secret) return process.env.NODE_ENV !== 'production';
  const id = req.get('svix-id');
  const timestamp = req.get('svix-timestamp');
  const signature = req.get('svix-signature') || '';
  if (!id || !timestamp || !signature) return false;
  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(Date.now() / 1000 - sentAt) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = Buffer.from(crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64'));
  return signature.split(' ').some((part) => {
    const given = Buffer.from(String(part.split(',')[1] || ''));
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

function addressOf(item) {
  if (!item) return '';
  if (typeof item === 'object') return String(item.email || item.address || '').trim().toLowerCase();
  return String(item || '').trim().toLowerCase();
}

async function campaignSource(messageId) {
  if (!messageId) return { origin: null, recipient: '' };
  const delivery = await EmailDelivery.findOne({ provider_message_id: messageId }).select('idempotency_key source recipient').lean();
  const recipient = String(delivery?.recipient || '').trim().toLowerCase();
  if (delivery?.source === 'campaign') return { origin: parseDeliveryKey(delivery.idempotency_key), recipient };
  if (delivery?.source === 'campaign_journey' && String(delivery.idempotency_key || '').startsWith('renewal:')) {
    const { parseRenewalDeliveryKey } = await import('../services/campaign/renewalCampaign.js');
    return { origin: parseRenewalDeliveryKey(delivery.idempotency_key), recipient };
  }
  if (delivery?.source === 'campaign_journey') return { origin: await journeyCampaignOrigin(delivery).catch(() => null), recipient };
  if (delivery) return { origin: null, recipient };
  const sent = await CampaignEvent.findOne({ message_id: messageId, kind: 'sent' }).select('campaign_id step_id variant email cycle').lean();
  return sent
    ? { origin: { campaign_id: sent.campaign_id, step_id: sent.step_id, variant: sent.variant, email: sent.email, cycle: sent.cycle || 0 }, recipient: String(sent.email || '').trim().toLowerCase() }
    : { origin: null, recipient: '' };
}

router.post('/', async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!verifySignature(raw, req)) {
    logger.warn('Resend webhook signature rejected');
    return res.status(401).json({ success: false, message: 'Invalid Resend signature' });
  }
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }
  const type = String(body.type || '');
  const kind = TRACKED[type] || (type.includes('complain') ? 'complained' : type.includes('bounce') ? 'bounced' : '');
  if (!kind) return res.json({ success: true, ignored: true });
  const data = body.data || {};
  const messageId = String(data.email_id || '').trim();
  const occurredAt = new Date(data.created_at || body.created_at || Date.now());
  const addresses = []
    .concat(data.to || [])
    .concat(data.email || [])
    .map(addressOf)
    .filter(Boolean);
  const resolved = await campaignSource(messageId);
  const source = resolved.origin;
  if (!addresses.length && resolved.recipient) addresses.push(resolved.recipient);
  if (!addresses.length && source?.email) addresses.push(String(source.email).trim().toLowerCase());
  const negative = kind === 'bounced' || kind === 'complained';
  let recorded = 0;
  for (const email of addresses) {
    if (negative) await suppressEmail(email, kind === 'complained' ? 'complaint' : 'bounce', 'resend');
    const origin = source || (negative ? { campaign_id: '', step_id: '', variant: 'a' } : null);
    if (!origin) continue;
    if (messageId && await CampaignEvent.exists({ message_id: messageId, kind, email })) continue;
    await recordCampaignEvent({
      email,
      kind,
      campaign_id: origin.campaign_id || '',
      step_id: origin.step_id || '',
      variant: origin.variant || 'a',
      cycle: origin.cycle || 0,
      message_id: messageId,
      occurred_at: Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt,
    });
    recorded += 1;
  }
  if (negative) logger.info('Resend suppression recorded', { reason: kind, count: addresses.length });
  return res.json({ success: true, recorded, ...(negative ? { suppressed: addresses.length } : {}) });
});

export default router;
