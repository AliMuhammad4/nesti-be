const TITLES = /^(mr|mrs|ms|miss|dr|prof)\.?\s+/i;
const PLACEHOLDERS = new Set(['there', 'hello', 'hi', 'friend', 'name', 'test', 'user', 'na', 'n/a', 'none', 'null', 'undefined']);

export function cleanGreetingName(value) {
  let raw = String(value || '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.includes('@') || raw.includes('http') || /[0-9]/.test(raw)) return '';
  raw = raw.replace(TITLES, '').trim();
  const first = raw.split(' ')[0] || '';
  const key = first.toLowerCase();
  if (first.length < 2 || PLACEHOLDERS.has(key) || !/^[a-zA-Z][a-zA-Z'-]+$/.test(first)) return '';
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

export function greetingName(value) {
  return cleanGreetingName(value) || 'there';
}
