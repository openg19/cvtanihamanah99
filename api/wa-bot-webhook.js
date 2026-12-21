// Vercel Serverless Webhook: Bot CS WhatsApp Pencatat Nota Pemasukan & Pengeluaran Otomatis
// Cocok dengan Fonnte, Wablas, Whacenter, atau HTTP POST JSON standar.
// Endpoint: https://cvtanihamanah99.vercel.app/api/wa-bot-webhook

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

function parseIndoAmount(text) {
  const s = String(text || '').toLowerCase();
  // Format 1: 1,5jt / 2.5 juta / 3jt
  const mJt = s.match(/(\d+(?:[.,]\d+)?)\s*(?:jt|juta)\b/);
  if (mJt) return Math.round(parseFloat(mJt[1].replace(',', '.')) * 1000000);
  // Format 2: 450rb / 450 ribu / 450k
  const mRb = s.match(/(\d+(?:[.,]\d+)?)\s*(?:rb|ribu|k)\b/);
  if (mRb) return Math.round(parseFloat(mRb[1].replace(',', '.')) * 1000);
  // Format 3: Rp 1.250.000 atau 1.250.000 atau 450000
  const mNum = s.match(/(?:rp\.?\s*)?(\d{1,3}(?:[.,]\d{3})+|\d{4,10})/);
  if (mNum) return parseInt(mNum[1].replace(/[.,]/g, ''), 10) || 0;
  return 0;
}

function parseReceiptTextHeuristic(text, sender) {
  const lower = String(text || '').toLowerCase();
  const amount = parseIndoAmount(text);
  let txType = 'EXPENSE_CASH';
  let category = 'Lainnya / Operasional';

  if (/\b(piutang|tempo|bon pelanggan|belum bayar)\b/.test(lower) && /\b(jual|penjualan|order|kirim|nota)\b/.test(lower)) {
    txType = 'SALE_CREDIT';
    category = 'Penjualan Bawang Goreng';
  } else if (/\b(masuk|jual|penjualan|omzet|terima|laku|order|transfer masuk|dp)\b/.test(lower)) {
    txType = 'SALE_CASH';
    category = 'Penjualan Bawang Goreng';
  } else if (/\b(hutang|bon supplier|tempo supplier)\b/.test(lower)) {
    txType = 'EXPENSE_CREDIT';
    category = 'Bahan Baku Bawang Merah';
  } else {
    txType = 'EXPENSE_CASH';
    if (/\b(bawang|mentah|petani|kupas)\b/.test(lower)) category = 'Bahan Baku Bawang Merah';
    else if (/\b(minyak|gas|lpg|elpiji)\b/.test(lower)) category = 'Minyak Goreng & Gas';
    else if (/\b(toples|pouch|kemasan|plastik|label|stiker|lakban|kardus)\b/.test(lower)) category = 'Kemasan & Label';
    else if (/\b(upah|gaji|borongan|ongkos)\b/.test(lower)) category = 'Upah Kupas & Produksi';
  }

  // Coba deteksi nama mitra setelah kata "dari", "ke", "bu", "pak", "toko", "supplier"
  let party = '';
  const mParty = String(text || '').match(/(?:dari|ke|pelanggan|supplier|toko|bu|pak|mbak|mas)\s+([A-Za-z0-9 .]{2,28})/i);
  if (mParty) party = mParty[0].trim().slice(0, 35);
  if (!party) party = sender ? `WA ${sender}` : 'Bot WA';

  const nowWib = new Date(Date.now() + 7 * 3600 * 1000);
  const date = nowWib.toISOString().slice(0, 10);
  return {
    type: txType,
    amount,
    party,
    category,
    note: String(text || '').trim().slice(0, 180) || 'Nota dari Bot WA',
    date
  };
}

async function parseReceiptWithGemini(text, imageUrl) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  try {
    const parts = [{
      text: `Ekstrak data nota keuangan usaha bawang goreng (RENG TANIH 99) berikut menjadi JSON valid SAJA tanpa markdown:
{"type":"SALE_CASH|SALE_CREDIT|EXPENSE_CASH|EXPENSE_CREDIT","amount":0,"party":"Nama Pelanggan/Supplier","category":"Penjualan Bawang Goreng|Bahan Baku Bawang Merah|Minyak Goreng & Gas|Kemasan & Label|Upah Kupas & Produksi|Lainnya / Operasional","note":"Ringkasan barang/nota","date":"YYYY-MM-DD"}
Pesan WA: ${text || '(foto nota)'}`
    }];
    if (imageUrl && /^https?:\/\//i.test(imageUrl)) {
      const imgRes = await fetch(imageUrl);
      if (imgRes.ok) {
        const mime = imgRes.headers.get('content-type') || 'image/jpeg';
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length < 4 * 1024 * 1024) {
          parts.push({ inline_data: { mime_type: mime.split(';')[0], data: buf.toString('base64') } });
        }
      }
    }
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.1 } })
    });
    if (!r.ok) return null;
    const j = await r.json();
    const raw = j?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const parsed = JSON.parse(m[0]);
    if (parsed && Number(parsed.amount) >= 0) return parsed;
  } catch (_) {}
  return null;
}

async function sendFonnteReply(token, target, message) {
  if (!token || !target) return;
  try {
    await fetch('https://api.fonnte.com/send', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: String(target), message })
    });
  } catch (_) {}
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, service: 'RENG TANIH 99 WA Bot Nota Webhook', ready: true });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const creds = findRestCredentials();
  if (!creds) return res.status(503).json({ error: 'Database Upstash Redis belum terhubung di Vercel.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    // Kompatibel dengan format Fonnte, Wablas, Whacenter, dan Custom JSON
    const sender = String(body.sender || body.phone || body.from || body.pengirim || '').replace(/[^0-9+]/g, '');
    const message = String(body.message || body.pesan || body.text || body.caption || '').trim();
    const imageUrl = String(body.url || body.image || body.file || body.media || '').trim();
    const vault = String(req.query.vault || body.vault || DEFAULT_VAULT).replace(/[^a-zA-Z0-9_-]/g, '');
    const key = `cv_tanih_amanah99:${vault}`;

    if (!message && !imageUrl) {
      return res.status(400).json({ error: 'Pesan atau URL foto nota kosong.' });
    }

    const aiParsed = await parseReceiptWithGemini(message, imageUrl);
    const heuristic = parseReceiptTextHeuristic(message, sender);
    const parsed = {
      type: aiParsed?.type || heuristic.type,
      amount: Number(aiParsed?.amount || heuristic.amount || 0),
      party: String(aiParsed?.party || heuristic.party || 'Bot WA').trim(),
      category: String(aiParsed?.category || heuristic.category || 'Lainnya / Operasional').trim(),
      note: String(aiParsed?.note || heuristic.note || message || 'Nota dari Bot WA').trim(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(aiParsed?.date || '')) ? aiParsed.date : heuristic.date
    };

    const store = (await redisGet(creds, key)) || {};
    if (!Array.isArray(store.waInboxQueue)) store.waInboxQueue = [];

    const item = {
      id: 'wa_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      receivedAt: new Date().toISOString(),
      sender: sender || 'Bot WA',
      rawMessage: message,
      imageUrl: imageUrl || '',
      type: parsed.type,
      date: parsed.date,
      amount: parsed.amount,
      party: parsed.party,
      category: parsed.category,
      note: parsed.note,
      status: 'pending'
    };

    store.waInboxQueue.unshift(item);
    if (store.waInboxQueue.length > 100) store.waInboxQueue = store.waInboxQueue.slice(0, 100);
    await redisSet(creds, key, store);

    const fonnteToken = process.env.FONNTE_TOKEN || store?.waConfig?.fonnteToken || '';
    if (fonnteToken && sender) {
      const rpFmt = 'Rp ' + Number(item.amount || 0).toLocaleString('id-ID');
      const jenisLbl = item.type === 'SALE_CASH' ? 'Pemasukan Tunai' : (item.type === 'SALE_CREDIT' ? 'Penjualan Piutang' : (item.type === 'EXPENSE_CREDIT' ? 'Bon Hutang' : 'Pengeluaran Tunai'));
      await sendFonnteReply(
        fonnteToken,
        sender,
        `✅ Nota diterima oleh Bot RENG TANIH 99!\n• Jenis: ${jenisLbl}\n• Nominal: ${rpFmt}\n• Mitra: ${item.party}\n• Ket: ${item.note}\n\nStatus: Menunggu persetujuan Admin di aplikasi.`
      );
    }

    return res.status(200).json({ ok: true, queued: item });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Webhook error' });
  }
};
