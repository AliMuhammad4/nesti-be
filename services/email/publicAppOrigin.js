import logger from '../../utils/logger.js';

let warned = false;

/** Absolute site origin for links inside emails. Production never falls back to localhost. */
export function publicAppOrigin() {
  const raw = String(process.env.FRONTEND_URL || process.env.APP_URL || process.env.CLIENT_URL || '').trim().replace(/\/+$/, '');
  const local = !raw || /localhost|127\.0\.0\.1/i.test(raw);
  if (process.env.NODE_ENV === 'production' && local) {
    if (!warned) {
      warned = true;
      logger.warn('Public site address is missing or points at localhost. Email links were left out.');
    }
    return '';
  }
  if (raw) return raw;
  return 'http://localhost:3000';
}

export function absoluteAppUrl(path = '') {
  const origin = publicAppOrigin();
  if (!origin) return '';
  const suffix = String(path || '');
  if (!suffix) return origin;
  return `${origin}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
}
