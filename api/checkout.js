// api/checkout.js
// Creates a Stripe Checkout Session for a single SKU and returns its hosted URL.
// The storefront POSTs { sku, quantity } and then redirects the buyer to session.url.
import Stripe from 'stripe';
import { getProduct, getDigital, getCustom, isDeliverable, shippingFor, CURRENCY, SHIPPING,
         printShippingFor, PRINT_COUNTRIES, PHYSICAL_SALES } from '../lib/products.js';
import { getPrintOption, getSetPrintOption } from '../lib/printify.js';
import { parsePersonalisation, PERSONALISE_PRICE } from '../lib/personalise.js';
import { PRINT_CLUB } from '../lib/printclub.js';
import { parsePicks, pickPrice, pickMetadata, PICKS } from '../lib/picks.js';
import { isWelcomePromo, applyWelcomePromo, WELCOME_PROMO } from '../lib/promo.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Resolve the site origin so success/cancel/image URLs work in preview AND production.
function baseUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

// EU/UK consumers lose their 14-day withdrawal right on digital content ONLY if they
// expressly asked for immediate delivery and acknowledged losing it. Stating it on the
// Stripe payment page is what makes the waiver on refunds.html real rather than decorative.
// Uses custom_text.submit, which needs no Stripe dashboard configuration. Consent_collection
// .terms_of_service would additionally require a ToS URL set on the account, and a session
// that fails to create is a checkout that does not work.
const INSTANT_DELIVERY_NOTICE = {
  submit: {
    message: 'This is an instant download. By paying you ask for it to be delivered straight away and, if you are in the EU or UK, you accept that this ends your 14-day right to withdraw. Anything wrong with the file and we will still fix it or refund you.',
  },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const sku = String(body.sku || '');
    const quantity = Math.max(1, Math.min(10, parseInt(body.quantity, 10) || 1));

    // --- Made-to-order custom product: brief collected via Stripe custom fields ---
    const custom = getCustom(sku);
    if (custom) {
      const origin = baseUrl(req);
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{
          quantity: 1,
          price_data: {
            currency: CURRENCY,
            unit_amount: custom.price,
            product_data: {
              name: custom.name,
              description: custom.description,
              images: [`${origin}${custom.preview}`],
              metadata: { sku: custom.sku, brand: 'little_poppin', type: 'custom' },
            },
          },
        }],
        custom_fields: custom.fields.map((f) => ({
          key: f.key,
          label: { type: 'custom', custom: f.label.slice(0, 50) },
          type: 'text',
          optional: !!f.optional,
        })),
        success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cancel.html`,
        metadata: { brand: 'little_poppin', sku: custom.sku, type: 'custom' },
      });
      return res.status(200).json({ url: session.url });
    }

    // --- Print Club: a monthly subscription, not a one-off purchase ---
    // subscription_data.metadata is what /api/printclub-send filters on, so it must stay
    // in step with that endpoint. This Stripe account is shared across Wild Hearts brands.
    if (sku === PRINT_CLUB.sku) {
      const origin = baseUrl(req);
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{
          quantity: 1,
          price_data: {
            currency: CURRENCY,
            unit_amount: PRINT_CLUB.price,
            recurring: { interval: PRINT_CLUB.interval },
            product_data: {
              name: PRINT_CLUB.name,
              description: PRINT_CLUB.description,
              images: [`${origin}${PRINT_CLUB.preview}`],
              metadata: { sku: PRINT_CLUB.sku, brand: 'little_poppin', type: 'club' },
            },
          },
        }],
        success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cancel.html`,
        metadata: { brand: 'little_poppin', sku: PRINT_CLUB.sku, type: 'club' },
        subscription_data: { metadata: { brand: 'little_poppin', sku: PRINT_CLUB.sku, type: 'club' } },
      });
      return res.status(200).json({ url: session.url });
    }

    // --- Personalised name print: body { sku (art), personalise: {name, line2, line3} } ---
    // The buyer's text is stored on the session metadata, which is the ONLY source of truth
    // used at render time, /api/download never trusts text from the request that fetches it.
    if (body.personalise) {
      const parsed = parsePersonalisation(body.personalise);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      const art = getDigital(sku);
      if (!art) return res.status(400).json({ error: 'Unknown print' });
      if (art.items) return res.status(400).json({ error: 'Gallery sets cannot be personalised. Please choose a single print.' });
      if (!isDeliverable(art)) return res.status(409).json({ error: 'This print isn’t available yet. Check back soon.' });

      const origin = baseUrl(req);
      const { name, line2, line3 } = parsed.data;
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{
          quantity: 1,
          price_data: {
            currency: CURRENCY,
            unit_amount: PERSONALISE_PRICE,
            product_data: {
              name: `${art.title || art.name}, Personalised for ${name}`,
              description: 'Personalised keepsake print. Instant download, print-ready at 8×10", A4 and 16×20".',
              ...(art.preview ? { images: [art.preview.startsWith('http') ? art.preview : `${origin}${art.preview}`] } : {}),
              metadata: { sku: art.sku, brand: 'little_poppin', type: 'personalised' },
            },
          },
        }],
        success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cancel.html`,
        metadata: {
          brand: 'little_poppin', sku: art.sku, type: 'personalised',
          p_name: name, p_line2: line2, p_line3: line3,
        },
      });
      return res.status(200).json({ url: session.url });
    }

    // --- Pick any 3: body { picks: [print skus] }. One line item, one gated download ---
    // Priced by lib/picks.js so it agrees with the curated sets. The chosen SKUs travel
    // in session metadata (p_items); delivery rebuilds a virtual set from them.
    if (Array.isArray(body.picks)) {
      const parsed = parsePicks(body.picks);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      const items = parsed.items;
      const origin = baseUrl(req);
      const n = items.length;
      const titles = items.map((p) => p.title || p.name).join(', ');
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{
          quantity: 1,
          price_data: {
            currency: CURRENCY,
            unit_amount: pickPrice(n),
            product_data: {
              name: n >= PICKS.minForDeal ? `Pick any ${n}, ${n} digital prints` : `${n} digital print${n === 1 ? '' : 's'}`,
              description: titles.slice(0, 500),
              ...(items[0].preview ? { images: [items[0].preview.startsWith('http') ? items[0].preview : `${origin}${items[0].preview}`] } : {}),
              metadata: { sku: `${PICKS.sku}-${n}`, brand: 'little_poppin', type: 'digital' },
            },
          },
        }],
        custom_text: INSTANT_DELIVERY_NOTICE,
        success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cancel.html`,
        metadata: { brand: 'little_poppin', type: 'digital', instantDeliveryConsent: 'shown', ...pickMetadata(items) },
      });
      return res.status(200).json({ url: session.url });
    }

    // --- Physical print via Printify: body { sku, format, size, country } ---
    // `sku` may be a single print OR a gallery set, in which case all three of its prints
    // are ordered in the chosen format and size as one Printify order.
    if (body.format && body.size) {
      if (!PHYSICAL_SALES) return res.status(410).json({ error: 'Printed copies are no longer available. Every design is still here as an instant download.' });
      const art = getDigital(sku);
      const opt = art?.items
        ? getSetPrintOption(art.items, String(body.format), String(body.size))
        : getPrintOption(sku, String(body.format), String(body.size));
      if (!opt) return res.status(409).json({ error: 'That print option isn’t available yet. Check back soon.' });
      const origin = baseUrl(req);
      // Postage is charged separately by destination. See PRINT_SHIPPING in lib/products.js
      // for why. The buyer picks their country before checkout, so the session is created
      // with the right rate and locked to that country; without a country we fall back to
      // the rest-of-world rate, which never under-charges.
      // The swaddle rule ($9.95, free over $80) must NOT apply here: it was written for
      // parcels Naomi posts herself, and on a framed print it would ship at her expense.
      const band = printShippingFor(body.country);
      const shipTo = PRINT_COUNTRIES.includes(String(body.country || '').toUpperCase())
        ? [String(body.country).toUpperCase()] : PRINT_COUNTRIES;
      // The welcome code (quoted in the signup popup and welcome email) takes 10% off the
      // print itself, never the postage: postage is passed through at cost.
      const promo = body.promo ? String(body.promo) : '';
      if (promo && !isWelcomePromo(promo)) return res.status(400).json({ error: 'That code isn’t one of ours. Check the spelling, or leave it blank.' });
      const printAmount = promo ? applyWelcomePromo(opt.price) : opt.price;
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{
          quantity: 1,
          price_data: {
            currency: CURRENCY,
            unit_amount: printAmount,
            product_data: {
              name: `${art?.title || sku}, ${opt.label}${promo ? ` (${WELCOME_PROMO.code}, ${WELCOME_PROMO.percentOff}% off)` : ''}`,
              ...(art?.preview ? { images: [`${origin}${art.preview}`] } : {}),
              metadata: { sku, brand: 'little_poppin', type: 'print', format: String(body.format), size: String(body.size) },
            },
          },
        }],
        shipping_address_collection: { allowed_countries: shipTo },
        phone_number_collection: { enabled: true },
        shipping_options: [{
          shipping_rate_data: {
            type: 'fixed_amount',
            display_name: band.label,
            fixed_amount: { amount: band.amount, currency: CURRENCY },
            delivery_estimate: { minimum: { unit: 'business_day', value: 5 }, maximum: { unit: 'business_day', value: 12 } },
          },
        }],
        success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cancel.html`,
        metadata: { brand: 'little_poppin', type: 'print', fulfil: 'printify', sku, format: String(body.format), size: String(body.size), country: String(body.country || '').toUpperCase(), isSet: art?.items ? '1' : '', ...(promo ? { promo: WELCOME_PROMO.code } : {}) },
      });
      return res.status(200).json({ url: session.url });
    }

    // --- Digital download: no shipping/phone; delivered as a gated link after payment ---
    const digital = getDigital(sku);
    if (digital) {
      // Safety: never take money for a print (or set) whose high-res file(s) aren't hosted yet.
      if (!isDeliverable(digital)) return res.status(409).json({ error: 'This print isn’t available for download yet. Check back soon.' });
      const origin = baseUrl(req);
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [
          digital.stripePriceId
            // Use the Stripe Product/Price if this print has been loaded onto Stripe...
            ? { price: digital.stripePriceId, quantity: 1 }
            // ...otherwise build the price inline (absolute image URL required by Stripe).
            : {
                quantity: 1,
                price_data: {
                  currency: CURRENCY,
                  unit_amount: digital.price,
                  product_data: {
                    name: digital.name,
                    description: digital.description,
                    ...(digital.preview ? { images: [digital.preview.startsWith('http') ? digital.preview : `${origin}${digital.preview}`] } : {}),
                    metadata: { sku: digital.sku, brand: 'little_poppin', type: 'digital' },
                  },
                },
              },
        ],
        custom_text: INSTANT_DELIVERY_NOTICE,
        success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cancel.html`,
        metadata: { brand: 'little_poppin', sku: digital.sku, type: 'digital', instantDeliveryConsent: 'shown' },
      });
      return res.status(200).json({ url: session.url });
    }

    const product = getProduct(sku);
    if (!product) return res.status(400).json({ error: 'Unknown product' });
    if (!PHYSICAL_SALES) return res.status(410).json({ error: 'This product is no longer available.' });
    if (product.stock <= 0) return res.status(409).json({ error: 'Sold out' });

    const origin = baseUrl(req);
    const subtotal = product.price * quantity;
    const shipAmount = shippingFor(subtotal);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        quantity,
        price_data: {
          currency: CURRENCY,
          unit_amount: product.price,
          product_data: {
            name: product.name,
            description: product.description,
            images: [`${origin}${product.image}`],
            metadata: { sku: product.sku, brand: 'little_poppin' },
          },
        },
      }],
      shipping_address_collection: { allowed_countries: SHIPPING.allowedCountries },
      phone_number_collection: { enabled: true },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          display_name: shipAmount === 0 ? 'Free shipping' : 'Standard shipping (Australia)',
          fixed_amount: { amount: shipAmount, currency: CURRENCY },
          delivery_estimate: {
            minimum: { unit: 'business_day', value: 3 },
            maximum: { unit: 'business_day', value: 7 },
          },
        },
      }],
      success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/cancel.html`,
      metadata: { brand: 'little_poppin', sku: product.sku, quantity: String(quantity) },
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('checkout error:', err);
    return res.status(500).json({ error: 'Could not start checkout' });
  }
}
