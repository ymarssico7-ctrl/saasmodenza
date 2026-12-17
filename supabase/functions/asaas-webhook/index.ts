/**
 * asaas-webhook/index.ts
 * Edge Function — Vestui Pay
 *
 * Recebe notificações do Asaas quando um pagamento é confirmado, estornado, etc.
 * URL deste endpoint deve ser registrada no painel da Asaas em:
 *   Configurações → Notificações → Webhook URL
 *
 * SEGURANÇA CRÍTICA:
 *   - Valida o header "asaas-access-token" contra o webhook_token salvo por loja
 *   - Se assinatura inválida → rejeita com 401 imediatamente (sem processar nada)
 *   - Idempotente: processa cada chargeId apenas uma vez
 *
 * Eventos tratados:
 *   PAYMENT_RECEIVED     → pedido confirmado, estoque deduzido
 *   PAYMENT_CONFIRMED    → idem (Asaas envia ambos)
 *   PAYMENT_REFUNDED     → pedido cancelado, estoque restaurado
 *   PAYMENT_DELETED      → pedido cancelado
 *   PAYMENT_OVERDUE      → pedido expirado
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, asaas-access-token",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  try {
    const receivedToken = req.headers.get("asaas-access-token") ?? "";
    const expectedGlobalToken = Deno.env.get("ASAAS_WEBHOOK_TOKEN") ?? "";

    const payload = await req.json() as {
      event:   string;
      payment: {
        id:                string;  // chargeId na Asaas
        status:            string;
        externalReference: string;  // orderId no Supabase
        value:             number;
        netValue:          number;
        billingType:       string;
      };
    };

    const { event, payment } = payload;
    const { id: chargeId, externalReference: orderId } = payment;

    // ── 1. Cliente Supabase com service_role ────────────────────────────────
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // ── 2. Validação do token do webhook (por loja OU global) ───────────────
    let tokenValid = Boolean(expectedGlobalToken && receivedToken === expectedGlobalToken);

    if (!tokenValid && receivedToken && orderId) {
      const { data: orderRow } = await supabase
        .from("orders")
        .select("store_id")
        .eq("id", orderId)
        .maybeSingle();

      if (orderRow?.store_id) {
        const { data: pa } = await supabase
          .from("store_payment_accounts")
          .select("webhook_token")
          .eq("store_id", orderRow.store_id)
          .maybeSingle();

        if (pa?.webhook_token && pa.webhook_token === receivedToken) {
          tokenValid = true;
        }
      }
    }

    if (!tokenValid) {
      console.warn("Webhook rejeitado: token inválido ou ausente");
      return new Response("Unauthorized", { status: 401 });
    }

    console.log(`Webhook Asaas: ${event} | charge=${chargeId} | order=${orderId}`);

    // ── 3. Roteamento por evento ────────────────────────────────────────────
    if (event === "PAYMENT_RECEIVED" || event === "PAYMENT_CONFIRMED") {
      // Confirma pedido + deduz estoque atomicamente via RPC (com FOR UPDATE)
      const { data: result, error } = await supabase.rpc(
        "confirm_order_and_deduct_stock",
        { p_order_id: orderId },
      );

      if (error) {
        console.error("RPC confirm_order_and_deduct_stock error:", error);
        // Retorna 500 para o Asaas reenviar posteriormente
        return new Response("Internal Error", { status: 500 });
      }

      // Atualiza campos de gateway
      await supabase
        .from("orders")
        .update({
          escrow_status:    "retido",
          net_merchant_amt: payment.netValue,
          updated_at:       new Date().toISOString(),
        })
        .eq("id", orderId);

      console.log(`Pedido ${orderId} confirmado. Resultado:`, result);

    } else if (event === "PAYMENT_REFUNDED") {
      const { error } = await supabase.rpc("refund_order_and_restore_stock", {
        p_order_id: orderId,
        p_new_payment_status: "reembolsado",
      });
      if (error) {
        console.error("RPC refund_order_and_restore_stock error:", error);
        return new Response("Internal Error", { status: 500 });
      }
      console.log(`Pedido ${orderId} reembolsado e estoque restaurado.`);

    } else if (event === "PAYMENT_DELETED" || event === "PAYMENT_OVERDUE") {
      const { error } = await supabase.rpc("refund_order_and_restore_stock", {
        p_order_id: orderId,
        p_new_payment_status: "cancelado",
      });
      if (error) {
        console.error("RPC refund_order_and_restore_stock error:", error);
        return new Response("Internal Error", { status: 500 });
      }
      console.log(`Pedido ${orderId} cancelado/expirado (${event}).`);

    } else {
      console.log(`Evento não tratado: ${event}`);
    }

    return new Response("OK", { status: 200 });

  } catch (err) {
    console.error("asaas-webhook error:", err);
    return new Response("Internal Error", { status: 500 });
  }
});
