/**
 * Minecraft status lookups: fail fast, race the APIs, cache results.
 * Uses a stubbed `undici` module so no network is required.
 */
'use strict';

const assert = require('assert');
const path = require('path');

process.env.MINECRAFT_STATUS_TIMEOUT_MS = '300';
process.env.MINECRAFT_STATUS_ATTEMPTS = '1';
process.env.MINECRAFT_STATUS_CACHE_TTL_MS = '15000';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${err.message}`);
    failed++;
  }
}

function abortableDelay(ms, signal) {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('This operation was aborted');
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      reject(error);
    }, ms);

    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      const error = new Error('This operation was aborted');
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      reject(error);
    });
  });
}

function onlinePayload(url) {
  if (url.includes('mcsrvstat.us')) {
    return {
      online: true,
      hostname: 'example.com',
      port: 25565,
      ip: '203.0.113.10',
      version: '1.21.4',
      players: { online: 5, max: 20, list: [{ name_clean: 'Steve' }] },
      motd: { clean: 'A test server' },
    };
  }

  return {
    online: true,
    host: 'example.com',
    port: 25565,
    ip_address: '203.0.113.10',
    version: { name_clean: '1.21.4' },
    players: { online: 5, max: 20, list: [{ name_clean: 'Steve' }] },
    motd: { clean: 'A test server' },
  };
}

function installFakeUndici(handler) {
  const undiciPath = require.resolve('undici');
  const calls = [];

  const fakeFetch = async (url, options = {}) => {
    calls.push(String(url));
    return handler(String(url), options, calls.length);
  };

  require.cache[undiciPath] = {
    id: undiciPath,
    filename: undiciPath,
    loaded: true,
    exports: { fetch: fakeFetch },
  };

  const modulePath = path.join(__dirname, '..', 'utils', 'status', 'minecraftStatus.js');
  delete require.cache[require.resolve(modulePath)];

  return { calls, module: require(modulePath) };
}

// What undici actually rejects with on a resolver blip: a bare TypeError whose
// real cause (and code) sits on `.cause`.
function dnsError(hostname) {
  const cause = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
  cause.code = 'EAI_AGAIN';
  cause.errno = -3001;
  cause.syscall = 'getaddrinfo';
  cause.hostname = hostname;

  const error = new TypeError('fetch failed');
  error.cause = cause;
  return error;
}

(async () => {
  console.log('\nreturns as soon as one API is online');

  await test('does not wait for the slow API to time out', async () => {
    const { module, calls } = installFakeUndici(async (url, options) => {
      if (url.includes('mcsrvstat.us')) {
        return abortableDelay(5000, options.signal); // hangs until aborted
      }

      return { ok: true, status: 200, json: async () => onlinePayload(url) };
    });

    const startedAt = Date.now();
    const status = await module.fetchMinecraftServerStatus('example.com', 25565);
    const elapsed = Date.now() - startedAt;

    assert.strictEqual(status.online, true);
    assert.strictEqual(status.version, '1.21.4');
    assert.ok(elapsed < 400, `expected a fast return, took ${elapsed}ms`);
    assert.strictEqual(calls.length, 2, 'both APIs were queried in parallel');
  });

  console.log('\ntimeout handling');

  await test('throws a concise timeout error when every source times out', async () => {
    const { module } = installFakeUndici(async (url, options) =>
      abortableDelay(5000, options.signal)
    );

    await assert.rejects(
      () => module.fetchMinecraftServerStatus('example.com', 25565),
      (error) => {
        assert.match(error.message, /timed out/i);
        assert.ok(error.message.length < 120, 'no giant error payload');
        return true;
      }
    );
  });

  console.log('\ntransient network failures');

  await test('retries a DNS blip instead of failing the lookup', async () => {
    // Wide timeout so the slow second source cannot win the race by aborting.
    process.env.MINECRAFT_STATUS_TIMEOUT_MS = '5000';
    process.env.MINECRAFT_STATUS_ATTEMPTS = '2';

    let mcsrvAttempts = 0;
    const { module } = installFakeUndici(async (url) => {
      if (url.includes('mcsrvstat.us')) {
        mcsrvAttempts += 1;
        if (mcsrvAttempts === 1) throw dnsError('api.mcsrvstat.us');
        return { ok: true, status: 200, json: async () => onlinePayload(url) };
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
      return { ok: true, status: 200, json: async () => ({ online: false }) };
    });

    module.clearMinecraftStatusCache();
    const status = await module.fetchMinecraftServerStatus('example.com', 25565);

    assert.strictEqual(mcsrvAttempts, 2, 'the DNS failure was retried');
    assert.strictEqual(status.online, true);

    process.env.MINECRAFT_STATUS_TIMEOUT_MS = '300';
    process.env.MINECRAFT_STATUS_ATTEMPTS = '1';
  });

  await test('surfaces the DNS cause instead of a bare "fetch failed"', async () => {
    process.env.MINECRAFT_STATUS_ATTEMPTS = '1';

    const { module } = installFakeUndici(async (url) => {
      throw dnsError(url.includes('mcsrvstat.us') ? 'api.mcsrvstat.us' : 'api.mcstatus.io');
    });

    module.clearMinecraftStatusCache();

    await assert.rejects(
      () => module.fetchMinecraftServerStatus('example.com', 25565),
      (error) => {
        assert.match(error.message, /EAI_AGAIN/);
        assert.match(error.message, /api\.mcsrvstat\.us/);
        assert.strictEqual(error.code, 'EAI_AGAIN', 'code is attached for the manager');
        assert.ok(error.message.length < 120, 'no giant error payload');
        return true;
      }
    );
  });

  await test('does not retry a hard HTTP error', async () => {
    process.env.MINECRAFT_STATUS_ATTEMPTS = '3';

    let mcsrvHits = 0;
    const { module } = installFakeUndici(async (url) => {
      if (url.includes('mcsrvstat.us')) {
        mcsrvHits += 1;
        return { ok: false, status: 500, json: async () => ({}) };
      }

      return { ok: true, status: 200, json: async () => ({ online: false }) };
    });

    module.clearMinecraftStatusCache();
    const status = await module.fetchMinecraftServerStatus('example.com', 25565);

    assert.strictEqual(mcsrvHits, 1, 'an HTTP 500 is not retried');
    assert.strictEqual(status.online, false, 'the healthy source still answers');

    process.env.MINECRAFT_STATUS_ATTEMPTS = '1';
  });

  console.log('\nSRV fallback');

  await test('brackets an IPv6 SRV target so the API accepts it', async () => {
    const dns = require('dns');
    const originalResolveSrv = dns.promises.resolveSrv;
    dns.promises.resolveSrv = async () => [
      { name: '2602:fbaf:800::10.', port: 5861, priority: 1, weight: 1 },
    ];

    const urls = [];
    const { module } = installFakeUndici(async (url) => {
      urls.push(url);
      if (url.includes('%5B2602')) {
        return { ok: true, status: 200, json: async () => onlinePayload(url) };
      }

      return { ok: true, status: 200, json: async () => ({ online: false }) };
    });

    module.clearMinecraftStatusCache();

    try {
      const status = await module.fetchMinecraftServerStatus('example.com');
      assert.strictEqual(status.online, true, 'the SRV target answered online');
      assert.ok(
        urls.some((url) => url.includes('%5B2602%3Afbaf%3A800%3A%3A10%5D%3A5861')),
        `expected a bracketed IPv6 address, got: ${urls.join(', ')}`
      );
    } finally {
      dns.promises.resolveSrv = originalResolveSrv;
    }
  });

  console.log('\ncache');

  await test('serves repeat lookups from cache', async () => {
    const { module, calls } = installFakeUndici(async (url) => ({
      ok: true,
      status: 200,
      json: async () => onlinePayload(url),
    }));

    module.clearMinecraftStatusCache();

    await module.fetchMinecraftServerStatus('example.com', 25565);
    const afterFirst = calls.length;
    assert.ok(afterFirst >= 1);

    await module.fetchMinecraftServerStatus('example.com', 25565);
    assert.strictEqual(calls.length, afterFirst, 'second lookup must come from cache');
  });

  console.log('\ninput validation');

  await test('normalizes hosts, ports and pasted addresses', async () => {
    const { module } = installFakeUndici(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }));

    assert.deepStrictEqual(module.normalizeMinecraftStatusInput('Example.COM:25565'), {
      host: 'example.com',
      port: 25565,
    });

    assert.strictEqual(
      module.normalizeMinecraftStatusInput('').error,
      'Minecraft server address is required.'
    );
    assert.ok(module.normalizeMinecraftStatusInput('bad host!').error);
    assert.ok(module.normalizeMinecraftStatusInput('example.com', 70000).error);
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
