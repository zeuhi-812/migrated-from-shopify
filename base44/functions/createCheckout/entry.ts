import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { secrets } from 'base44:runtime';

const DEFAULT_SHIPPING = 5.86;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));
    const { sessionId, successUrl, customerInfo, promoCode, discountedTotal, shippingCost } = payload;

    if (!sessionId) {
      return Response.json({ error: 'sessionId requis' }, { status: 400 });
    }

    const mollieKey = secrets.get('MOLLIE_API_KEY');
    if (!mollieKey) {
      return Response.json({ error: 'Clé API Mollie manquante' }, { status: 500 });
    }

    const items = await base44.asServiceRole.entities.CartItem.filter({ sessionId });
    if (!items || items.length === 0) {
      return Response.json({ error: 'Panier vide' }, { status: 400 });
    }

    const productTotal = items.reduce((sum, i) => sum + (i.price || 0) * (i.quantity || 1), 0);
    const ratio = discountedTotal && productTotal > 0
      ? Math.min(discountedTotal / productTotal, 1)
      : 1;
    const shipping = Number(shippingCost) >= 0 ? Number(shippingCost) : DEFAULT_SHIPPING;
    const total = Math.max(Math.round((productTotal * ratio + shipping) * 100) / 100, 0.01);

    const appUrl = (req.headers.get('X-Base44-App-Url') || 'https://migrated-from-shopify-3564517e.base44.app').replace(/\/$/, '');

    const paymentPayload = {
      amount: { currency: 'EUR', value: total.toFixed(2) },
      description: `Commande Pancartiviste (${items.length} article${items.length > 1 ? 's' : ''})`,
      redirectUrl: successUrl || `${appUrl}/commande-confirmee`,
      webhookUrl: `${appUrl}/functions/mollieWebhook`,
      metadata: {
        cartSessionId: sessionId,
        promoCode: promoCode || '',
        firstName: customerInfo?.firstName || '',
        lastName: customerInfo?.lastName || '',
        email: customerInfo?.email || '',
        phone: customerInfo?.phone || '',
        shippingLine1: customerInfo?.shippingLine1 || '',
        shippingLine2: customerInfo?.shippingLine2 || '',
        shippingCity: customerInfo?.shippingCity || '',
        shippingPostCode: customerInfo?.shippingPostCode || '',
        shippingCountry: customerInfo?.shippingCountry || 'FR',
        shippingCost: String(shipping),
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