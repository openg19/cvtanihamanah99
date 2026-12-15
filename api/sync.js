let tcpClientPromise = null;

function findRestCredentials() {
  const directPairs = [
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['REDIS_REST_API_URL', 'REDIS_REST_API_TOKEN']
  ];
  for (const [uKey, tKey] of directPairs) {
    if (process.env[uKey] && process.env[tKey]) {
      return { url: process.env[uKey], token: process.env[tKey] };
    }
  }
  for (const k of Object.keys(process.env)) {
    if (k.endsWith('_REST_API_URL') || k.endsWith('_REDIS_REST_URL')) {
      const tokenKey = k.replace(/_URL$/, '_TOKEN');
      if (process.env[k] && process.env[tokenKey]) {
        return { url: process.env[k], token: process.env[tokenKey] };
      }
    }
  }
  return null;
}

function findTcpRedisUrl() {
  if (process.env.REDIS_URL) return process.env.REDIS_URL;
  if (process.env.KV_URL) return process.env.KV_URL;
  for (const k of Object.keys(process.env)) {
    if (k.endsWith('_REDIS_URL') || k.endsWith('_KV_URL')) {
      if (process.env[k] && String(process.env[k]).startsWith('redis')) {
        return process.env[k];
      }
    }
  }
  return null;
}

async function getTcpClient(url) {
  if (!tcpClientPromise) {
    const { createClient } = require('redis');
    const client = createClient({ url });
    client.on('error', () => {});
    tcpClientPromise = client.connect().then(() => client);
  }
  return tcpClientPromise;
}

function stampPayloadWithServerClock(rawBody) {
  let obj = rawBody;
  if (typeof rawBody === 'string') {
    obj = JSON.parse(rawBody);
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('Payload JSON tidak valid');
  }
  const serverNow = Date.now();
  obj.updatedAt = serverNow;
  obj.serverRev = (Number(obj.serverRev) || 0) + 1;
  return { obj, bodyStr: JSON.stringify(obj), updatedAt: serverNow, serverRev: obj.serverRev };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const vault = String(req.query.vault || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!vault) return res.status(400).json({ error: 'Missing vault key' });

  const key = `cv_tanih_amanah99:${vault}`;
  const restCreds = findRestCredentials();
  const tcpUrl = findTcpRedisUrl();

  try {
    // Mode 1: Upstash / Vercel KV REST API
    if (restCreds) {
      const base = restCreds.url.replace(/\/+$/, '');
      if (req.method === 'GET') {
        const r = await fetch(base, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restCreds.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(['GET', key])
        });
        if (!r.ok) return res.status(500).json({ error: `Redis REST GET gagal (${r.status})` });
        const json = await r.json();
        if (!json || !json.result) return res.status(200).json({ data: null, serverNow: Date.now() });
        const parsed = typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
        return res.status(200).json({ data: parsed, updatedAt: parsed.updatedAt || 0, serverRev: parsed.serverRev || 0, serverNow: Date.now() });
      }
      if (req.method === 'POST') {
        const stamped = stampPayloadWithServerClock(req.body);
        const r = await fetch(base, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restCreds.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(['SET', key, stamped.bodyStr])
        });
        const setJson = await r.json().catch(() => ({}));
        if (!r.ok || (setJson && setJson.error)) {
          return res.status(500).json({ error: (setJson && setJson.error) ? `Redis SET: ${setJson.error}` : `Redis REST SET gagal (${r.status})` });
        }
        return res.status(200).json({ ok: true, updatedAt: stamped.updatedAt, serverRev: stamped.serverRev });
      }
    }

    // Mode 2: Standard Redis / Redis Labs TCP (REDIS_URL / KV_URL)
    if (tcpUrl) {
      const client = await getTcpClient(tcpUrl);
      if (req.method === 'GET') {
        const val = await client.get(key);
        if (!val) return res.status(200).json({ data: null, serverNow: Date.now() });
        const parsed = JSON.parse(val);
        return res.status(200).json({ data: parsed, updatedAt: parsed.updatedAt || 0, serverRev: parsed.serverRev || 0, serverNow: Date.now() });
      }
      if (req.method === 'POST') {
        const stamped = stampPayloadWithServerClock(req.body);
        await client.set(key, stamped.bodyStr);
        return res.status(200).json({ ok: true, updatedAt: stamped.updatedAt, serverRev: stamped.serverRev });
      }
    }

    return res.status(503).json({
      error: 'Database Redis belum terhubung di Vercel.'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server error' });
  }
};
