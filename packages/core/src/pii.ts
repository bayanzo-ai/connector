import type { FieldAccess, PiiLevel } from "@bayanzo/shared";

/**
 * Rule-based PII classification (MVP). Sensitive → deny by default, PII → mask by default.
 * Users can override access per field in the schema explorer.
 */

/** "customerEmail" / "customer_email" / "CustomerEMail" → ["customer", "email"] */
export function tokenize(segment: string): string[] {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

const SENSITIVE_TOKENS = new Set([
  "password", "passwd", "pwd", "secret", "token", "apikey", "cvv", "cvc", "ssn", "aadhaar", "aadhar",
  "otp", "hash", "salt", "pin", "privatekey", "iban", "passport",
]);
const SENSITIVE_PAIRS: [string, string][] = [
  ["api", "key"], ["private", "key"], ["card", "number"], ["card", "no"], ["credit", "card"],
  ["account", "number"], ["pan", "number"], ["bank", "account"], ["access", "key"], ["refresh", "token"],
];
const PII_TOKENS = new Set([
  "email", "mail", "phone", "mobile", "telephone", "tel", "whatsapp", "address", "street", "zip", "zipcode",
  "postal", "postcode", "pincode", "dob", "birthday", "birthdate", "ip", "firstname", "lastname", "fullname", "surname",
]);
const PII_PAIRS: [string, string][] = [
  ["first", "name"], ["last", "name"], ["full", "name"], ["middle", "name"], ["date", "birth"],
  ["birth", "date"], ["ip", "address"], ["address", "line"], ["contact", "number"],
];
/** A bare "name" is PII only on person-like collections/objects (not product.name). */
const PERSON_CONTEXT = /user|customer|member|employee|person|people|contact|patient|student|account|client|buyer|seller|owner|author|profile|staff|driver|lead/i;

const EMAIL_VALUE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_VALUE = /^\+?\d[\d\s\-().]{7,16}\d$/;
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function looksLikePhone(s: string): boolean {
  if (!PHONE_VALUE.test(s) || ISO_DATE_PREFIX.test(s)) return false;
  const digits = s.replace(/\D/g, "").length;
  return digits >= 10 && digits <= 15;
}

function hasPair(tokens: string[], [a, b]: [string, string]) {
  return tokens.includes(a) && tokens.includes(b);
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

export interface PiiClassification {
  pii: PiiLevel;
  access: FieldAccess;
}

export function classifyField(
  collection: string,
  path: string,
  stringSamples: string[],
): PiiClassification {
  const segments = path.split(".");
  const last = segments[segments.length - 1] ?? path;
  const tokens = tokenize(last);
  const joined = tokens.join("");

  if (tokens.some((t) => SENSITIVE_TOKENS.has(t)) || SENSITIVE_TOKENS.has(joined) || SENSITIVE_PAIRS.some((p) => hasPair(tokens, p))) {
    return { pii: "sensitive", access: "deny" };
  }

  // Value-based: card numbers anywhere are sensitive.
  const cardLike = stringSamples.filter((s) => {
    const digits = s.replace(/[\s-]/g, "");
    return /^\d{13,19}$/.test(digits) && luhnValid(digits);
  });
  if (stringSamples.length >= 5 && cardLike.length / stringSamples.length > 0.8) return { pii: "sensitive", access: "deny" };

  if (tokens.some((t) => PII_TOKENS.has(t)) || PII_TOKENS.has(joined) || PII_PAIRS.some((p) => hasPair(tokens, p))) {
    return { pii: "pii", access: "mask" };
  }

  if (tokens.length === 1 && tokens[0] === "name") {
    const parent = segments.length > 1 ? segments[segments.length - 2]! : collection;
    if (PERSON_CONTEXT.test(parent) || PERSON_CONTEXT.test(collection)) return { pii: "pii", access: "mask" };
  }

  if (stringSamples.length >= 5) {
    const share = (test: (s: string) => boolean) => stringSamples.filter(test).length / stringSamples.length;
    if (share((s) => EMAIL_VALUE.test(s)) > 0.8 || share(looksLikePhone) > 0.8) return { pii: "pii", access: "mask" };
  }

  return { pii: "none", access: "allow" };
}
