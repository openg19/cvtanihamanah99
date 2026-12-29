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

function unionDeletedIds(a, b) {
  const buckets = ['tx', 'rec', 'pay', 'att', 'emp', 'wa'];
  const out = {};
  for (const k of buckets) {
    const set = new Set();
    if (a && Array.isArray(a[k])) a[k].forEach(id => { if (id) set.add(String(id)); });
    if (b && Array.isArray(b[k])) b[k].forEach(id => { if (id) set.add(String(id)); });
    const arr = Array.from(set);
    out[k] = arr.length > 300 ? arr.slice(arr.length - 300) : arr;
  }
  return out;
}

function itemKey(item, idx) {
  if (!item || typeof item !== 'object') return `raw_${idx}`;
  if (item.id !== undefined && item.id !== null && String(item.id).trim() !== '') {
    return String(item.id);
  }
  if (item.orderSn) return `ord_${item.orderSn}`;
  if (item.trackingNo) return `trk_${item.trackingNo}`;
  return `fb_${item.date || ''}_${item.type || ''}_${item.amount || 0}_${item.party || ''}_${item.note || ''}_${idx}`;
}

function mergeById(existingArr, incomingArr, deletedList) {
  const ex = Array.isArray(existingArr) ? existingArr : [];
  const inc = Array.isArray(incomingArr) ? incomingArr : [];
  const delSet = new Set(Array.isArray(deletedList) ? deletedList.map(String) : []);
  const map = new Map();

  ex.forEach((item, i) => {
    const k = itemKey(item, i);
    if (!delSet.has(k)) map.set(k, item);
  });
  inc.forEach((item, i) => {
    const k = itemKey(item, i);
    if (!delSet.has(k)) map.set(k, item);
  });
  return Array.from(map.values());
}

function mergeAttendanceLogs(existingArr, incomingArr, deletedList, isEmployeePush) {
  const ex = Array.isArray(existingArr) ? existingArr : [];
  const inc = Array.isArray(incomingArr) ? incomingArr : [];
  const delSet = new Set(Array.isArray(deletedList) ? deletedList.map(String) : []);
  const map = new Map();

  ex.forEach((item, i) => {
    const k = itemKey(item, i);
    if (!delSet.has(k)) map.set(k, item);
  });

  inc.forEach((item, i) => {
    const k = itemKey(item, i);
    if (delSet.has(k)) return;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, item);
      return;
    }
    // Gabungkan log absensi agar data absen pulang / approval admin tidak pernah terhapus oleh HP versi lama
    const merged = { ...prev, ...item };
    if (prev.outTime && !item.outTime) merged.outTime = prev.outTime;
    if (prev.selfieOut && !item.selfieOut) merged.selfieOut = prev.selfieOut;
    if (prev.overtimeInTime && !item.overtimeInTime) merged.overtimeInTime = prev.overtimeInTime;
    if (prev.overtimeOutTime && !item.overtimeOutTime) merged.overtimeOutTime = prev.overtimeOutTime;
    if (isEmployeePush && prev.approvalStatus && prev.approvalStatus !== 'pending' && item.approvalStatus === 'pending') {
      merged.approvalStatus = prev.approvalStatus;
    }
    map.set(k, merged);
  });

  return Array.from(map.values());
}

function mergePeriods(existingPeriods, incomingPeriods, delIds) {
  const ex = Array.isArray(existingPeriods) ? existingPeriods : [];
  const inc = Array.isArray(incomingPeriods) ? incomingPeriods : [];
  const exMap = new Map();
  ex.forEach(p => { if (p && p.id) exMap.set(String(p.id), p); });

  const mergedList = [];
  const seen = new Set();

  inc.forEach(inP => {
    if (!inP || !inP.id) return;
    const pid = String(inP.id);
    seen.add(pid);
    const exP = exMap.get(pid);
    if (!exP) {
      mergedList.push(inP);
      return;
    }
    mergedList.push({
      ...exP,
      ...inP,
      transactions: mergeById(exP.transactions, inP.transactions, delIds.tx),
      receivables: mergeById(exP.receivables, inP.receivables, delIds.rec),
      payables: mergeById(exP.payables, inP.payables, delIds.pay)
    });
  });

  // Pertahankan periode lama yang mungkin belum ada di perangkat pengirim
  ex.forEach(exP => {
    if (exP && exP.id && !seen.has(String(exP.id))) {
      mergedList.push(exP);
    }
  });

  return mergedList;
}

function smartMergeStore(existing, incoming, role, forceReplace) {
  if (!existing || typeof existing !== 'object' || forceReplace) {
    return incoming;
  }

  const delIds = unionDeletedIds(existing._deletedIds, incoming._deletedIds);

  // KEAMANAN KETAT: Perangkat karyawan DILARANG menimpa data keuangan, piutang, hutang, gaji, dan pengaturan Admin!
  if (role === 'employee') {
    const base = { ...existing };
    base.attendanceLogs = mergeAttendanceLogs(existing.attendanceLogs, incoming.attendanceLogs, delIds.att, true);
    if (Array.isArray(incoming.tiktokVideoReports) || Array.isArray(existing.tiktokVideoReports)) {
      base.tiktokVideoReports = mergeById(existing.tiktokVideoReports, incoming.tiktokVideoReports, []);
    }
    if (Array.isArray(incoming.tiktokReports) || Array.isArray(existing.tiktokReports)) {
      base.tiktokReports = mergeById(existing.tiktokReports, incoming.tiktokReports, []);
    }
    if (Array.isArray(incoming.marketplaceOrders) || Array.isArray(existing.marketplaceOrders)) {
      base.marketplaceOrders = mergeById(existing.marketplaceOrders, incoming.marketplaceOrders, []);
    }
    if (Array.isArray(incoming.marketplaceDoubleLogs) || Array.isArray(existing.marketplaceDoubleLogs)) {
      base.marketplaceDoubleLogs = mergeById(existing.marketplaceDoubleLogs, incoming.marketplaceDoubleLogs, []);
    }
    base._deletedIds = delIds;
    return base;
  }

  // Mode Admin: gabungkan transaksi, absensi, WA inbox, TikTok & Shopee agar tidak menimpa kiriman dari HP lain/Bot WA
  const merged = {
    ...existing,
    ...incoming,
    periods: mergePeriods(existing.periods, incoming.periods, delIds),
    attendanceLogs: mergeAttendanceLogs(existing.attendanceLogs, incoming.attendanceLogs, delIds.att, false),
    waInboxQueue: mergeById(existing.waInboxQueue, incoming.waInboxQueue, delIds.wa),
    tiktokVideoReports: mergeById(existing.tiktokVideoReports, incoming.tiktokVideoReports, []),
    tiktokReports: mergeById(existing.tiktokReports, incoming.tiktokReports, []),
    marketplaceOrders: mergeById(existing.marketplaceOrders, incoming.marketplaceOrders, []),
    marketplaceDoubleLogs: mergeById(existing.marketplaceDoubleLogs, incoming.marketplaceDoubleLogs, []),
    _deletedIds: delIds
  };

  return merged;
}

function stampPayloadWithServerClock(existingObj, rawBody, role, forceReplace) {
  let incoming = rawBody;
  if (typeof rawBody === 'string') {
    incoming = JSON.parse(rawBody);
  }
  if (!incoming || typeof incoming !== 'object') {
    throw new Error('Payload JSON tidak valid');
  }
  const merged = smartMergeStore(existingObj, incoming, role, forceReplace);
  const serverNow = Date.now();
  const prevRev = Math.max(Number(existingObj?.serverRev) || 0, Number(incoming?.serverRev) || 0);
  merged.updatedAt = serverNow;
  merged.serverRev = prevRev + 1;
  return { obj: merged, bodyStr: JSON.stringify(merged), updatedAt: serverNow, serverRev: merged.serverRev };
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

  const role = String(req.query.role || 'admin').toLowerCase() === 'employee' ? 'employee' : 'admin';
  const forceReplace = String(req.query.forceReplace || '') === '1';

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
        let existingObj = null;
        if (!forceReplace) {
          const gr = await fetch(base, {
            method: 'POST',
            headers: { Authorization: `Bearer ${restCreds.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(['GET', key])
          });
          if (gr.ok) {
            const gjson = await gr.json().catch(() => ({}));
            if (gjson && gjson.result) {
              existingObj = typeof gjson.result === 'string' ? JSON.parse(gjson.result) : gjson.result;
            }
          }
        }
        const stamped = stampPayloadWithServerClock(existingObj, req.body, role, forceReplace);
        const r = await fetch(base, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restCreds.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(['SET', key, stamped.bodyStr])
        });
        const setJson = await r.json().catch(() => ({}));
        if (!r.ok || (setJson && setJson.error)) {
          return res.status(500).json({ error: (setJson && setJson.error) ? `Redis SET: ${setJson.error}` : `Redis REST SET gagal (${r.status})` });
        }
        return res.status(200).json({ ok: true, updatedAt: stamped.updatedAt, serverRev: stamped.serverRev, data: stamped.obj });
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
        let existingObj = null;
        if (!forceReplace) {
          const val = await client.get(key);
          if (val) {
            try { existingObj = JSON.parse(val); } catch (_) {}
          }
        }
        const stamped = stampPayloadWithServerClock(existingObj, req.body, role, forceReplace);
        await client.set(key, stamped.bodyStr);
        return res.status(200).json({ ok: true, updatedAt: stamped.updatedAt, serverRev: stamped.serverRev, data: stamped.obj });
      }
    }

    return res.status(503).json({
      error: 'Database Redis belum terhubung di Vercel.'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server error' });
  }
};
