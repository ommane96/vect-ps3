import { describe, expect, it } from 'vitest';
import {
  fingerprintEvent,
  normalizeMessage,
  stackSignature,
} from '../src/pipeline/fingerprint.js';

const fp = (message: string, service = 'checkout-api', stack?: string) =>
  fingerprintEvent({ service, message, stack }).fingerprint;

describe('the headline guarantee: cosmetic differences collapse', () => {
  it('folds the spec example - differing timeout and attempt number', () => {
    const a = 'Connection timeout to db-primary after 3000ms (attempt 47)';
    const b = 'Connection timeout to db-primary after 5000ms (attempt 12)';
    expect(fp(a)).toBe(fp(b));
  });

  it('does NOT fold a genuinely different error', () => {
    const timeout = 'Connection timeout to db-primary after 3000ms (attempt 47)';
    const refused = 'Connection refused by db-primary';
    expect(fp(timeout)).not.toBe(fp(refused));
  });

  it('does not fold when a different host is named', () => {
    expect(fp('Connection timeout to db-primary after 3000ms')).not.toBe(
      fp('Connection timeout to db-replica after 3000ms'),
    );
  });
});

describe('instance is excluded from the fingerprint', () => {
  it('gives 40 pods emitting the identical error exactly one fingerprint', () => {
    // The fingerprinter never receives `instance` - that is the exclusion, made
    // structural rather than accidental. This asserts the effect end to end.
    const fingerprints = new Set(
      Array.from({ length: 40 }, (_, i) =>
        fingerprintEvent({
          service: 'checkout-api',
          message: `Connection timeout to db-primary after ${3000 + i}ms (attempt ${i})`,
        }).fingerprint,
      ),
    );
    expect(fingerprints.size).toBe(1);
  });
});

describe('service scoping', () => {
  it('separates the same message coming from different services', () => {
    const message = 'Connection timeout to db-primary after 3000ms';
    expect(fp(message, 'checkout-api')).not.toBe(fp(message, 'search-api'));
  });
});

describe('normalizeMessage placeholders', () => {
  it('replaces UUIDs', () => {
    expect(normalizeMessage('order 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed')).toBe(
      'order <UUID> failed',
    );
  });

  it('replaces IPv4 addresses, with or without a port', () => {
    expect(normalizeMessage('no route to 10.0.14.221')).toBe('no route to <IP>');
    expect(normalizeMessage('no route to 10.0.14.221:5432')).toBe('no route to <IP>');
  });

  it('replaces hex addresses', () => {
    expect(normalizeMessage('segfault at 0x7ffee3b0')).toBe('segfault at <HEX>');
  });

  it('replaces ISO timestamps', () => {
    expect(normalizeMessage('lease expired at 2026-08-19T22:56:04.812Z')).toBe(
      'lease expired at <TS>',
    );
  });

  it('strips quoted string literals', () => {
    expect(normalizeMessage('missing key "user_5521" in cache')).toBe('missing key <STR> in cache');
    expect(normalizeMessage("missing key 'user_5521' in cache")).toBe('missing key <STR> in cache');
  });

  it('replaces bare numbers but keeps units readable', () => {
    expect(normalizeMessage('retry 12 of 20 after 250ms')).toBe('retry <NUM> of <NUM> after <NUM>ms');
  });

  it('replaces a port attached to a hostname', () => {
    expect(normalizeMessage('dial tcp db-primary:5432 failed')).toBe(
      'dial tcp db-primary:<PORT> failed',
    );
  });

  it('collapses whitespace introduced by replacements', () => {
    expect(normalizeMessage('  status   503   from   upstream  ')).toBe('status <NUM> from upstream');
  });

  it('is idempotent - normalizing a template leaves it unchanged', () => {
    const once = normalizeMessage('timeout after 3000ms (attempt 47) from 10.0.0.1');
    expect(normalizeMessage(once)).toBe(once);
  });
});

describe('rule ordering', () => {
  it('does not let the bare-number rule shred an IP address', () => {
    expect(normalizeMessage('peer 192.168.1.10 unreachable')).toBe('peer <IP> unreachable');
  });

  it('does not let the bare-number rule shred a UUID', () => {
    const out = normalizeMessage('trace 3f2504e0-4f89-11d3-9a0c-0305e82c3301');
    expect(out).toBe('trace <UUID>');
  });

  it('does not let a number inside a quoted literal split the template', () => {
    expect(normalizeMessage('key "shard-9" missing')).toBe(
      normalizeMessage('key "shard-14" missing'),
    );
  });
});

describe('stack signatures', () => {
  const stackAt118 = [
    'Error: connect ETIMEDOUT',
    '    at handleRequest (/srv/app/routes/checkout.js:118:24)',
    '    at Pool.query (/srv/app/db/pool.js:42:9)',
    '    at async run (/srv/app/worker.js:7:3)',
  ].join('\n');

  const stackAt204 = [
    'Error: connect ETIMEDOUT',
    '    at handleRequest (/srv/app/routes/checkout.js:204:11)',
    '    at Pool.query (/srv/app/db/pool.js:88:2)',
    '    at async run (/srv/app/worker.js:91:6)',
  ].join('\n');

  it('drops line numbers and keeps function + file basename', () => {
    expect(stackSignature(stackAt118)).toBe(
      'handleRequest@checkout.js|Pool.query@pool.js|async run@worker.js',
    );
  });

  it('is stable when only line numbers move (i.e. across deploys)', () => {
    expect(stackSignature(stackAt118)).toBe(stackSignature(stackAt204));
    expect(fp('connect ETIMEDOUT', 'checkout-api', stackAt118)).toBe(
      fp('connect ETIMEDOUT', 'checkout-api', stackAt204),
    );
  });

  it('keeps only the top 5 frames', () => {
    const deep = ['Error: x']
      .concat(Array.from({ length: 12 }, (_, i) => `    at fn${i} (/srv/f${i}.js:1:1)`))
      .join('\n');
    expect(stackSignature(deep).split('|')).toHaveLength(5);
  });

  it('ignores divergence below the top 5 frames', () => {
    const top = Array.from({ length: 5 }, (_, i) => `    at fn${i} (/srv/f${i}.js:1:1)`);
    const a = ['Error: x', ...top, '    at deepA (/srv/a.js:1:1)'].join('\n');
    const b = ['Error: x', ...top, '    at deepB (/srv/b.js:1:1)'].join('\n');
    expect(stackSignature(a)).toBe(stackSignature(b));
  });

  it('handles anonymous frames with no function name', () => {
    const anon = ['Error: x', '    at /srv/app/index.js:12:3'].join('\n');
    expect(stackSignature(anon)).toBe('<anon>@index.js');
  });

  it('separates two different code paths with the same message', () => {
    const other = ['Error: connect ETIMEDOUT', '    at cronTick (/srv/app/cron.js:9:1)'].join('\n');
    expect(fp('connect ETIMEDOUT', 'checkout-api', stackAt118)).not.toBe(
      fp('connect ETIMEDOUT', 'checkout-api', other),
    );
  });

  it('treats a message with a stack differently from the same message without one', () => {
    expect(fp('connect ETIMEDOUT', 'checkout-api', stackAt118)).not.toBe(
      fp('connect ETIMEDOUT', 'checkout-api'),
    );
  });
});

describe('fingerprint shape', () => {
  it('is a stable 16-char hex string', () => {
    const first = fingerprintEvent({ service: 's', message: 'boom' });
    const second = fingerprintEvent({ service: 's', message: 'boom' });
    expect(first.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(first.fingerprint).toBe(second.fingerprint);
  });

  it('cannot be confused by field-boundary shifting', () => {
    // service+template concatenation must not let "ab" + "" collide with "a" + "b".
    expect(fp('b', 'a')).not.toBe(fp('', 'ab'));
  });

  it('returns the template alongside the hash for display', () => {
    const result = fingerprintEvent({
      service: 'checkout-api',
      message: 'Connection timeout to db-primary after 3000ms (attempt 47)',
    });
    expect(result.template).toBe('Connection timeout to db-primary after <NUM>ms (attempt <NUM>)');
  });
});
