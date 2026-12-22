import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://alixrineconcept.fr",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  let supabase: ReturnType<typeof createClient> | null = null;
  let orderId: string | null = null;

  try {
    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseSecret = Deno.env.get("SUPABASE_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const shippingCentsRaw = Deno.env.get("MR_SHIPPING_PRICE_CENTS");

    if (!stripeKey || !supabaseUrl || !supabaseSecret) {
      console.error("Missing required Edge Function secrets.");
      return json({ error: "Configuration du paiement incomplète côté serveur." }, 500);
    }

    const payload = await req.json();
    const rawItems = payload?.items;
    const requestedFulfillment = payload?.fulfillment_method;
    const fulfillment = requestedFulfillment === "relay" ? "mondial_relay" : requestedFulfillment;
    const relay = payload?.relay_point ?? payload?.relay;

    if (fulfillment !== "pickup" && fulfillment !== "mondial_relay") {
      return json({ error: "Mode de réception invalide." }, 400);
    }

    let shippingCents = 0;
    let customerAddress = "Retrait sur rendez-vous";
    if (fulfillment === "mondial_relay") {
      if (!shippingCentsRaw || !/^\d+$/.test(shippingCentsRaw)) {
        return json({ error: "Le tarif Mondial Relay n'est pas encore configuré côté serveur." }, 503);
      }
      shippingCents = Number(shippingCentsRaw);
      if (!Number.isSafeInteger(shippingCents) || shippingCents < 1) {
        return json({ error: "Le tarif Mondial Relay configuré est invalide." }, 500);
      }
      const pointId = String(relay?.id ?? "").trim();
      const pointName = String(relay?.name ?? "").trim();
      const address = String(relay?.address ?? "").trim();
      const postalCode = String(relay?.postalCode ?? "").trim();
      const city = String(relay?.city ?? "").trim();
      if (!pointId || !pointName || !address || !/^\d{5}$/.test(postalCode) || !city) {
        return json({ error: "Veuillez sélectionner un Point Relais valide." }, 400);
      }
      customerAddress = `Mondial Relay — ${pointName}, ${address}, ${postalCode} ${city} (Point Relais ${pointId})`.slice(0, 500);
    }

    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
      return json({ error: "Le panier est vide ou invalide." }, 400);
    }

    const quantities = new Map<string, number>();
    for (const item of rawItems) {
      const id = String(item?.id ?? "").trim();
      const qty = Number(item?.qty);
      if (!id || !Number.isSafeInteger(qty) || qty < 1 || qty > 99) {
        return json({ error: "Une ligne du panier est invalide." }, 400);
      }
      quantities.set(id, (quantities.get(id) ?? 0) + qty);
    }

    const ids = [...quantities.keys()];
    supabase = createClient(supabaseUrl, supabaseSecret, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: products, error: productsError } = await supabase
      .from("products")
      .select("id,name,price,quantity,sold,promo_price,weight_g")
      .in("id", ids);

    if (productsError) {
      console.error("Product lookup failed:", productsError.message);
      return json({ error: "Impossible de vérifier les produits du panier." }, 500);
    }
    if (!products || products.length !== ids.length) {
      return json({ error: "Un ou plusieurs produits du panier ne sont plus disponibles." }, 409);
    }

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [];
    const orderItems: Array<{ product_id: string; product_name: string; quantity: number; unit_price: number }> = [];
    let productsCents = 0;

    for (const product of products) {
      const qty = quantities.get(String(product.id)) ?? 0;
      const stock = Number(product.quantity ?? 0);
      if (product.sold || stock < qty) {
        return json({ error: `Stock insuffisant pour « ${product.name} ». Actualisez votre panier.` }, 409);
      }
      const regularPrice = Number(product.price);
      const promoPrice = product.promo_price === null || product.promo_price === undefined ? NaN : Number(product.promo_price);
      const unitPrice = Number.isFinite(promoPrice) && promoPrice > 0 && promoPrice < regularPrice ? promoPrice : regularPrice;
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return json({ error: `Prix invalide pour « ${product.name} ».` }, 500);
      }
      const unitAmount = Math.round(unitPrice * 100);
      productsCents += unitAmount * qty;
      lineItems.push({
        quantity: qty,
        price_data: { currency: "eur", unit_amount: unitAmount, product_data: { name: String(product.name).slice(0, 250) } },
      });
      orderItems.push({
        product_id: String(product.id),
        product_name: String(product.name),
        quantity: qty,
        unit_price: unitPrice,
      });
    }

    const totalWeightG = products.reduce((sum, product) => sum + Math.max(0, Number(product.weight_g) || 0) * (quantities.get(String(product.id)) ?? 0), 0) + (fulfillment === "pickup" ? 0 : 200);
    if (fulfillment !== "pickup" && (totalWeightG <= 200 || totalWeightG > 30000)) {
      return json({ error: "Le poids des articles est manquant ou dépasse la limite de transport. Contactez-nous pour cette commande." }, 400);
    }

    const totalCents = productsCents + shippingCents;
    if (totalCents < 50) return json({ error: "Le montant minimum de paiement est de 0,50 €." }, 400);
    if (shippingCents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "eur",
          unit_amount: shippingCents,
          product_data: { name: "Livraison Mondial Relay" },
        },
      });
    }

    orderId = crypto.randomUUID();
    const { error: orderError } = await supabase.from("orders").insert({
      id: orderId,
      customer_name: "À confirmer après paiement",
      customer_email: "À confirmer après paiement",
      customer_address: customerAddress,
      total_amount: (totalCents / 100).toFixed(2),
      status: "pending",
      delivery_method: fulfillment,
      pickup_point_id: fulfillment === "mondial_relay" ? String(relay.id) : null,
      pickup_point_name: fulfillment === "mondial_relay" ? String(relay.name).slice(0, 200) : null,
      pickup_point_address: fulfillment === "mondial_relay" ? String(relay.address).slice(0, 250) : null,
      pickup_point_postal_code: fulfillment === "mondial_relay" ? String(relay.postalCode) : null,
      pickup_point_city: fulfillment === "mondial_relay" ? String(relay.city).slice(0, 100) : null,
      pickup_point_country: fulfillment === "mondial_relay" ? String(relay.country ?? "FR").slice(0, 2) : null,
    });
    if (orderError) {
      console.error("Order insert failed:", orderError.message);
      return json({ error: "Impossible de préparer la commande." }, 500);
    }

    const { error: itemsError } = await supabase.from("order_items").insert(
      orderItems.map((item) => ({ ...item, order_id: orderId })),
    );
    if (itemsError) {
      console.error("Order items insert failed:", itemsError.message);
      await supabase.from("orders").delete().eq("id", orderId);
      return json({ error: "Impossible d'enregistrer les articles de la commande." }, 500);
    }

    const stripe = new Stripe(stripeKey);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      billing_address_collection: "required",
      phone_number_collection: { enabled: true },
      metadata: {
        order_id: orderId,
        fulfillment_method: fulfillment,
        ...(fulfillment === "mondial_relay" ? {
          relay_point_id: String(relay.id),
          relay_point_name: String(relay.name).slice(0, 200),
          relay_postal_code: String(relay.postalCode),
          relay_city: String(relay.city).slice(0, 100),
        } : {}),
      },
      success_url: "https://alixrineconcept.fr/?paiement=succes&session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://alixrineconcept.fr/?paiement=annule",
    });

    const { error: updateError } = await supabase
      .from("orders")
      .update({ stripe_session_id: session.id })
      .eq("id", orderId);
    if (updateError) {
      console.error("Could not save Stripe session ID:", updateError.message);
      await supabase.from("order_items").delete().eq("order_id", orderId);
      await supabase.from("orders").delete().eq("id", orderId);
      await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
      return json({ error: "Impossible de finaliser la préparation de la commande." }, 500);
    }

    return json({ url: session.url, order_id: orderId });
  } catch (error) {
    console.error("Unexpected checkout error:", error);
    if (supabase && orderId) {
      await supabase.from("order_items").delete().eq("order_id", orderId);
      await supabase.from("orders").delete().eq("id", orderId);
    }
    return json({ error: "Une erreur inattendue empêche de préparer le paiement." }, 500);
  }
});
