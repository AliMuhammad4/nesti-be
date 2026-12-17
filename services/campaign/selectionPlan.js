export const SELECTION_LIMIT = 1000;

export function selectionEmails(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((email) => String(email || '').trim().toLowerCase()).filter((email) => email.includes('@')))];
}

export function selectionLimitMessage(emails) {
  if (!emails.length) return 'Choose at least one contact.';
  if (emails.length > SELECTION_LIMIT) return `Choose ${SELECTION_LIMIT.toLocaleString('en-US')} contacts or fewer. Split a larger selection.`;
  return '';
}

export function classifySelection(emails, prospects, busyEmails, allowedRoles, consentIsCurrent, now = Date.now()) {
  const byEmail = new Map((prospects || []).map((row) => [String(row.email || '').trim().toLowerCase(), row]));
  const groups = new Map();
  const skipped = { in_campaign: 0, not_found: 0, ineligible: 0 };
  for (const email of emails) {
    const row = byEmail.get(email);
    if (!row || !allowedRoles.has(row.role)) {
      skipped.not_found += 1;
      continue;
    }
    if (busyEmails.has(email)) {
      skipped.in_campaign += 1;
      continue;
    }
    if (!consentIsCurrent(row, now)) {
      skipped.ineligible += 1;
      continue;
    }
    if (!groups.has(row.role)) groups.set(row.role, []);
    groups.get(row.role).push(email);
  }
  return { groups, skipped };
}
