// api/pay-chariow.js
function computeSplitCents(amountCents) {
  const total = Math.max(0, Math.round(Number(amountCents) || 0));
  const platformFeeCents = Math.round(total * 0.1);
  const sellerPayoutCents = total - platformFeeCents;
  return { total, platformFeeCents, sellerPayoutCents };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Méthode non autorisée' });
  }

  const apiKey = process.env.CHARIOW_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'CHARIOW_API_KEY manquante sur Vercel' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (_) {
      return res.status(400).json({ error: 'Corps JSON invalide' });
    }
  }

  const {
    orderId,
    title,
    amountCents,
    currency = 'USD',
    customerEmail,
    customerName,
    sellerName,
    returnUrl,
    cancelUrl
  } = body || {};

  const normalizedCents = Math.round(Number(amountCents) || 0);
  if (!orderId || !title || normalizedCents <= 0) {
    return res.status(400).json({ error: 'Données de commande incomplètes' });
  }

  const split = computeSplitCents(normalizedCents);
  const checkoutUrl =
    process.env.CHARIOW_CHECKOUT_URL || 'https://api.chariow.com/v1/checkouts';

  try {
    const response = await fetch(checkoutUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        reference: String(orderId),
        name: String(title),
        amount: normalizedCents / 100,
        currency: String(currency || 'USD').toUpperCase(),
        customer: {
          email: customerEmail || 'client@hubtech.local',
          name: customerName || 'Client Hubtech'
        },
        return_url: returnUrl || 'https://hubtech-world-market-63.vercel.app/?payment=success',
        cancel_url: cancelUrl || 'https://hubtech-world-market-63.vercel.app/?payment=cancel',
        metadata: {
          order_id: String(orderId),
          seller_name: String(sellerName || 'Vendeur'),
          platform_fee_cents: split.platformFeeCents,
          seller_payout_cents: split.sellerPayoutCents
        }
      })
    });

    const rawText = await response.text();
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch (_) {
      data = { raw: rawText };
    }

    if (!response.ok) {
      return res.status(response.status).json({
        error: data?.message || data?.error || 'Erreur Chariow',
        detail: rawText.slice(0, 300)
      });
    }

    const checkoutLink =
      data?.checkout_url ||
      data?.payment_url ||
      data?.url ||
      data?.data?.checkout_url ||
      data?.data?.url ||
      '';

    if (!checkoutLink) {
      return res.status(502).json({
        error: 'Lien de paiement absent dans la réponse Chariow'
      });
    }

    return res.status(200).json({
      checkout_url: checkoutLink,
      split
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Erreur réseau vers Chariow'
    });
  }
}
