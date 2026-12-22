import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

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

async function getPayPalAccessToken(clientId: string, clientSecret: string) {
  const credentials = btoa(`${clientId}:${clientSecret}`);
  const response = await fetch("https://api-m.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: {
      "Authorization": `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) {
    console.error("PayPal OAuth failed:", data);
    throw new Error("Impossible de se connecter à PayPal Live.");
  }
  return data.access_token as string;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  let supabase: ReturnType<typeof createClient> | null = null;
  let orderId: string | null = null;

  try {
    const clientId = Deno.env.get("PAYPAL_CLIENT_ID");
    const clientSecret = Deno.env.get("PAYPAL_CLIENT_SECRET");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseSecret = Deno.env.get("SUPABASE_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const shippingCentsRaw = Deno.env.get("MR_SHIPPING_PRICE_CENTS");

    if (!clientId || !clientSecret || !supabaseUrl || !supabaseSecret) {
      console.error("Missing PayPal Live or Supabase secrets.");
      return json({ error: "Configuration PayPal Live incomplète côté serveur." }, 500);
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
        return json({ error: "Le tarif Mondial Relay n'est pas configuré côté serveur." }, 503);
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
      productsCents += Math.round(unitPrice * 100) * qty;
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

    orderId = crypto.randomUUID();
    const { error: orderError } = await supabase.from("orders").insert({
      id: orderId,
      customer_name: "À confirmer après paiement",
      customer_email: "À confirmer après paiement",
      customer_address: customerAddress,
      total_amount: (totalCents / 100).toFixed(2),
      status: "pending",
      delivery_method: fulfillment,
      payment_method: "paypal",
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

    const accessToken = await getPayPalAccessToken(clientId, clientSecret);
    const paypalResponse = await fetch("https://api-m.paypal.com/v2/checkout/orders", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": orderId,
      },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{
          reference_id: orderId,
          custom_id: orderId,
          amount: { currency_code: "EUR", value: (totalCents / 100).toFixed(2) },
          description: "Commande ALIXRINE CONCEPT",
        }],
        application_context: {
          brand_name: "ALIXRINE CONCEPT",
          user_action: "PAY_NOW",
          return_url: `https://alixrineconcept.fr/?paiement=paypal-retour&order_id=${orderId}`,
          cancel_url: "https://alixrineconcept.fr/?paiement=annule",
        },
      }),
    });
    const paypalOrder = await paypalResponse.json();
    if (!paypalResponse.ok || !paypalOrder.id) {
      console.error("PayPal create order failed:", paypalOrder);
      throw new Error("PayPal n'a pas pu créer la demande de paiement.");
    }

    const approvalUrl = paypalOrder.links?.find((link: { rel: string; href: string }) => link.rel === "approve")?.href;
    if (!approvalUrl) throw new Error("PayPal n'a pas fourni le lien de validation.");

    const { error: updateError } = await supabase
      .from("orders")
      .update({ paypal_order_id: paypalOrder.id })
      .eq("id", orderId);
    if (updateError) {
      console.error("Could not save PayPal order ID:", updateError.message);
      throw new Error("Impossible d'enregistrer la référence PayPal.");
    }

    return json({ url: approvalUrl, order_id: orderId });
  } catch (error) {
    console.error("Unexpected PayPal checkout error:", error);
    if (supabase && orderId) {
      await supabase.from("order_items").delete().eq("order_id", orderId);
      await supabase.from("orders").delete().eq("id", orderId);
    }
    return json({ error: error instanceof Error ? error.message : "Une erreur inattendue empêche de préparer PayPal." }, 500);
  }
});
