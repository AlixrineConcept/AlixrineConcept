import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://alixrineconcept.fr",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};


function shippingPriceCents(method: string, weightG: number): number {
  const nextYearRates = Date.now() >= Date.UTC(2027, 0, 1);
  const bands = method === "mondial_relay"
    ? [[500,410],[1000,451],[2000,632],[4000,671],[10000,1336],[25000,2096],[30000,2399]]
    : method === "colissimo_home"
    ? (nextYearRates
      ? [[250,579],[500,799],[750,979],[1000,1009],[2000,1179],[5000,1829],[10000,2669],[15000,3379],[30000,4179]]
      : [[250,549],[500,759],[750,929],[1000,959],[2000,1119],[5000,1739],[10000,2529],[15000,3199],[30000,3959]])
    : (nextYearRates
      ? [[250,509],[500,729],[750,909],[1000,939],[2000,1109],[5000,1759]]
      : [[250,479],[500,689],[750,859],[1000,889],[2000,1049],[5000,1669]]);
  const band = bands.find(([limit]) => weightG <= limit);
  return band ? band[1] : -1;
}
function clean(value: unknown, max = 250): string {
  return String(value ?? "").trim().slice(0, max);
}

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
    const customer = payload?.customer ?? {};
    const customerName = clean(customer.name, 200);
    const customerEmail = clean(customer.email, 250).toLowerCase();
    if (!customerName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return json({ error: "Veuillez renseigner votre nom et une adresse e-mail valide." }, 400);
    }
    if (!["pickup","mondial_relay","colissimo_home","colissimo_pickup"].includes(fulfillment)) {
      return json({ error: "Mode de réception invalide." }, 400);
    }
    let customerAddress = "Retrait sur rendez-vous";
    if (fulfillment === "mondial_relay") {
      const pointId = clean(relay?.id, 100);
      const pointName = clean(relay?.name, 200);
      const address = clean(relay?.address, 250);
      const postalCode = clean(relay?.postalCode, 5);
      const city = clean(relay?.city, 100);
      if (!pointId || !pointName || !address || !/^\d{5}$/.test(postalCode) || !city) {
        return json({ error: "Veuillez sélectionner un Point Relais valide." }, 400);
      }
      customerAddress = `Mondial Relay — ${pointName}, ${address}, ${postalCode} ${city} (Point Relais ${pointId})`.slice(0, 500);
    } else if (fulfillment === "colissimo_home") {
      const address = clean(customer.address, 250);
      const postalCode = clean(customer.postalCode, 5);
      const city = clean(customer.city, 100);
      if (!address || !/^\d{5}$/.test(postalCode) || !city) {
        return json({ error: "Veuillez renseigner votre adresse complète pour Colissimo à domicile." }, 400);
      }
      customerAddress = `Colissimo domicile — ${address}, ${postalCode} ${city}, France`.slice(0, 500);
    } else if (fulfillment === "colissimo_pickup") {
      const pointName = clean(customer.pickupName, 200);
      const address = clean(customer.pickupAddress, 250);
      const postalCode = clean(customer.pickupPostalCode, 5);
      const city = clean(customer.pickupCity, 100);
      if (!pointName || !address || !/^\d{5}$/.test(postalCode) || !city) {
        return json({ error: "Veuillez renseigner le nom et l'adresse complète de votre point Pickup Colissimo." }, 400);
      }
      customerAddress = `Colissimo Pickup — ${pointName}, ${address}, ${postalCode} ${city}`.slice(0, 500);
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

    const missingWeight = products.some((product) => {
      const qty = quantities.get(String(product.id)) ?? 0;
      return qty > 0 && (!Number.isFinite(Number(product.weight_g)) || Number(product.weight_g) <= 0);
    });
    const totalWeightG = products.reduce((sum, product) => sum + Math.max(0, Number(product.weight_g) || 0) * (quantities.get(String(product.id)) ?? 0), 0) + (fulfillment === "pickup" ? 0 : 200);
    let shippingCents = 0;
    if (fulfillment !== "pickup") {
      if (missingWeight) return json({ error: "Le poids de chaque article doit être renseigné avant une livraison." }, 400);
      if (totalWeightG > 30000) return json({ error: "Le poids dépasse la limite de transport de 30 kg." }, 400);
      if (fulfillment === "mondial_relay" && totalWeightG > 30000) return json({ error: "Mondial Relay est limité à 30 kg en Point Relais." }, 400);
      if (fulfillment === "colissimo_pickup" && totalWeightG > 5000) return json({ error: "Colissimo en point Pickup est disponible jusqu'à 5 kg." }, 400);
      if (fulfillment === "mondial_relay" && totalWeightG > 25000 && String(relay?.type ?? "").toLowerCase().includes("locker")) {
        return json({ error: "Les Lockers Mondial Relay sont limités à 25 kg. Choisissez un Point Relais." }, 400);
      }
      shippingCents = shippingPriceCents(fulfillment, totalWeightG);
      if (shippingCents < 0) return json({ error: "Aucun tarif disponible pour ce poids. Contactez-nous pour organiser la livraison." }, 400);
    }

    const totalCents = productsCents + shippingCents;
    if (totalCents < 50) return json({ error: "Le montant minimum de paiement est de 0,50 €." }, 400);
    if (shippingCents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "eur",
          unit_amount: shippingCents,
          product_data: { name: fulfillment === "mondial_relay" ? "Livraison Mondial Relay" : fulfillment === "colissimo_home" ? "Colissimo à domicile" : "Colissimo en point Pickup" },
        },
      });
    }

    orderId = crypto.randomUUID();
    const { error: orderError } = await supabase.from("orders").insert({
      id: orderId,
      customer_name: customerName,
      customer_email: customerEmail,
      customer_address: customerAddress,
      total_amount: (totalCents / 100).toFixed(2),
      status: "pending",
      delivery_method: fulfillment,
      pickup_point_id: fulfillment === "mondial_relay" ? String(relay.id) : null,
      pickup_point_name: fulfillment === "mondial_relay" ? clean(relay.name, 200) : fulfillment === "colissimo_pickup" ? clean(customer.pickupName, 200) : null,
      pickup_point_address: fulfillment === "mondial_relay" ? clean(relay.address, 250) : fulfillment === "colissimo_pickup" ? clean(customer.pickupAddress, 250) : null,
      pickup_point_postal_code: fulfillment === "mondial_relay" ? clean(relay.postalCode, 5) : fulfillment === "colissimo_pickup" ? clean(customer.pickupPostalCode, 5) : null,
      pickup_point_city: fulfillment === "mondial_relay" ? clean(relay.city, 100) : fulfillment === "colissimo_pickup" ? clean(customer.pickupCity, 100) : null,
      pickup_point_country: fulfillment === "mondial_relay" ? String(relay.country ?? "FR").slice(0, 2) : fulfillment === "colissimo_pickup" ? "FR" : null,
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
      customer_email: customerEmail,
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
