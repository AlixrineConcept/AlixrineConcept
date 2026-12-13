import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const stripeCryptoProvider = Stripe.createSubtleCryptoProvider();

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return json({ error: "Méthode non autorisée." }, 405);
  }

  const signature = req.headers.get("stripe-signature");
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey =
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SUPABASE_SECRET_KEY");

  if (!signature || !webhookSecret || !stripeKey || !supabaseUrl || !serviceKey) {
    console.error("Webhook configuration is incomplete.");
    return json({ error: "Configuration webhook incomplète." }, 500);
  }

  // Verify Stripe's signature against the exact raw request body.
  const rawBody = await req.text();
  let event: Stripe.Event;

  try {
    const stripe = new Stripe(stripeKey);
    event = await stripe.webhooks.constructEventAsync(
      rawBody,
      signature,
      webhookSecret,
      undefined,
      stripeCryptoProvider,
    );
  } catch (error) {
    console.error("Stripe signature verification failed:", error);
    return json({ error: "Signature Stripe invalide." }, 400);
  }

  // Only fulfill Checkout payments that Stripe confirms as paid.
  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded"
  ) {
    return json({ received: true, ignored: true });
  }

  const session = event.data.object as Stripe.Checkout.Session;
  if (session.payment_status !== "paid") {
    return json({ received: true, payment_pending: true });
  }

  const orderId = session.metadata?.order_id;
  if (!orderId) {
    console.error("Paid Checkout Session has no order_id metadata:", session.id);
    return json({ error: "Identifiant de commande manquant." }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Mark the order paid first. The SQL RPC below is independently idempotent:
  // Stripe retries cannot decrement stock twice.
  const customerName =
    session.customer_details?.name ??
    session.shipping_details?.name ??
    "Client";
  const customerEmail =
    session.customer_details?.email ??
    session.customer_email ??
    "";

  const { error: orderError } = await supabase
    .from("orders")
    .update({
      status: "paid",
      customer_name: customerName,
      customer_email: customerEmail,
    })
    .eq("id", orderId);

  if (orderError) {
    console.error("Could not mark order as paid:", orderError.message);
    return json({ error: "Impossible de mettre la commande à jour." }, 500);
  }

  const { data: fulfillment, error: fulfillmentError } = await supabase.rpc(
    "fulfill_paid_order",
    { p_order_id: orderId },
  );

  if (fulfillmentError) {
    console.error("Stock fulfillment failed:", {
      orderId,
      message: fulfillmentError.message,
    });
    // Return 500 so Stripe retries. The SQL function prevents double deduction.
    return json({ error: "Paiement reçu, mais mise à jour du stock à réessayer." }, 500);
  }

  console.log("Commande payée et stock traité :", orderId, fulfillment);
  return json({ received: true, order_id: orderId, fulfillment });
});
