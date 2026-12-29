function text(value) {
  return String(value || '');
}

export function prefixUpperBound(prefix) {
  const start = text(prefix);
  if (!start) return '';
  const last = start.charCodeAt(start.length - 1);
  return start.slice(0, -1) + String.fromCharCode(last + 1);
}

export function prefixRange(prefix) {
  const start = text(prefix);
  if (!start) return { _id: { $exists: false } };
  return { idempotency_key: { $gte: start, $lt: prefixUpperBound(start) } };
}

export function prefixRanges(prefixes) {
  const ranges = [...new Set((prefixes || []).map(text).filter(Boolean))].map(prefixRange);
  if (!ranges.length) return { _id: { $exists: false } };
  if (ranges.length === 1) return ranges[0];
  return { $or: ranges };
}

export function keyMatchesPrefixFilter(key, filter) {
  const value = text(key);
  if (!filter || typeof filter !== 'object') return false;
  if (filter.$or) return filter.$or.some((part) => keyMatchesPrefixFilter(value, part));
  const range = filter.idempotency_key;
  if (!range || range.$gte == null || range.$lt == null) return false;
  return value >= range.$gte && value < range.$lt;
}

export function campaignDeliveryKeyFilter(ids) {
  const prefixes = [];
  for (const id of ids || []) {
    const safe = text(id).replace(/[^a-z0-9_]/gi, '');
    if (!safe) continue;
    prefixes.push(`campaign:${safe}:`, `click-followup:${safe}:`);
  }
  return prefixRanges(prefixes);
}

export function lifecycleDeliveryKeyFilter(key) {
  const group = text(key);
  if (group === 'trial_sequence') return prefixRanges(['trial-pro-', 'trial-client-', 'trial-ended-', 'trial-ending-']);
  if (group === 'free_profile') return prefixRange('onboarding:');
  if (group === 'weekly_marketing') return prefixRange('weekly:');
  if (group === 'behavioral_automation') return prefixRanges(['behavior:', 'checkout-recovery:', 'inactive:', 'inactive-return:']);
  return { _id: { $exists: false } };
}

export function renewalDeliveryKeyFilter(stepKeys = []) {
  const keys = [...new Set((stepKeys || []).map(text).filter(Boolean))];
  if (!keys.length) return prefixRange('renewal:');
  return prefixRanges(keys.map((step) => `renewal:${step}:`));
}
