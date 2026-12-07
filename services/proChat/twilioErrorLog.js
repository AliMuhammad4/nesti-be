const seenAlerts = new Set();

const TRIAL_ERRORS = {
  32100: 'Trial accounts can only call verified caller IDs. Verify the number in the Twilio console, or upgrade the account.',
  21219: 'A trial account can only call verified numbers. Verify the number in the Twilio console, or upgrade the account.',
  21215: 'Twilio blocked this call from the trial account.',
  21216: 'Twilio geo permissions blocked this country.',
};

function text(value) {
  return String(value || '').trim();
}

function clean(value) {
  return text(value)
    .replace(/\+\d{6,}/g, 'a phone number')
    .replace(/\s+/g, ' ')
    .slice(0, 220);
}

function alertMessage(alert) {
  let raw = text(alert?.alert_text || alert?.alertText).replace(/\+/g, ' ');
  try { raw = decodeURIComponent(raw); } catch { }
  const message = raw.match(/(?:^|[?&])Msg=([^&]+)/i);
  return clean(message ? message[1] : raw);
}

export function formatTwilioAlert(alert) {
  const code = text(alert?.error_code || alert?.errorCode);
  const message = TRIAL_ERRORS[code] || alertMessage(alert) || 'Twilio recorded an error for this call.';
  return `Twilio error. Code: ${code || 'unknown'}. Message: ${message}`;
}

export function uniqueTwilioLines(lines) {
  const seen = new Set();
  return (lines || []).filter((line) => {
    const code = (String(line).match(/Code:\s*([0-9]+)/) || [])[1] || line;
    if (seen.has(code)) return false;
    seen.add(code);
    return true;
  });
}

export function callFailureMessage(line) {
  const raw = text(line);
  const code = raw.match(/Code:\s*([0-9]+)/);
  const message = raw.match(/Message:\s*(.+)$/);
  if (message) return `Twilio ${code?.[1] || 'error'}. ${message[1]}`;
  return raw;
}

function twilioAuth() {
  const accountSid = text(process.env.TWILIO_ACCOUNT_SID);
  const authToken = text(process.env.TWILIO_AUTH_TOKEN);
  if (!accountSid || !authToken) return null;
  return { accountSid, authToken };
}

export async function recentTwilioErrors({
  since = Date.now() - 15 * 60 * 1000,
  fetchImpl = fetch,
  seen = seenAlerts,
  callSid = '',
} = {}) {
  const auth = twilioAuth();
  if (!auth) {
    return { lines: ['Twilio error log. Account details are missing, so Twilio errors cannot be read.'], items: [], problem: true };
  }
  const url = new URL('https://monitor.twilio.com/v1/Alerts');
  url.searchParams.set('PageSize', '20');
  url.searchParams.set('StartDate', new Date(since).toISOString().slice(0, 10));
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Basic ${Buffer.from(`${auth.accountSid}:${auth.authToken}`).toString('base64')}` },
    });
  } catch (error) {
    return { lines: [`Twilio error log. The error list could not be read (${text(error?.message) || 'unknown error'}).`], items: [], problem: true };
  }
  if (!response.ok) {
    return { lines: [`Twilio error log. Twilio did not return the error list (http ${response.status}).`], items: [], problem: true };
  }
  const body = await response.json().catch(() => ({}));
  const lines = [];
  const items = [];
  for (const alert of body?.alerts || []) {
    const sid = text(alert?.sid);
    const level = text(alert?.log_level).toLowerCase();
    const at = Date.parse(alert?.date_created || alert?.date_generated || '');
    if (level && level !== 'error' && level !== 'warning') continue;
    if (callSid && text(alert?.resource_sid) !== callSid) continue;
    if (sid && seen.has(sid)) continue;
    if (!Number.isNaN(at) && at < since - 15_000) continue;
    if (sid) seen.add(sid);
    const line = formatTwilioAlert(alert);
    lines.push(line);
    items.push({ at: Number.isNaN(at) ? 0 : at, line });
  }
  return { lines, items, problem: false };
}

let alertCache = { at: 0, since: 0, items: [] };

export async function cachedTwilioErrors({ since = Date.now() - 24 * 60 * 60 * 1000 } = {}) {
  const now = Date.now();
  if (now - alertCache.at < 45_000 && alertCache.since <= since) {
    const items = alertCache.items.filter((item) => !item.at || item.at >= since - 15_000);
    return { lines: items.map((item) => item.line), items, problem: false };
  }
  const result = await recentTwilioErrors({ since, seen: new Set() });
  if (!result.problem) alertCache = { at: now, since, items: result.items || [] };
  return result;
}

export async function logTwilioCallErrors({
  since = Date.now() - 2 * 60 * 1000,
  fetchImpl = fetch,
  wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  callSid = '',
} = {}) {
  await wait(1000);
  const last = await recentTwilioErrors({ since, fetchImpl, callSid });
  if (last.problem || !last.lines.length) return { ...last, lines: last.lines || [] };
  const lines = uniqueTwilioLines(last.lines);
  if (!callSid && lines.length > 1) return { ...last, lines: [] };
  return { ...last, lines };
}
