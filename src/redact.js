/** Keeps secrets and customer data out of stored results (SOC2: results are shared with the team). */

const SECRET_HEADERS = /^(authorization|cookie|set-cookie|x-api-key|x-auth-token|proxy-authorization)$/i;
const SECRET_KEYS = /(password|passwd|secret|token|apikey|api_key|authorization|cardnumber|cvv|cvc|ssn|accountnumber|routingnumber)/i;
const PII_KEYS = /^(email|emailid|emailaddress|phone|phonenumber|mobile|mobilenumber|contactnumber|firstname|lastname|fullname|customername|username|dob|dateofbirth|licenseplate|address1|addressline1)$/i;

export function redactHeaders(h = {}) {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET_HEADERS.test(k) ? '[redacted]' : v]));
}

export function redactBody(v) {
  if (Array.isArray(v)) return v.map(redactBody);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, val]) => {
      if (SECRET_KEYS.test(k) && val != null && typeof val !== 'object') return [k, '[redacted]'];
      if (PII_KEYS.test(k) && typeof val === 'string' && val && val !== '[masked]') return [k, '[masked]'];
      return [k, redactBody(val)];
    }));
  }
  return v;
}

/** Removes known token values from free text (logs of child scripts). */
export function scrubText(text, secrets = []) {
  let s = String(text ?? '');
  for (const sec of secrets) if (sec && sec.length >= 6) s = s.split(sec).join('[redacted]');
  return s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, '$1[redacted]');
}

/**
 * Value for a "fill"/"type" step: { secret: "SR_TEST_PASSWORD" } reads it from the server's environment (.env),
 * so it is never written in a case file, a step name or a result. Only SR_TEST_* names are allowed, so a case
 * cannot type other secrets (Basic auth, tokens) into a page.
 */
export function stepValue(s) {
  if (!s.secret) return String(s.value ?? '');
  if (!/^SR_TEST_[A-Z0-9_]+$/.test(s.secret)) throw new Error(`secret "${s.secret}" is not allowed: use an SR_TEST_* name`);
  const v = process.env[s.secret];
  if (!v) throw new Error(`${s.secret} is not set in the server's .env`);
  if (s.secret === 'SR_TEST_CARD_NUMBER' && !TEST_CARDS.has(v.replace(/\D/g, ''))) {
    throw new Error('SR_TEST_CARD_NUMBER is not a published sandbox test card: the hub only types test cards');
  }
  return v;
}

/** Published sandbox test card numbers (Stripe / Braintree docs). Any other number is refused, so a real card can't be used. */
const TEST_CARDS = new Set(['4242424242424242', '4111111111111111', '4005519200000004', '4012000033330026', '5555555555554444', '378282246310005', '6011111111111117']);

/** Steps that type a card or press Pay. They run only where the environment allows writes and isn't prod. */
export const usesTestCard = (tc) => (tc?.steps || []).some((s) => /^SR_TEST_CARD_/.test(s.secret || '') || s.pays === true);

/** Plain (non-secret) test data from .env for {{env.SR_TEST_*}} in steps: email, phone, name, address, state, plate. */
export function testVars(runTag = '') {
  const out = {};
  // SR_TEST_* and the non-secret TEST_* config (promos, billing address query, email pattern, area codes) are {{env.NAME}}.
  // "{run}" in a value becomes a tag unique to this case run, e.g. SR_TEST_EMAIL=sr-test-hub+{run}@example.com:
  // a fresh guest each run, so newdev never answers "you already have an active booking for this slot"
  for (const [k, v] of Object.entries(process.env)) if (/^SR_TEST_|^TEST_(PROMO|BILLING|EMAIL_PATTERN|PHONE_AREA)/.test(k) && !/PASSWORD|CARD|SECRET|TOKEN|OTP/.test(k)) out[`env.${k}`] = v.replaceAll('{run}', runTag);
  return out;
}

/**
 * A booking slot unlikely to clash with earlier test bookings of the same account (newdev refuses a second booking that
 * overlaps an active one): a random day 2+ days ahead, a random 2-hour window. Near the end of the month the day is in
 * the next month and {{nextMonth}} is "yes" (cases page the calendar forward with an "if" step).
 * {{inDay}} / {{outDay}} are calendar day numbers; {{startTime}} / {{endTime}} look like "10:00 AM".
 */
export function bookingSlot(now = new Date()) {
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const first = now.getDate() + 2;
  const nextMonth = first > last - 1;
  const lo = nextMonth ? 1 : first;
  const hi = nextMonth ? 27 : last - 1;
  const inDay = lo + Math.floor(Math.random() * (hi - lo + 1));
  const hour = 6 + Math.floor(Math.random() * 12); // 6 AM … 5 PM start
  const fmt = (h) => `${String(((h + 11) % 12) + 1).padStart(2, '0')}:00 ${h < 12 ? 'AM' : 'PM'}`;
  // {{inDay3}} → {{outDay3}}: a 3-day stay in the same month, for lots with a minimum stay (e.g. cruise ports).
  // In the last few days before the switch to next month it may still run past the month end.
  const inDay3 = Math.max(lo, Math.min(inDay, (nextMonth ? 28 : last) - 3));
  return { inDay: String(inDay), outDay: String(inDay + 1), inDay3: String(inDay3), outDay3: String(inDay3 + 3), startTime: fmt(hour), endTime: fmt(hour + 2), nextMonth: nextMonth ? 'yes' : '' };
}

/** A step with "if" runs only when it is non-empty after {{…}} is filled in (e.g. "if": "{{nextMonth}}"). */
export const stepSkipped = (s) => 'if' in s && ['', 'false', '0', 'no'].includes(String(s.if ?? '').trim().toLowerCase());

export const newRunTag = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

export function knownSecrets() {
  return Object.entries(process.env)
    .filter(([k]) => /^SR_TOKEN_|PASSWORD|SECRET|API_KEY|^SR_TEST_CARD_NUMBER$|^TEST_CARD_(VISA|MC|AMEX|DECLINE)$|^TEST_STATIC_OTP$/i.test(k))
    .map(([, v]) => v)
    .filter(Boolean);
}
