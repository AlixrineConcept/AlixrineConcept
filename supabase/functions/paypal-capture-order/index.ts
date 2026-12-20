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
  const response = await fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: {
      "Authorization": "Basic " + btoa(clientId + ":" + clientSecret),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) {
    console.error("PayPal OAuth failed:", data);
    throw new Error("Connexion à PayPal Sandbox impossible.");
  }
  return data.access_token as string;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  try {
    const clientId = Deno.env.get("PAYPAL_SANDBOX_CLIENT_ID");
    const clientSecret = Deno.env.get("PAYPAL_SANDBOX_CLIENT_SECRET");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseSecret = Deno.env.get("SUPABASE_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!clientId || !clientSecret || !supabaseUrl || !supabaseSecret) {
      return json({ error: "Configuration PayPal Sandbox incomplète côté serveur." }, 500);
    }

    const payload = await req.json();
    const orderId = String(payload?.order_id ?? "").trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
      return json({ error: "Référence de commande invalide." }, 400);
    }

    const supabase = createClient(supabaseUrl, supabaseSecret, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("id,total_amount,status,payment_method,paypal_order_id")
      .eq("id", orderId)
      .eq("payment_method", "paypal")
      .maybeSingle();

    if (orderError || !order || !order.paypal_order_id) {
      return json({ error: "Commande PayPal introuvable." }, 404);
    }
    if (order.status === "paid") {
      const { data: fulfillment, error: fulfillmentError } = await supabase.rpc(
        "fulfill_paid_order",
        { p_order_id: order.id },
      );
      if (fulfillmentError) {
        console.error("Stock fulfillment retry failed:", fulfillmentError.message);
        return json({ error: "Paiement confirmé, mais la mise à jour du stock doit être relancée." }, 500);
      }
      return json({ success: true, already_paid: true, fulfillment });
    }

    const accessToken = await getPayPalAccessToken(clientId, clientSecret);
    const captureResponse = await fetch(
      `https://api-m.sandbox.paypal.com/v2/checkout/orders/${encodeURIComponent(order.paypal_order_id)}/capture`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "PayPal-Request-Id": `capture-${order.id}`,
        },
      },
    );
    const captureData = await captureResponse.json();

    if (!captureResponse.ok || captureData.status !== "COMPLETED") {
      console.error("PayPal capture not completed:", captureData);
      return json({ error: "PayPal n'a pas confirmé le paiement. Aucun stock n'a été déduit." }, 402);
    }

    const purchaseUnit = captureData.purchase_units?.[0];
    const capture = purchaseUnit?.payments?.captures?.[0];
    const paidAmount = Number(capture?.amount?.value);
    const expectedAmount = Number(order.total_amount);
    const customId = purchaseUnit?.custom_id ?? purchaseUnit?.reference_id;
    if (
      !capture?.id ||
      capture?.status !== "COMPLETED" ||
      capture?.amount?.currency_code !== "EUR" ||
      !Number.isFinite(paidAmount) ||
      Math.abs(paidAmount - expectedAmount) > 0.001 ||
      customId !== order.id
    ) {
      console.error("PayPal capture validation failed:", captureData);
      return json({ error: "Les informations du paiement PayPal ne correspondent pas à la commande." }, 409);
    }

    const payerName = [captureData.payer?.name?.given_name, captureData.payer?.name?.surname]
      .filter(Boolean).join(" ").slice(0, 200);
    const payerEmail = String(captureData.payer?.email_address ?? "").slice(0, 250);

    const { error: updateError } = await supabase
      .from("orders")
      .update({
        status: "paid",
        paypal_capture_id: String(capture.id),
        ...(payerName ? { customer_name: payerName } : {}),
        ...(payerEmail ? { customer_email: payerEmail } : {}),
      })
      .eq("id", order.id)
      .eq("status", "pending");

    if (updateError) {
      console.error("Could not mark PayPal order paid:", updateError.message);
      return json({ error: "Paiement confirmé par PayPal, mais la commande doit être vérifiée." }, 500);
    }

    const { data: fulfillment, error: fulfillmentError } = await supabase.rpc(
      "fulfill_paid_order",
      { p_order_id: order.id },
    );
    if (fulfillmentError) {
      console.error("Stock fulfillment failed after PayPal payment:", fulfillmentError.message);
      return json({ error: "Paiement confirmé, mais la mise à jour du stock doit être relancée." }, 500);
    }

    return json({ success: true, order_id: order.id, capture_id: capture.id, fulfillment });
  } catch (error) {
    console.error("Unexpected PayPal capture error:", error);
    return json({ error: "Une erreur inattendue empêche de confirmer le paiement." }, 500);
  }
});
