import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { secrets } from 'base44:runtime';

// Prix, promo et livraison définis uniquement côté serveur
const SHIPPING = 5.86;
const PROMOS = { ZEUHIFIRST: 0.10 };
const MAX_QTY = 20;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function resolveVariant(product, item) {
  const variants = product?.variants || [];
  if (Number.isInteger(item.variantIndex) && variants[item.variantIndex]) {
    return variants[item.variantIndex];
  }
  if (item.gelatoVariantId) {
    return variants.find(v => v.gelatoVariantId === item.gelatoVariantId) || null;
  }
  return variants.length === 1 ? variants[0] : null;
}

function variantPrice(variant) {
  const price = parseFloat(String(variant?.price ?? '').replace(',', '.'));
  return Number.isFinite(price) && price > 0 ? price : null;
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));
    const { sessionId, customerInfo, promoCode } = payload;

    if (!sessionId) {
      return Response.json({ error: 'sessionId requis' }, { status: 400 });
    }

    const mollieKey = secrets.get('MOLLIE_API_KEY');
    if (!mollieKey) {
      return Response.json({ error: 'Clé API Mollie manquante' }, { status: 500 });
    }

    const cartItems = await base44.asServiceRole.entities.CartItem.filter({ sessionId });
    if (!cartItems || cartItems.length === 0) {
      return Response.json({ error: 'Panier vide' }, { status: 400 });
    }

    // Le prix est recalculé depuis le catalogue, jamais depuis le panier du client
    const productIds = [...new Set(cartItems.map(i => i.productId).filter(Boolean))];
    const products = productIds.length
      ? await base44.asServiceRole.entities.Product.filter({ id: { $in: productIds } })
      : [];
    const productById = Object.fromEntries(products.map(p => [p.id, p]));

    const lines = [];
    for (const item of cartItems) {
      const product = productById[item.productId];
      if (!product) {
        return Response.json({ error: 'Produit introuvable dans le catalogue' }, { status: 400 });
      }
      const variant = resolveVariant(product, item);
      const price = variantPrice(variant);
      if (!variant || price === null) {
        return Response.json({ error: `Prix indisponible pour ${product.title}` }, { status: 400 });
      }
      const quantity = Math.max(1, Math.min(Math.floor(Number(item.quantity) || 1), MAX_QTY));
      lines.push({ price, quantity });
    }

    const productTotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
    const discount = PROMOS[String(promoCode || '').trim().toUpperCase()] || 0;
    const total = Math.max(round2(productTotal * (1 - discount) + SHIPPING), 0.01);

    // Redirection construite côté serveur, le client ne choisit pas l'URL de retour
    const appUrl = (req.headers.get('X-Base44-App-Url') || 'https://migrated-from-shopify-3564517e.base44.app').replace(/\/$/, '');

    const paymentPayload = {
      amount: { currency: 'EUR', value: total.toFixed(2) },
      description: `Commande Pancartiviste (${lines.length} article${lines.length > 1 ? 's' : ''})`,
      redirectUrl: `${appUrl}/commande-confirmee`,
      webhookUrl: `${appUrl}/functions/mollieWebhook`,
      metadata: {
        cartSessionId: sessionId,
        promoCode: discount > 0 ? String(promoCode).trim().toUpperCase() : '',
        expectedTotal: total.toFixed(2),
        firstName: customerInfo?.firstName || '',
        lastName: customerInfo?.lastName || '',
        email: customerInfo?.email || '',
        phone: customerInfo?.phone || '',
        shippingLine1: customerInfo?.shippingLine1 || '',
        shippingLine2: customerInfo?.shippingLine2 || '',
        shippingCity: customerInfo?.shippingCity || '',
        shippingPostCode: customerInfo?.shippingPostCode || '',
        shippingCountry: customerInfo?.shippingCountry || 'FR',
      },
    };

    const mollieRes = await fetch('https://api.mollie.com/v2/payments', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${mollieKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(paymentPayload),
      signal: AbortSignal.timeout(15000),
    });

    const data = await mollieRes.json();

    if (!mollieRes.ok) {
      console.error('Mollie error:', JSON.stringify(data).substring(0, 400));
      return Response.json({ error: data?.detail || data?.title || 'Erreur Mollie' }, { status: 502 });
    }

    const checkoutUrl = data?._links?.checkout?.href;
    if (!checkoutUrl) {
      return Response.json({ error: 'Lien de paiement Mollie introuvable' }, { status: 502 });
    }

    return Response.json({ url: checkoutUrl, paymentId: data.id });
  } catch (error) {
    console.error('Checkout error:', error.message);
    return Response.json({ error: error.message }, { status: 500 });
  }
}