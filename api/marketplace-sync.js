const crypto = require('crypto');

function toUnixRange(fromDate, toDate) {
  const nowSec = Math.floor(Date.now() / 1000);
  const endSec = toDate ? Math.floor(new Date(`${toDate}T23:59:59+07:00`).getTime() / 1000) : nowSec;
  const startSec = fromDate
    ? Math.floor(new Date(`${fromDate}T00:00:00+07:00`).getTime() / 1000)
    : endSec - 14 * 86400;
  return {
    startSec: Number.isFinite(startSec) ? startSec : nowSec - 14 * 86400,
    endSec: Number.isFinite(endSec) ? Math.min(endSec, nowSec) : nowSec
  };
}

function hmacSha256Hex(secret, baseStr) {
  return crypto.createHmac('sha256', String(secret)).update(String(baseStr)).digest('hex');
}

async function fetchShopeeOrders(cfg, fromDate, toDate) {
  const partnerId = Number(cfg.partnerId || process.env.SHOPEE_PARTNER_ID || 0);
  const partnerKey = String(cfg.partnerKey || process.env.SHOPEE_PARTNER_KEY || '').trim();
  const shopId = Number(cfg.shopId || process.env.SHOPEE_SHOP_ID || 0);
  const accessToken = String(cfg.accessToken || process.env.SHOPEE_ACCESS_TOKEN || '').trim();
  if (!partnerId || !partnerKey || !shopId || !accessToken) {
    return { skipped: true, orders: [], error: 'Kredensial Shopee API belum lengkap (Partner ID, Partner Key, Shop ID, Access Token).' };
  }

  const host = cfg.sandbox ? 'https://partner.test-stable.shopeemobile.com' : 'https://partner.shopeemobile.com';
  const { startSec, endSec } = toUnixRange(fromDate, toDate);
  // Shopee v2 get_order_list allows max 15-day window per request
  const clampedStart = Math.max(startSec, endSec - 14 * 86400);

  const listPath = '/api/v2/order/get_order_list';
  const ts1 = Math.floor(Date.now() / 1000);
  const sign1 = hmacSha256Hex(partnerKey, `${partnerId}${listPath}${ts1}${accessToken}${shopId}`);
  const listUrl = `${host}${listPath}?partner_id=${partnerId}&timestamp=${ts1}&access_token=${encodeURIComponent(accessToken)}&shop_id=${shopId}&sign=${sign1}&time_range_field=create_time&time_from=${clampedStart}&time_to=${endSec}&page_size=50`;

  const listRes = await fetch(listUrl);
  const listJson = await listRes.json();
  if (listJson.error) {
    return { skipped: false, orders: [], error: `Shopee API: ${listJson.message || listJson.error}` };
  }

  const orderSns = (listJson.response?.order_list || []).map(o => o.order_sn).filter(Boolean);
  if (orderSns.length === 0) {
    return { skipped: false, orders: [], error: null };
  }

  const detPath = '/api/v2/order/get_order_detail';
  const ts2 = Math.floor(Date.now() / 1000);
  const sign2 = hmacSha256Hex(partnerKey, `${partnerId}${detPath}${ts2}${accessToken}${shopId}`);
  const fields = 'buyer_username,item_list,total_amount,shipping_carrier,package_list';
  const detUrl = `${host}${detPath}?partner_id=${partnerId}&timestamp=${ts2}&access_token=${encodeURIComponent(accessToken)}&shop_id=${shopId}&sign=${sign2}&order_sn_list=${encodeURIComponent(orderSns.join(','))}&response_optional_fields=${fields}`;

  const detRes = await fetch(detUrl);
  const detJson = await detRes.json();
  if (detJson.error) {
    return { skipped: false, orders: [], error: `Shopee Detail API: ${detJson.message || detJson.error}` };
  }

  const orders = [];
  for (const od of (detJson.response?.order_list || [])) {
    let tracking = od.package_list?.[0]?.package_number || '';
    if (!tracking) {
      try {
        const trPath = '/api/v2/logistics/get_tracking_number';
        const ts3 = Math.floor(Date.now() / 1000);
        const sign3 = hmacSha256Hex(partnerKey, `${partnerId}${trPath}${ts3}${accessToken}${shopId}`);
        const trUrl = `${host}${trPath}?partner_id=${partnerId}&timestamp=${ts3}&access_token=${encodeURIComponent(accessToken)}&shop_id=${shopId}&sign=${sign3}&order_sn=${encodeURIComponent(od.order_sn)}`;
        const trRes = await fetch(trUrl);
        const trJson = await trRes.json();
        tracking = trJson.response?.tracking_number || od.order_sn;
      } catch (e) {
        tracking = od.order_sn;
      }
    }
    const items = od.item_list || [];
    const totalQty = items.reduce((s, it) => s + Number(it.model_quantity_purchased || 1), 0) || 1;
    const prodName = items.map(it => it.item_name).filter(Boolean).join(', ') || 'Produk Shopee';
    const dStr = od.create_time ? new Date(od.create_time * 1000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

    orders.push({
      channel: 'Shopee',
      date: dStr,
      orderId: od.order_sn,
      resi: String(tracking || od.order_sn).trim().toUpperCase(),
      product: prodName.slice(0, 120),
      buyer: od.buyer_username || od.shipping_carrier || '-',
      qty: totalQty,
      gross: Math.round(Number(od.total_amount || 0))
    });
  }
  return { skipped: false, orders, error: null };
}

async function fetchTiktokOrders(cfg, fromDate, toDate) {
  const appKey = String(cfg.appKey || process.env.TIKTOK_APP_KEY || '').trim();
  const appSecret = String(cfg.appSecret || process.env.TIKTOK_APP_SECRET || '').trim();
  const shopCipher = String(cfg.shopCipher || process.env.TIKTOK_SHOP_CIPHER || '').trim();
  const accessToken = String(cfg.accessToken || process.env.TIKTOK_ACCESS_TOKEN || '').trim();
  if (!appKey || !appSecret || !shopCipher || !accessToken) {
    return { skipped: true, orders: [], error: 'Kredensial TikTok Shop API belum lengkap (App Key, App Secret, Shop Cipher, Access Token).' };
  }

  const { startSec, endSec } = toUnixRange(fromDate, toDate);
  const path = '/order/202309/orders/search';
  const ts = Math.floor(Date.now() / 1000);
  const params = {
    app_key: appKey,
    page_size: '50',
    shop_cipher: shopCipher,
    timestamp: String(ts)
  };
  const bodyObj = { create_time_ge: startSec, create_time_lt: endSec };
  const bodyStr = JSON.stringify(bodyObj);

  const sortedPairs = Object.keys(params).sort().map(k => `${k}${params[k]}`).join('');
  const signBase = `${appSecret}${path}${sortedPairs}${bodyStr}${appSecret}`;
  const sign = hmacSha256Hex(appSecret, signBase);

  const qs = new URLSearchParams({ ...params, sign }).toString();
  const url = `https://open-api.tiktokglobalshop.com${path}?${qs}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-tts-access-token': accessToken
    },
    body: bodyStr
  });
  const json = await res.json();
  if (json.code && json.code !== 0) {
    return { skipped: false, orders: [], error: `TikTok Shop API (${json.code}): ${json.message || 'Gagal mengambil order'}` };
  }

  const orders = (json.data?.orders || []).map(od => {
    const items = od.line_items || [];
    const prodName = items.map(it => it.product_name).filter(Boolean).join(', ') || 'Produk TikTok Shop';
    const qty = items.length || 1;
    const gross = Math.round(Number(od.payment?.total_amount || od.payment?.sub_total || 0));
    const tracking = od.tracking_number || od.packages?.[0]?.id || od.id;
    const dStr = od.create_time ? new Date(Number(od.create_time) * 1000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    return {
      channel: 'TikTok Shop',
      date: dStr,
      orderId: String(od.id || ''),
      resi: String(tracking || od.id).trim().toUpperCase(),
      product: prodName.slice(0, 120),
      buyer: od.recipient_address?.name || od.shipping_provider || '-',
      qty,
      gross
    };
  });
  return { skipped: false, orders, error: null };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Gunakan metode POST.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const platform = String(body.platform || 'all').toLowerCase();
    const fromDate = body.fromDate || '';
    const toDate = body.toDate || '';

    const allOrders = [];
    const errors = [];
    let shopeeCount = 0;
    let tiktokCount = 0;

    if (platform === 'all' || platform === 'shopee') {
      const sh = await fetchShopeeOrders(body.shopee || {}, fromDate, toDate);
      if (sh.error) errors.push(sh.error);
      shopeeCount = sh.orders.length;
      allOrders.push(...sh.orders);
    }
    if (platform === 'all' || platform === 'tiktok') {
      const tt = await fetchTiktokOrders(body.tiktok || {}, fromDate, toDate);
      if (tt.error) errors.push(tt.error);
      tiktokCount = tt.orders.length;
      allOrders.push(...tt.orders);
    }

    return res.status(200).json({
      ok: allOrders.length > 0 || errors.length === 0,
      orders: allOrders,
      summary: { shopeeCount, tiktokCount, total: allOrders.length },
      errors
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Gagal sinkronisasi API marketplace.' });
  }
};
