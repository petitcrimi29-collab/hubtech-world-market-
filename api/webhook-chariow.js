// api/webhook-chariow.js
import crypto from 'crypto';

export const config = {
  api: {
    bodyParser: false
  }
};

function computeSplitCents(amountCents) {
  const total = Math.max(0, Math.round(Number(amountCents) || 0));
  const platformFeeCents = Math.round(total * 0.1);
  const sellerPayoutCents = total - platformFeeCents;
  return { total, platformFeeCents, sellerPayoutCents };
}

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  if (req.readableEnded) {
    return Buffer.from(JSON.stringify(req.body || {}), 'utf8');
  }

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function equalBytes(a, b) {
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifySignature(rawBuf, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const provided = String(signatureHeader).replace(/^(sha256=|v1=)/i, '').trim();

  const expectedHex = crypto.createHmac('sha256', secret).update(rawBuf).digest('hex');
  if (equalBytes(Buffer.from(expectedHex.toLowerCase(), 'utf8'), Buffer.from(provided.toLowerCase(), 'utf8'))) {
    return true;
  }

  const expectedBase64 = crypto.createHmac('sha256', secret).update(rawBuf).digest('base64');
  return equalBytes(Buffer.from(expectedBase64, 'utf8'), Buffer.from(provided, 'utf8'));
}

function extractAmountCents(eventObj, payload) {
  const rawCents =
    eventObj?.amount_cents ??
    eventObj?.amountCents ??
    payload?.amount_cents ??
    payload?.amountCents;

  if (rawCents !== undefined && rawCents !== null && rawCents !== '') {
    const parsed = Number(rawCents);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
  }

  const rawUnits = eventObj?.amount ?? payload?.amount;
  if (rawUnits !== undefined && rawUnits !== null && rawUnits !== '') {
    const parsed = Number(rawUnits);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed * 100);
  }

  return 0;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const secret = process.env.CHARIOW_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(500).json({ error: 'CHARIOW_WEBHOOK_SECRET is not configured' });
  }

  let rawBuf;
  try {
    rawBuf = await readRawBody(req);
  } catch (err) {
    return res.status(400).json({
      error: 'Unable to read request body',
      details: err instanceof Error ? err.message : String(err)
    });
  }

  const sig =
    req.headers['x-chariow-signature'] ||
    req.headers['x-signature'] ||
    req.headers['x-webhook-signature'];

  if (!verifySignature(rawBuf, sig, secret)) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBuf.toString('utf8') || '{}');
  } catch {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Supabase env vars missing' });
  }

  const eventObj =
    payload?.data && typeof payload.data === 'object' ? payload.data : payload;

  const status = String(
    eventObj?.status ||
    payload?.status ||
    payload?.event ||
    payload?.type ||
    'paid'
  );

  const orderId =
    eventObj?.order_id ||
    eventObj?.id ||
    payload?.order_id ||
    payload?.id ||
    null;

  if (!orderId) {
    if (/ping|test|health/i.test(status)) {
      return res.status(200).json({ received: true, ping: true });
    }
    return res.status(400).json({ error: 'Missing order_id in webhook payload' });
  }

  const listingId =
    eventObj?.listing_id ||
    eventObj?.listingId ||
    payload?.listing_id ||
    null;

  const amountCents = extractAmountCents(eventObj, payload);
  const computed = computeSplitCents(amountCents);

  const rawFee = eventObj?.platform_fee_cents ?? payload?.platform_fee_cents;
  const hasExplicitFee = rawFee !== undefined && rawFee !== null && rawFee !== '';
  const platformFeeCents = hasExplicitFee
    ? Math.max(0, Math.round(Number(rawFee) || 0))
    : computed.platformFeeCents;

  const sellerPayoutCents = Math.max(0, computed.total - platformFeeCents);

  try {
    const endpoint = `${supabaseUrl}/rest/v1/orders?on_conflict=external_id`;

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        external_id: String(orderId),
        status,
        listing_id: listingId ? String(listingId) : null,
        amount_cents: computed.total,
        platform_fee_cents: platformFeeCents,
        seller_payout_cents: sellerPayoutCents,
        raw_payload: payload
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      return res.status(502).json({ error: 'Supabase insert failed', details: errText });
    }

    return res.status(200).json({ received: true, order_id: String(orderId) });
  } catch (err) {
    return res.status(500).json({
      error: 'Webhook processing error',
      details: err instanceof Error ? err.message : String(err)
    });
  }
}
