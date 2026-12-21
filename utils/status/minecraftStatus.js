const { fetch } = require('undici');
const dns = require('dns').promises;

const MINECRAFT_STATUS_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.MINECRAFT_STATUS_TIMEOUT_MS) || 8000
);
const MINECRAFT_STATUS_ATTEMPTS = Math.max(
  1,
  Math.min(4, Number(process.env.MINECRAFT_STATUS_ATTEMPTS) || 2)
);
const MINECRAFT_STATUS_CACHE_TTL_MS = Math.max(
  0,
  Number(process.env.MINECRAFT_STATUS_CACHE_TTL_MS) || 15000
);
const MCSTATUS_API_BASE = 'https://api.mcstatus.io/v2/status';

// Short-lived cache: the dashboard, the monitor tick and manual refreshes all ask
// for the same server within seconds of each other.
const statusCache = new Map();

const clearMinecraftStatusCache = () => statusCache.clear();

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isTimeoutError = (error) =>
  error?.name === 'AbortError' ||
  error?.name === 'TimeoutError' ||
  error?.code === 'ABORT_ERR' ||
  /timed out/i.test(String(error?.message || ''));

// Network-level failures worth another attempt: DNS blips (EAI_AGAIN is literally
// "temporary failure in name resolution"), dropped sockets and refused connects.
const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN',
  'EAI_FAIL',
  'ENOTFOUND',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

/**
 * undici hides the real failure: `fetch()` rejects with a bare
 * `TypeError: fetch failed` and puts the socket/DNS error on `.cause`
 * (sometimes nested one level deeper). Walk the chain so logs say
 * `getaddrinfo EAI_AGAIN api.mcsrvstat.us` instead of `fetch failed`.
 */
const describeNetworkError = (error) => {
  let current = error;

  for (let depth = 0; current && depth < 5; depth += 1) {
    const code = typeof current.code === 'string' ? current.code.toUpperCase() : '';
    if (code) {
      const message = String(current.message || '').trim();
      return { code, message: message || code };
    }

    current = current.cause;
  }

  return { code: '', message: String(error?.message || 'Minecraft status lookup failed.') };
};

const isTransientNetworkError = (error) => {
  if (isTimeoutError(error)) return true;
  return TRANSIENT_NETWORK_CODES.has(describeNetworkError(error).code);
};

const normalizeMinecraftStatusInput = (hostInput, portInput) => {
  const rawHost = String(hostInput || '').trim();
  if (!rawHost) {
    return { error: 'Minecraft server address is required.' };
  }

  let normalizedHost = rawHost
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim();

  // Accept pasted vanity hosts that include accidental repeated dots.
  normalizedHost = normalizedHost.replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, '');

  let normalizedPort = portInput;
  const pastedAddressMatch = normalizedHost.match(/^([^\s:]+):(\d{1,5})$/);
  if (
    pastedAddressMatch &&
    (normalizedPort === undefined || normalizedPort === null || normalizedPort === '')
  ) {
    normalizedHost = pastedAddressMatch[1];
    normalizedPort = pastedAddressMatch[2];
  }

  normalizedHost = normalizedHost.toLowerCase();

  if (!normalizedHost || normalizedHost.length > 253 || !/^[a-z0-9.-]+$/i.test(normalizedHost)) {
    return { error: 'Use a valid Minecraft host name or IPv4 address.' };
  }

  let port = null;
  if (normalizedPort !== undefined && normalizedPort !== null && normalizedPort !== '') {
    const parsedPort = Number(normalizedPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return { error: 'Port must be a whole number between 1 and 65535.' };
    }

    port = parsedPort;
  }

  return { host: normalizedHost, port };
};

const lookupMinecraftServerStatus = async (host, port) => {
  const normalizedInput = normalizeMinecraftStatusInput(host, port);
  if (normalizedInput.error) {
    throw new Error(normalizedInput.error);
  }

  const normalizedHost = normalizedInput.host;
  const normalizedPort = normalizedInput.port;

  const fetchJsonWithTimeout = async (
    url,
    { timeoutMs = MINECRAFT_STATUS_TIMEOUT_MS, attempts = MINECRAFT_STATUS_ATTEMPTS } = {}
  ) => {
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(url, {
          headers: {
            accept: 'application/json',
            'user-agent': 'discordbot-dashboard/1.6.1',
          },
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Status lookup failed with HTTP ${response.status}.`);
        }

        return await response.json();
      } catch (error) {
        lastError = error;
        // Retry timeouts and network blips (DNS, dropped sockets). An HTTP
        // 4xx/5xx will not get better instantly, so don't waste the budget.
        if (!isTransientNetworkError(error) || attempt >= attempts) break;

        await delay(400 * attempt);
      } finally {
        clearTimeout(timeout);
      }
    }

    if (isTimeoutError(lastError)) {
      throw new Error('Minecraft status lookup timed out.', { cause: lastError });
    }

    if (!lastError) {
      throw new Error('Minecraft status lookup failed.');
    }

    // Re-throw with the underlying cause visible and its code attached, so the
    // manager can classify a DNS/socket blip as transient instead of logging a
    // bare `TypeError: fetch failed` stack trace.
    const { code, message } = describeNetworkError(lastError);
    const lookupError = new Error(code ? `Minecraft status lookup failed: ${message}` : message, {
      cause: lastError,
    });
    if (code) lookupError.code = code;
    throw lookupError;
  };

  const toMotdText = (motdValue) => {
    if (Array.isArray(motdValue)) {
      return motdValue.filter(Boolean).join(' ').trim() || null;
    }

    if (typeof motdValue === 'string' && motdValue.trim()) {
      return motdValue.trim();
    }

    return null;
  };

  const toPlayerNameList = (...sources) => {
    const names = [];

    for (const source of sources) {
      if (!Array.isArray(source)) continue;

      for (const entry of source) {
        if (typeof entry === 'string') {
          const cleaned = entry.trim();
          if (cleaned) {
            names.push(cleaned);
          }
          continue;
        }

        if (!entry || typeof entry !== 'object') {
          continue;
        }

        const rawName = entry.name_clean || entry.name_raw || entry.name || entry.username || '';
        const cleaned = String(rawName).trim();
        if (cleaned) {
          names.push(cleaned);
        }
      }
    }

    const unique = [];
    const seen = new Set();
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(name);
    }

    return unique;
  };

  const fromMcsrvStatus = (payload) => ({
    requestedHost: normalizedHost,
    requestedPort: normalizedPort,
    hostname: payload?.hostname || normalizedHost,
    port: Number.isInteger(payload?.port) ? payload.port : normalizedPort || null,
    ip: payload?.ip || null,
    online: payload?.online === true,
    version: payload?.version || null,
    software: payload?.software || null,
    motd: toMotdText(payload?.motd?.clean),
    playersOnline: Number.isFinite(payload?.players?.online) ? payload.players.online : 0,
    playersMax: Number.isFinite(payload?.players?.max) ? payload.players.max : 0,
    playerNames: toPlayerNameList(payload?.players?.list, payload?.players?.sample),
  });

  const fromMcstatus = (payload, edition, requestedAddress) => ({
    requestedHost: normalizedHost,
    requestedPort: normalizedPort,
    hostname: payload?.host || normalizedHost,
    port: Number.isInteger(payload?.port) ? payload.port : normalizedPort || null,
    ip: payload?.ip_address || payload?.srv_record?.target || null,
    online: payload?.online === true,
    version: payload?.version?.name_clean || payload?.version?.name_raw || null,
    software: payload?.software || edition,
    motd: toMotdText(payload?.motd?.clean),
    playersOnline: Number.isFinite(payload?.players?.online) ? payload.players.online : 0,
    playersMax: Number.isFinite(payload?.players?.max) ? payload.players.max : 0,
    playerNames: toPlayerNameList(payload?.players?.list, payload?.players?.sample),
    resolvedAddress: requestedAddress,
  });

  const cleanSrvTarget = (value) =>
    String(value || '')
      .trim()
      .replace(/\.+$/, '');

  // playit.gg-style SRV records often point at a bare IPv6 literal. The status
  // APIs need it bracketed (`[2602:fbaf:800::10]:5861`) — unbracketed they
  // answer `Invalid address value` and the fallback dies silently.
  const isIpv6Literal = (value) =>
    String(value || '').includes(':') && /^[0-9a-f:.]+$/i.test(value);

  const formatAddressForApi = (targetHost, targetPort) =>
    `${isIpv6Literal(targetHost) ? `[${targetHost}]` : targetHost}:${targetPort}`;

  const isLoopbackIp = (value) => {
    const ip = String(value || '')
      .trim()
      .toLowerCase();
    return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
  };

  const requestAddress = normalizedPort ? `${normalizedHost}:${normalizedPort}` : normalizedHost;
  let fallbackError = null;
  let primaryOfflineStatus = null;
  let lastStatus = null;

  // Run the two primary API lookups in parallel. As soon as one confirms the
  // server is online we return it — no waiting for the other API to time out.
  const primaryLookups = [
    {
      label: 'mcsrvstat',
      run: async () => {
        const payload = await fetchJsonWithTimeout(
          `https://api.mcsrvstat.us/3/${encodeURIComponent(requestAddress)}`
        );
        return fromMcsrvStatus(payload);
      },
    },
    {
      label: 'mcstatus-java',
      run: async () => {
        const payload = await fetchJsonWithTimeout(
          `${MCSTATUS_API_BASE}/java/${encodeURIComponent(requestAddress)}`
        );
        return fromMcstatus(payload, 'java', requestAddress);
      },
    },
  ];

  const settledLookups = primaryLookups.map((lookup, index) =>
    lookup.run().then(
      (status) => ({ index, status }),
      (error) => ({ index, error })
    )
  );

  const firstOnline = await Promise.race([
    ...settledLookups.map((promise) =>
      promise.then((entry) => (entry.status?.online ? entry : new Promise(() => {})))
    ),
    // Nothing came back online — resolve with null once every lookup settled.
    Promise.all(settledLookups).then(() => null),
  ]);

  if (firstOnline) {
    return firstOnline.status;
  }

  const primaryResults = await Promise.all(settledLookups);

  for (const result of primaryResults) {
    if (result.status) {
      const status = result.status;

      if (result.index === 0) {
        // mcsrvstat: loopback IPs are inconclusive, skip storing as primary offline.
        if (!isLoopbackIp(status.ip)) {
          primaryOfflineStatus = status;
        }
      } else if (!lastStatus) {
        lastStatus = status;
      }
    } else if (!fallbackError) {
      fallbackError = result.error;
    }
  }

  // Bedrock fallback (sequential, secondary).
  try {
    const bedrockAddress = port ? requestAddress : `${host}:19132`;
    const payload = await fetchJsonWithTimeout(
      `${MCSTATUS_API_BASE}/bedrock/${encodeURIComponent(bedrockAddress)}`,
      // Secondary source: don't spend the full retry budget on it.
      { timeoutMs: Math.min(MINECRAFT_STATUS_TIMEOUT_MS, 5000), attempts: 1 }
    );
    const status = fromMcstatus(payload, 'bedrock', bedrockAddress);
    if (status.online) {
      return status;
    }

    if (!lastStatus) {
      lastStatus = status;
    }
  } catch {
    // Keep trying other fallbacks.
  }

  // SRV fallback for java hosts behind vanity domains.
  if (!normalizedPort) {
    try {
      const srvRecords = await dns.resolveSrv(`_minecraft._tcp.${normalizedHost}`);
      for (const record of srvRecords || []) {
        const targetHost = cleanSrvTarget(record?.name);
        const targetPort = Number(record?.port);
        if (!targetHost || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
          continue;
        }

        const payload = await fetchJsonWithTimeout(
          `${MCSTATUS_API_BASE}/java/${encodeURIComponent(formatAddressForApi(targetHost, targetPort))}`,
          { timeoutMs: Math.min(MINECRAFT_STATUS_TIMEOUT_MS, 5000), attempts: 1 }
        );
        const status = fromMcstatus(payload, 'java', `${targetHost}:${targetPort}`);
        if (status.online) {
          return status;
        }

        if (!lastStatus) {
          lastStatus = status;
        }
      }
    } catch {
      // No SRV record or lookup failure; continue with collected fallbacks.
    }
  }

  if (lastStatus) {
    return lastStatus;
  }

  if (primaryOfflineStatus) {
    return primaryOfflineStatus;
  }

  if (fallbackError) {
    throw fallbackError;
  }

  throw new Error('Minecraft status lookup failed.');
};

/**
 * Cached lookup. Successful *and* offline results are cached for a few seconds so
 * the dashboard, the monitor and manual refreshes don't hammer the status APIs.
 * Errors are never cached.
 */
const fetchMinecraftServerStatus = async (host, port) => {
  const cacheKey = `${String(host || '')
    .trim()
    .toLowerCase()}|${port ?? ''}`;
  const cached = statusCache.get(cacheKey);

  if (
    cached &&
    MINECRAFT_STATUS_CACHE_TTL_MS > 0 &&
    Date.now() - cached.at < MINECRAFT_STATUS_CACHE_TTL_MS
  ) {
    return cached.status;
  }

  const status = await lookupMinecraftServerStatus(host, port);

  statusCache.set(cacheKey, { at: Date.now(), status });
  if (statusCache.size > 500) {
    // Drop the oldest entry; the map is tiny and only holds live servers.
    const oldestKey = statusCache.keys().next().value;
    if (oldestKey !== undefined) statusCache.delete(oldestKey);
  }

  return status;
};

module.exports = {
  MINECRAFT_STATUS_ATTEMPTS,
  MINECRAFT_STATUS_CACHE_TTL_MS,
  MINECRAFT_STATUS_TIMEOUT_MS,
  clearMinecraftStatusCache,
  fetchMinecraftServerStatus,
  normalizeMinecraftStatusInput,
};
