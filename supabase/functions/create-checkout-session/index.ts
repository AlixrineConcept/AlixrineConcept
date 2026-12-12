// Supabase Edge Function: create-checkout-session
// Required Supabase secrets:
//   STRIPE_SECRET_KEY
//   SUPABASE_URL (usually already available in Edge Functions)
//   SUPABASE_SERVICE_ROLE_KEY
//
// This function validates product IDs, prices and stock server-side.
// Shipping fees are intentionally not included yet; they must be configured
// once the delivery method/price is decided.

import Stripe from "npm:stripe@17.7.0";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  httpClient: Stripe.createFetchHttpClient(),
});
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const allowedOrigins = new Set([
  "https://alixrineconcept.fr",
  "https://www.alixrineconcept.fr",
]);

const corsHeaders = {
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const headers = {
    ...corsHeaders,
    ...(allowedOrigins.has(origin) ? { "Access-Control-Allow-Origin": origin } : {}),
    "Content-Type": "application/json",
  };

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Méthode non autorisée." }), {
      status: 405, headers,
    });
  }
  if (!allowedOrigins.has(origin)) {
    return new Response(JSON.stringify({ error: "Origine non autorisée." }), {
      status: 403, headers,
    });
  }

  try {
    const body = await req.json();
    if (!Array.isArray(body?.items) || body.items.length < 1 || body.items.length > 50) {
      return new Response(JSON.stringify({ error: "Panier invalide." }), {
        status: 400, headers,
      });
    }

    const quantities = new Map<string, number>();
    for (const item of body.items) {
      const id = typeof item?.id === "string" ? item.id : "";
      const quantity = Number(item?.quantity);
      if (!id || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        return new Response(JSON.stringify({ error: "Article ou quantité invalide." }), {
          status: 400, headers,
        });
      }
      quantities.set(id, (quantities.get(id) ?? 0) + quantity);
    }

    const ids = [...quantities.keys()];
    const { data: products, error } = await supabase
      .from("products")
      .select("id,name,description,price,quantity,sold,promo_price")
      .in("id", ids);

    if (error) throw error;
    if (!products || products.length !== ids.length) {
      return new Response(JSON.stringify({ error: "Un produit du panier est introuvable." }), {
        status: 400, headers,
      });
    }

    const line_items: Stripe.Checkout.SessionCreateParams.LineItem[] = [];
    for (const product of products) {
      const quantity = quantities.get(String(product.id))!;
      if (product.sold === true || Number(product.quantity) < quantity) {
        return new Response(JSON.stringify({
          error: `Stock insuffisant pour « ${product.name} ».`,
        }), { status: 409, headers });
      }

      const regularPrice = Number(product.price);
      const promoPrice = product.promo_price == null ? NaN : Number(product.promo_price);
      const finalPrice = Number.isFinite(promoPrice) && promoPrice > 0 && promoPrice < regularPrice
        ? promoPrice
        : regularPrice;
      if (!Number.isFinite(finalPrice) || finalPrice <= 0) {
        return new Response(JSON.stringify({ error: "Prix invalide pour un produit." }), {
          status: 400, headers,
        });
      }

      line_items.push({
        quantity,
        price_data: {
          currency: "eur",
          unit_amount: Math.round(finalPrice * 100),
          product_data: {
            name: String(product.name).slice(0, 250),
            ...(product.description
              ? { description: String(product.description).slice(0, 500) }
              : {}),
          },
        },
      });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items,
      success_url: "https://alixrineconcept.fr/?paiement=succes&session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://alixrineconcept.fr/?paiement=annule",
      billing_address_collection: "required",
      phone_number_collection: { enabled: true },
      metadata: {
        product_ids: ids.join(",").slice(0, 500),
      },
    });

    return new Response(JSON.stringify({ url: session.url }), { status: 200, headers });
  } catch (error) {
    console.error("create-checkout-session error:", error);
    return new Response(JSON.stringify({ error: "Impossible de préparer le paiement." }), {
      status: 500, headers,
    });
  }
});
