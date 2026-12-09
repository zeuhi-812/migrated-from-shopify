import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { secrets } from 'base44:runtime';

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

    // Le montant encaissé doit correspondre au montant calculé côté serveur
    if (!meta.expectedTotal || payment.amount?.value !== meta.expectedTotal) {
      console.error('Amount mismatch:', payment.amount?.value, 'expected:', meta.expectedTotal);
      return Response.json({ received: true, amountMismatch: true });
    }

    const cartSessionId = meta.cartSessionId;
    if (!cartSessionId) {
      return Response.json({ received: true });
    }

    const cartItems = await base44.asServiceRole.entities.CartItem.filter({ sessionId: cartSessionId });
    if (cartItems.length === 0) {
      return Response.json({ received: true, alreadyProcessed: true });
    }

    // Les articles sont résolus depuis le catalogue, pas depuis les champs du panier
    const productIds = [...new Set(cartItems.map(i => i.productId).filter(Boolean))];
    const products = productIds.length
      ? await base44.asServiceRole.entities.Product.filter({ id: { $in: productIds } })
      : [];
    const productById = Object.fromEntries(products.map(p => [p.id, p]));

    const gelatoApiKey = secrets.get('PANCARTVISTE_API_KEY');
    const customerName = `${meta.firstName || ''} ${meta.lastName || ''}`.trim() || 'Client';
    const customerEmail = meta.email || payment.billingAddress?.email || '';

    const orderItems = [];
    const summaryLines = [];
    for (const item of cartItems) {
      const product = productById[item.productId];
      if (!product) continue;
      const variant = resolveVariant(product, item);
      if (!variant) continue;
      const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1));
      const price = parseFloat(String(variant.price ?? '').replace(',', '.')) || 0;
      if (variant.gelatoVariantId) {
        orderItems.push({ itemReferenceId: item.id, productUid: variant.gelatoVariantId, quantity });
      }
      summaryLines.push(`- ${product.title}${variant.title ? ` (${variant.title})` : ''} ×${quantity} — ${(price * quantity).toFixed(2).replace('.', ',')}€`);
    }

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
${summaryLines.join('\n') || 'Non disponible'}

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