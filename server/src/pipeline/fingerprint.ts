/**
 * STAGE 1 - FINGERPRINTING
 * ============================================================================
 * Goal: two events that are the *same underlying problem* must hash to the same
 * fingerprint, even when their text differs cosmetically.
 *
 *   "Connection timeout to db-primary after 3000ms (attempt 47)"
 *   "Connection timeout to db-primary after 5000ms (attempt 12)"
 *        -> same fingerprint: the varying parts are just values
 *
 *   "Connection refused by db-primary"
 *        -> different fingerprint: different failure
 *
 * The algorithm is deliberately a single, explainable pass:
 *
 *   1. NORMALIZE the message into a *template* by replacing every value-like
 *      token with a placeholder. The ordering of the replacement rules matters
 *      and is documented inline - greedy rules (bare numbers) must run last,
 *      or they would shred the structured ones (IPs, UUIDs, timestamps).
 *   2. SIGN the stack trace, if present, using the top 5 frames with line
 *      numbers stripped. Line numbers churn between deploys; function+file
 *      identifies the code path.
 *   3. HASH  service + template + stackSignature.
 *
 * `instance` is DELIBERATELY EXCLUDED from the hash. That exclusion is the
 * entire point of the product: the same crash erupting across 40 pods must
 * fold into ONE incident, not 40. Instance is tracked separately on the
 * incident as `affectedInstances` so the blast radius is still visible.
 */

import { createHash } from 'node:crypto';

/** Number of stack frames that participate in the signature. */
const STACK_FRAME_DEPTH = 5;
/** Characters of the hex digest kept as the fingerprint (64 bits - plenty). */
const FINGERPRINT_LENGTH = 16;
/** Separator between hashed fields; never appears in real input. */
const FIELD_SEPARATOR = String.fromCharCode(0);

export interface FingerprintInput {
  service: string;
  message: string;
  stack?: string;
}

export interface FingerprintResult {
  /** Stable hash used as the incident key. */
  fingerprint: string;
  /** Human-readable normalized message - shown in the UI as the incident title. */
  template: string;
  /** `fn@file|fn@file|...` for the top frames, or '' when there is no stack. */
  stackSignature: string;
}

// ---------------------------------------------------------------------------
// Normalization rules
// ---------------------------------------------------------------------------

/**
 * Applied in order. Each rule turns a class of *values* into a placeholder.
 *
 * ORDER IS LOAD-BEARING. Read top to bottom as "most structured first":
 * a UUID contains digits and dashes, an ISO timestamp contains digits and
 * colons, an IP contains digits and dots. If the bare-number rule ran first it
 * would rewrite all three into meaningless `<NUM>.<NUM>.<NUM>` soup, and two
 * different IPs would still collide - but so would an IP and a version string.
 */
const NORMALIZERS: Array<{ name: string; pattern: RegExp; replacement: string }> = [
  // 1. Quoted string literals collapse wholesale. Their contents are almost
  //    always data (a key, a filename, a user id) rather than error structure.
  //    Runs FIRST so that a number inside a quoted string never leaks into a
  //    later rule and splits the template.
  { name: 'double-quoted', pattern: /"[^"]*"/g, replacement: '<STR>' },
  { name: 'single-quoted', pattern: /'[^']*'/g, replacement: '<STR>' },
  { name: 'backtick-quoted', pattern: /`[^`]*`/g, replacement: '<STR>' },

  // 2. ISO-8601 timestamps: 2026-08-19T22:56:04.812Z, with or without offset.
  {
    name: 'iso-timestamp',
    pattern: /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
    replacement: '<TS>',
  },
  // Bare dates and clock times that appear without the full ISO form.
  { name: 'date', pattern: /\b\d{4}-\d{2}-\d{2}\b/g, replacement: '<TS>' },
  { name: 'clock', pattern: /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, replacement: '<TS>' },

  // 3. UUIDs (canonical 8-4-4-4-12).
  {
    name: 'uuid',
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    replacement: '<UUID>',
  },

  // 4. IP addresses, with an optional :port glued on so we do not leave a
  //    dangling `<IP>:<NUM>` that varies per connection.
  {
    name: 'ipv4',
    pattern: /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g,
    replacement: '<IP>',
  },
  // Loose IPv6 / MAC-ish colon-hex runs.
  {
    name: 'ipv6',
    pattern: /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi,
    replacement: '<IP>',
  },

  // 5. Hex: explicit 0x pointers, then long bare hex runs (object addresses,
  //    request ids, short git shas). The {8,} floor stops ordinary short
  //    identifiers from being swallowed.
  { name: 'hex-prefixed', pattern: /\b0x[0-9a-f]+\b/gi, replacement: '<HEX>' },
  { name: 'hex-bare', pattern: /\b[0-9a-f]{8,}\b/gi, replacement: '<HEX>' },

  // 6. Ports still attached to a hostname: `db-primary:5432`.
  { name: 'port', pattern: /(?<=[a-z0-9\]])[:]\d{2,5}\b/gi, replacement: ':<PORT>' },

  // 7. Numbers with a unit - kept as `<NUM>ms` rather than plain `<NUM>` so the
  //    template still reads like the original message in the UI. "after 3000ms"
  //    and "after 5000ms" both become "after <NUM>ms".
  {
    name: 'number-with-unit',
    pattern: /\b\d+(?:\.\d+)?\s*(ms|s|m|h|d|ns|us|b|kb|mb|gb|tb|%)\b/gi,
    replacement: '<NUM>$1',
  },

  // 8. Everything numeric that is left. Greedy, so it runs LAST.
  //    Catches "(attempt 47)", "status 503", "1_000_000", "-12.5".
  { name: 'number', pattern: /-?\b\d[\d_]*(?:\.\d+)?\b/g, replacement: '<NUM>' },
];

/**
 * Turn a raw message into a stable template.
 * Exported so tests (and the UI) can show exactly what the grouping saw.
 */
export function normalizeMessage(message: string): string {
  let out = message;
  for (const rule of NORMALIZERS) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  // Collapse whitespace last: replacements can leave runs of spaces behind.
  return out.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Stack signatures
// ---------------------------------------------------------------------------

/**
 * Reduce a stack trace to `fn@file|fn@file|...` over the top N frames.
 *
 * Line and column numbers are dropped on purpose - they shift with every
 * unrelated edit to the file, which would fragment one recurring crash into a
 * new incident on every deploy. Function + file is the stable identity.
 *
 * Handles both V8 frame shapes:
 *     at handleRequest (/srv/app/routes/checkout.js:118:24)
 *     at /srv/app/routes/checkout.js:118:24
 */
export function stackSignature(stack: string | undefined): string {
  if (!stack) return '';

  const frames: string[] = [];
  for (const rawLine of stack.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue; // skip the "Error: msg" header

    const body = line.slice(3).trim();
    // Shape A: `fnName (location)` - pull the parenthesized location out.
    const parenthesized = body.match(/^(.*?)\s+\((.*)\)$/);
    const fn = parenthesized ? parenthesized[1]!.trim() : '<anon>';
    const location = parenthesized ? parenthesized[2]! : body;

    // Strip the trailing :line:col (or :line) and keep only the basename.
    const withoutPosition = location.replace(/:\d+(?::\d+)?$/, '');
    const file = withoutPosition.split(/[\\/]/).pop() || withoutPosition;

    frames.push(`${fn}@${file}`);
    if (frames.length === STACK_FRAME_DEPTH) break;
  }

  return frames.join('|');
}

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

export function fingerprintEvent(input: FingerprintInput): FingerprintResult {
  const template = normalizeMessage(input.message);
  const signature = stackSignature(input.stack);

  // NUL separators so service="a", template="b" can never hash the same as
  // service="ab", template="".
  const material = [input.service, template, signature].join(FIELD_SEPARATOR);
  const fingerprint = createHash('sha256')
    .update(material)
    .digest('hex')
    .slice(0, FINGERPRINT_LENGTH);

  return { fingerprint, template, stackSignature: signature };
}
