import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { secrets } from 'base44:runtime';

export default async function (req) {
  try {
    const body = await req.text();
    const paymentId = new URLSearchParams(body).get('id');
    if (!paymentId) {
      return Response.json({ error: 'id manquant' }, { status: 400 });
    }

    const mollieKey = secrets.get('MOLLIE_API_KEY');
    if (!mollieKey) {
      return Response.json({ error: 'Clé API Mollie manquante' }, { status: 500 });
    }

    // Vérification : on interroge Mollie directement, le paiement doit exister et être payé
    const payRes = await fetch(`https://api.mollie.com/v2/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${mollieKey}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!payRes.ok) {
      return Response.json({ received: true, ignored: true });
    }

    const payment = await payRes.json();
    if (payment.status !== 'paid') {
      return Response.json({ received: true, status: payment.status });
    }

    const base44 = createClientFromRequest(req);
    const meta = payment.metadata || {};
    const cartSessionId = meta.cartSessionId;
    if (!cartSessionId) {
      return Response.json({ received: true });
    }

    const cartItems = await base44.asServiceRole.entities.CartItem.filter({ sessionId: cartSessionId });
    if (cartItems.length === 0) {
      return Response.json({ received: true, alreadyProcessed: true });
    }

    const gelatoApiKey = secrets.get('PANCARTVISTE_API_KEY');
    const customerName = `${meta.firstName || ''} ${meta.lastName || ''}`.trim() || 'Client';
    const customerEmail = meta.email || payment.billingAddress?.email || '';

    const orderItems = cartItems
      .filter(i => i.gelatoVariantId)
      .map(i => ({
        itemReferenceId: i.id,
        productUid: i.gelatoVariantId,
        quantity: i.quantity || 1,
      }));

    let gelatoStatus = orderItems.length > 0 ? '⚠ à vérifier' : '⚠ aucun produit Gelato';

    if (gelatoApiKey && orderItems.length > 0) {
      const gelatoOrder = {
        orderReferenceId: payment.id,
        customerReferenceId: customerEmail || payment.id,
        currency: 'EUR',
        items: orderItems,
        shippingAddress: {
          firstName: meta.firstName || customerName,
          lastName: meta.lastName || '',
          addressLine1: meta.shippingLine1 || '',
          addressLine2: meta.shippingLine2 || '',
          city: meta.shippingCity || '',
          postCode: meta.shippingPostCode || '',
          country: meta.shippingCountry || 'FR',
          email: customerEmail,
        },
      };

      try {
        const gelatoRes = await fetch('https://order.gelatoapis.com/v4/orders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-KEY': gelatoApiKey,
          },
          body: JSON.stringify(gelatoOrder),
          signal: AbortSignal.timeout(20000),
        });
        const gelatoData = await gelatoRes.json();
        console.log('Gelato order:', JSON.stringify(gelatoData).substring(0, 500));
        gelatoStatus = gelatoRes.ok ? '✓ transmise' : '⚠ échec transmission';
      } catch (gelatoErr) {
        console.error('Gelato error:', gelatoErr.message);
        gelatoStatus = '⚠ échec transmission';
      }
    }

    const cartSummary = cartItems
      .map(i => `- ${i.title}${i.variantTitle ? ` (${i.variantTitle})` : ''} ×${i.quantity} — ${(i.price * (i.quantity || 1)).toFixed(2).replace('.', ',')}€`)
      .join('\n');

    await Promise.allSettled(cartItems.map(i => base44.asServiceRole.entities.CartItem.delete(i.id)));

    const orderTotal = payment.amount?.value || 'N/A';
    const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
    const emailBody = `Nouvelle commande Pancartiviste ! 🚀

Date : ${now}
Client : ${customerName}
Email : ${customerEmail}
Montant : ${orderTotal} € EUR

Adresse de livraison :
${[
      meta.shippingLine1 || '',
      meta.shippingLine2 || '',
      `${meta.shippingPostCode || ''} ${meta.shippingCity || ''}`.trim(),
      meta.shippingCountry || 'FR',
    ].filter(Boolean).join('\n')}

Produits commandés :
${cartSummary || 'Non disponible'}

Commande Gelato : ${gelatoStatus}
ID Mollie : ${payment.id}`;

    try {
      await base44.asServiceRole.integrations.Core.SendEmail({
        to: 'zeuhi@pancartiviste.com',
        subject: `🛒 Nouvelle commande — ${customerName} (${orderTotal}€)`,
        body: emailBody,
        from_name: 'Pancartiviste Shop',
      });
    } catch (emailErr) {
      console.error('Failed to send order notification:', emailErr.message);
    }

    return Response.json({ received: true });
  } catch (error) {
    console.error('Webhook error:', error.message);
    return Response.json({ error: error.message }, { status: 500 });
  }
}