// Vercel Serverless + Cron API: Pengingat Jatuh Tempo Piutang WhatsApp Otomatis
// Jalan otomatis tiap hari 08:00 WIB (01:00 UTC) via vercel.json cron, atau dipicu manual dari aplikasi.

const DEFAULT_VAULT = 'owner_admin_cv_tanih_amanah99_v2';

function findRestCredentials() {
  const directPairs = [
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['REDIS_REST_API_URL', 'REDIS_REST_API_TOKEN']
  ];
  for (const [uKey, tKey] of directPairs) {
    if (process.env[uKey] && process.env[tKey]) return { url: process.env[uKey], token: process.env[tKey] };
  }
  for (const k of Object.keys(process.env)) {
    if (k.endsWith('_REST_API_URL') || k.endsWith('_REDIS_REST_URL')) {
      const tokenKey = k.replace(/_URL$/, '_TOKEN');
      if (process.env[k] && process.env[tokenKey]) return { url: process.env[k], token: process.env[tokenKey] };
    }
  }
  return null;
}

async function redisGet(creds, key) {
  const base = creds.url.replace(/\/+$/, '');
  const r = await fetch(base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['GET', key])
  });
  if (!r.ok) throw new Error(`Redis GET gagal (${r.status})`);
  const json = await r.json();
  if (!json || !json.result) return null;
  return typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
}

async function redisSet(creds, key, obj) {
  const base = creds.url.replace(/\/+$/, '');
  obj.updatedAt = Date.now();
  obj.serverRev = (Number(obj.serverRev) || 0) + 1;
  const r = await fetch(base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['SET', key, JSON.stringify(obj)])
  });
  const setJson = await r.json().catch(() => ({}));
  if (!r.ok || setJson.error) throw new Error(setJson.error || `Redis SET gagal (${r.status})`);
  return obj;
}

function normalizeIndoWa(phone) {
  let p = String(phone || '').replace(/[^0-9]/g, '');
  if (!p) return '';
  if (p.startsWith('0')) p = '62' + p.slice(1);
  if (!p.startsWith('62')) p = '62' + p;
  return p;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const creds = findRestCredentials();
  if (!creds) return res.status(503).json({ error: 'Database Upstash Redis belum terhubung di Vercel.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const vault = String(req.query.vault || body.vault || DEFAULT_VAULT).replace(/[^a-zA-Z0-9_-]/g, '');
    const force = String(req.query.force || body.force || '') === '1';
    const key = `cv_tanih_amanah99:${vault}`;

    const store = await redisGet(creds, key);
    if (!store || !Array.isArray(store.periods)) {
      return res.status(200).json({ ok: true, sentCount: 0, message: 'Data periode belum tersedia.' });
    }

    const waCfg = store.waConfig || {};
    const token = process.env.FONNTE_TOKEN || body.fonnteToken || waCfg.fonnteToken || '';
    if (!token) {
      return res.status(400).json({ ok: false, error: 'Token WA Gateway (Fonnte) belum diisi di Pengaturan Bot WA atau Env Var FONNTE_TOKEN.' });
    }
    if (!force && waCfg.autoRemindEnabled === false) {
      return res.status(200).json({ ok: true, sentCount: 0, message: 'Auto-Tagih WA sedang dimatikan.' });
    }

    const activePeriod = store.periods.find(p => p.id === store.activePeriodId) || store.periods[store.periods.length - 1];
    const receivables = Array.isArray(activePeriod?.receivables) ? activePeriod.receivables : [];
    const todayWib = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    const bankInfo = waCfg.bankInfo || 'Hubungi Admin WA 0813-3970-0367 untuk info rekening pembayaran.';

    let sentCount = 0;
    const results = [];

    for (const rec of receivables) {
      const rem = Math.max(0, Number(rec.initialAmount || 0) - Number(rec.paidInMonth2 || 0));
      if (rem <= 0) continue;
      if (!rec.dueDate || rec.dueDate > todayWib) continue;
      const target = normalizeIndoWa(rec.phone);
      if (!target) continue;
      if (!force && rec.lastRemindedDate === todayWib) continue;

      const rpRem = 'Rp ' + rem.toLocaleString('id-ID');
      const msg = [
        `Halo Bapak/Ibu *${rec.party}*,`,
        ``,
        `Kami dari *RENG TANIH 99 (CV TANIH AMANAH99)* menginformasikan bahwa tagihan piutang berikut telah memasuki jatuh tempo (*${rec.dueDate}*):`,
        `• Keterangan: ${rec.description || 'Nota Bawang Goreng'}`,
        `• Sisa Tagihan: *${rpRem}*`,
        ``,
        `Pembayaran dapat dilakukan melalui:`,
        `${bankInfo}`,
        ``,
        `Mohon konfirmasi jika sudah melakukan pembayaran. Terima kasih atas kerja samanya 🙏`
      ].join('\n');

      const sendRes = await fetch('https://api.fonnte.com/send', {
        method: 'POST',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, message: msg })
      });
      const sendJson = await sendRes.json().catch(() => ({}));
      const ok = sendRes.ok && sendJson.status !== false;
      if (ok) {
        rec.lastRemindedDate = todayWib;
        sentCount += 1;
      }
      results.push({ party: rec.party, target, rem, dueDate: rec.dueDate, ok, detail: sendJson.reason || sendJson.detail || '' });
    }

    if (sentCount > 0) {
      await redisSet(creds, key, store);
    }

    return res.status(200).json({ ok: true, todayWib, sentCount, results });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Auto-remind error' });
  }
};
