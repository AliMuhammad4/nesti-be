import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resend } from 'resend';
import logger from './logger.js';
import { supportEmail } from '../constants/support.js';

const EMAIL_ICON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend/public/email');
const EMAIL_ICONS = ['home', 'message', 'calendar', 'chart', 'check'];

const ICON_DATA_URIS = Object.fromEntries(await Promise.all(EMAIL_ICONS.map(async (name) => {
  try {
    return [name, `data:image/png;base64,${(await readFile(path.join(EMAIL_ICON_DIR, `icon-${name}.png`))).toString('base64')}`];
  } catch {
    return [name, ''];
  }
})));

function withInlineIconSources(html) {
  let out = String(html || '');
  for (const name of EMAIL_ICONS) {
    out = out.replace(new RegExp(`src="(?:https?://[^"/]+)?/email/icon-${name}\\.png"`, 'g'), `src="cid:nesti-icon-${name}"`);
    if (ICON_DATA_URIS[name]) out = out.replaceAll(`src="${ICON_DATA_URIS[name]}"`, `src="cid:nesti-icon-${name}"`);
  }
  return out;
}

async function inlineIconAttachments(html) {
  const needed = EMAIL_ICONS.filter((name) => String(html || '').includes(`cid:nesti-icon-${name}`));
  return Promise.all(needed.map(async (name) => ({
    filename: `icon-${name}.png`,
    content: await readFile(path.join(EMAIL_ICON_DIR, `icon-${name}.png`)),
    contentType: 'image/png',
    contentId: `nesti-icon-${name}`,
  })));
}

export function isResendConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL);
}

function getFromAddress() {
  const email = process.env.RESEND_FROM_EMAIL;
  const name = process.env.RESEND_FROM_NAME;
  if (!email) return '';
  return name ? `${name} <${email}>` : email;
}

function asInt(value, fallback, { min = 1, max = 120000 } = {}) {
  const n = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function withTimeout(promise, timeoutMs, onTimeout) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`Email send timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function isTransientEmailError(error) {
  const message = String(error?.message || '').toLowerCase();
  if (!message) return false;
  return (
    message.includes('429') ||
    message.includes('rate limit') ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnreset') ||
    message.includes('socket hang up') ||
    message.includes('network') ||
    message.includes('abort') ||
    message.includes('temporar') ||
    message.includes('service unavailable') ||
    /\b5\d\d\b/.test(message)
  );
}

const recentSends = [];

async function waitForSendSlot() {
  const max = asInt(process.env.RESEND_MAX_PER_SECOND, 8, { min: 1, max: 50 });
  while (recentSends.length && Date.now() - recentSends[0] >= 1000) recentSends.shift();
  if (recentSends.length >= max) {
    await sleep(Math.max(50, 1000 - (Date.now() - recentSends[0])));
    return waitForSendSlot();
  }
  recentSends.push(Date.now());
  return true;
}

const sendEmail = async (options) => {
  const idempotencyKey = String(options?.idempotencyKey || '').trim();
  try {
    if (!isResendConfigured()) {
      throw new Error('Missing Resend config: RESEND_API_KEY or RESEND_FROM_EMAIL');
    }

    if (options.templateAlias || options.templateId) {
      logger.warn('Email templates are not supported with Resend; sending HTML body instead.');
    }

    const resend = new Resend(process.env.RESEND_API_KEY);
    const timeoutMs = asInt(
      options.timeoutMs ?? process.env.RESEND_SEND_TIMEOUT_MS,
      20000,
      { min: 3000, max: 120000 },
    );
    const maxAttempts = asInt(
      options.maxAttempts ?? process.env.RESEND_SEND_MAX_ATTEMPTS,
      3,
      { min: 1, max: 5 },
    );
    // The sending inbox is not monitored: replies go to support unless the caller sets a
    // Reply-To, or passes null/false to send none.
    const replyTo = options.replyTo === undefined ? supportEmail() : options.replyTo;
    await waitForSendSlot();
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const controller = idempotencyKey ? new AbortController() : null;
        const html = withInlineIconSources(options.htmlMessage || `<p>${escapeHtml(options.message)}</p>`);
        const attachments = await inlineIconAttachments(html);
        const payload = {
          from: getFromAddress(),
          to: [options.email],
          subject: options.subject,
          text: options.message,
          html,
          ...(attachments.length ? { attachments } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(options.headers ? { headers: options.headers } : {}),
        };
        const request = idempotencyKey
          ? resend.emails.send(payload, {
            signal: controller.signal,
            idempotencyKey,
          })
          : resend.emails.send(payload);
        const { data, error } = await withTimeout(
          request,
          timeoutMs,
          controller ? () => controller.abort() : undefined,
        );

        if (error) {
          throw new Error(error.message || 'Resend send failed');
        }

        logger.info(`Message sent via Resend: ${data?.id || 'unknown'}`);
        return { success: true, id: data?.id };
      } catch (attemptError) {
        lastError = attemptError;
        if (attempt >= maxAttempts || !isTransientEmailError(attemptError)) {
          throw attemptError;
        }
        const backoffMs = 500 * 2 ** (attempt - 1);
        logger.warn(`Transient email send failure. Retrying attempt ${attempt} of ${maxAttempts} in ${backoffMs}ms. Reason: ${attemptError?.message || 'unknown error'}.`);
        await sleep(backoffMs);
      }
    }

    throw lastError || new Error('Resend send failed');
  } catch (error) {
    logger.error(`Error sending email: ${error.message}`);
    return idempotencyKey
      ? { success: false, error, uncertain: isTransientEmailError(error) }
      : { success: false, error };
  }
};

export default sendEmail;
