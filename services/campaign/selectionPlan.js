import { canonicalCampaignRole } from './prospectImport.js';

export const SELECTION_LIMIT = 1000;

export function selectionEmails(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((email) => String(email || '').trim().toLowerCase()).filter((email) => email.includes('@')))];
}

export function selectionLimitMessage(emails) {
  if (!emails.length) return 'Choose at least one contact.';
  if (emails.length > SELECTION_LIMIT) return `Choose ${SELECTION_LIMIT.toLocaleString('en-US')} contacts or fewer. Split a larger selection.`;
  return '';
}

export function prospectsForSelection(prospects, enrollments) {
  const byEmail = new Map();
  for (const row of prospects || []) {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email) continue;
    byEmail.set(email, { ...row, email, role: canonicalCampaignRole(row.role) || row.role });
  }
  for (const row of enrollments || []) {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email || byEmail.has(email)) continue;
    byEmail.set(email, {
      email,
      role: canonicalCampaignRole(row.role) || row.role || '',
      consent_basis: 'account',
      consent_at: row.createdAt || new Date(),
      first_name: row.first_name || '',
      from_enrollment: true,
    });
  }
  return [...byEmail.values()];
}

export function classifySelection(emails, prospects, busyEmails, allowedRoles, consentIsCurrent, now = Date.now(), suppressedEmails = new Set()) {
  const byEmail = new Map((prospects || []).map((row) => [String(row.email || '').trim().toLowerCase(), row]));
  const groups = new Map();
  const skipped = { in_campaign: 0, not_found: 0, ineligible: 0, suppressed: 0 };
  for (const email of emails) {
    const row = byEmail.get(email);
    const role = canonicalCampaignRole(row?.role);
    if (!row || !allowedRoles.has(role)) {
      skipped.not_found += 1;
      continue;
    }
    if (suppressedEmails.has(email)) {
      skipped.suppressed += 1;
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
    if (!groups.has(role)) groups.set(role, []);
    groups.get(role).push(email);
  }
  return { groups, skipped };
}
