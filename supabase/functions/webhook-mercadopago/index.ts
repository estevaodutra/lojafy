import "https://deno.land/x/xhr@0.1.0/mod.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { handleMlOrderPayment } from '../_shared/mlOrderPayment.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
);

interface MercadoPagoWebhook {
  id: number;
  live_mode: boolean;
  type: string;
  date_created: string;
  application_id: number;
  user_id: number;
  version: number;
  api_version: string;
  action: string;
  data: {
    id: string;
  };
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Validate Mercado Pago signature if secret is configured
    const webhookSecret = Deno.env.get('MERCADO_PAGO_WEBHOOK_SECRET');
    if (webhookSecret) {
      const signature = req.headers.get('x-signature');
      const requestId = req.headers.get('x-request-id');

      if (!signature || !requestId) {
        console.error('Missing x-signature or x-request-id headers');
        return new Response('Unauthorized', { status: 401, headers: corsHeaders });
      }

      // Parse ts and hash from signature header: "ts=...,v1=..."
      const parts: Record<string, string> = {};
      signature.split(',').forEach(part => {
        const [key, value] = part.split('=');
        if (key && value) parts[key.trim()] = value.trim();
      });

      const ts = parts['ts'];
      const v1 = parts['v1'];

      if (!ts || !v1) {
        console.error('Invalid signature format');
        return new Response('Invalid signature', { status: 401, headers: corsHeaders });
      }

      // We need to read the body to get data.id for manifest, so clone first
      const bodyText = await req.text();
      const webhookDataRaw = JSON.parse(bodyText);
      const dataId = webhookDataRaw?.data?.id;

      const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(webhookSecret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const signatureBytes = await crypto.subtle.sign('HMAC', key, encoder.encode(manifest));
      const expectedHash = Array.from(new Uint8Array(signatureBytes))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');

      if (v1 !== expectedHash) {
        console.error('Signature mismatch');
        return new Response('Invalid signature', { status: 401, headers: corsHeaders });
      }

      // Signature valid - use already parsed body
      console.log('Webhook Mercado Pago recebido (signature validated)');
      var webhookData: MercadoPagoWebhook = webhookDataRaw;
    } else {
      console.log('Webhook Mercado Pago recebido (no secret configured - signature not validated)');
      var webhookData: MercadoPagoWebhook = await req.json();
    }
    
    console.log('Webhook data:', webhookData);

    // Validate webhook type
    if (webhookData.type !== 'payment') {
      console.log('Webhook type not supported:', webhookData.type);
      return new Response('OK', { status: 200, headers: corsHeaders });
    }

    const paymentId = webhookData.data.id;
    console.log('Processing payment ID:', paymentId);

    const mercadoPagoToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN');
    if (!mercadoPagoToken) {
      console.error('Mercado Pago token not configured');
      return new Response('Configuration error', { status: 500, headers: corsHeaders });
    }

    // Get payment details from Mercado Pago API
    const paymentResponse = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: {
        'Authorization': `Bearer ${mercadoPagoToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (!paymentResponse.ok) {
      console.error('Failed to fetch payment from Mercado Pago:', paymentResponse.status);
      return new Response('Failed to fetch payment', { status: 400, headers: corsHeaders });
    }

    const paymentData = await paymentResponse.json();
    console.log('Payment data from MP:', {
      id: paymentData.id,
      status: paymentData.status,
      external_reference: paymentData.external_reference
    });

    // Try to find order by payment_id first; if not found, try by external_reference with retries
    let orderData: any = null;

    for (let attempt = 1; attempt <= 5; attempt++) {
      const { data: orderByPayment, error: byPaymentError } = await supabase
        .from('orders')
        .select('*')
        .eq('payment_id', paymentId.toString())
        .maybeSingle();

      if (orderByPayment) {
        orderData = orderByPayment;
        break;
      }

      const { data: orderByRef, error: byRefError } = await supabase
        .from('orders')
        .select('*')
        .eq('external_reference', paymentData.external_reference)
        .maybeSingle();

      if (orderByRef) {
        orderData = orderByRef;

        // Backfill payment_id if missing
        if (!orderByRef.payment_id) {
          const { error: setPidError } = await supabase
            .from('orders')
            .update({ payment_id: paymentId.toString(), updated_at: new Date().toISOString() })
            .eq('id', orderByRef.id);
          if (setPidError) {
            console.error('Failed to backfill payment_id:', setPidError);
          }
        }
        break;
      }

      console.log(`Order not found yet (attempt ${attempt}/5). Retrying...`);
      await new Promise((res) => setTimeout(res, 1500));
    }

    if (!orderData) {
      console.error('Order not found after retries', {
        payment_id: paymentId.toString(),
        external_reference: paymentData.external_reference,
      });
      // Pagamento aprovado sem pedido localizado: responder erro para o Mercado Pago
      // reenviar a notificação (ele só reenvia quando a resposta não é 2xx).
      const ref = String(paymentData.external_reference ?? '');
      if (paymentData.status === 'approved' && ref && !ref.startsWith('wallet_')) {
        return new Response('Order not found yet', { status: 500, headers: corsHeaders });
      }
      return new Response('OK', { status: 200, headers: corsHeaders });
    }

    console.log('Found order:', orderData.id);

    // Pedidos Mercado Livre e Shopee: caminho único de confirmação (não cancela por PIX vencido)
    if (orderData.ml_order_id || orderData.shopee_order_id) {
      const result = await handleMlOrderPayment(supabase, orderData.id, {
        status: paymentData.status,
        paymentId: paymentId.toString(),
        amount: Number(paymentData.transaction_amount ?? 0),
        source: 'mercadopago',
      });
      console.log('[mp-webhook] Pedido ML processado:', result);
      return new Response(JSON.stringify(result), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Map Mercado Pago status to our system
    let newStatus = orderData.status;
    let paymentStatus = orderData.payment_status;

    switch (paymentData.status) {
      case 'approved':
        newStatus = 'recebido';
        paymentStatus = 'paid';
        break;
      case 'pending':
        paymentStatus = 'pending';
        break;
      case 'in_process':
        paymentStatus = 'processing';
        break;
      case 'rejected':
      case 'cancelled':
        newStatus = 'cancelled';
        paymentStatus = 'failed';
        break;
      default:
        console.log('Unknown payment status:', paymentData.status);
    }

    // Idempotencia: se pedido ja esta pago, nao re-disparar webhook
    if (orderData.payment_status === 'paid' && paymentData.status === 'approved') {
      console.log('?? Order already paid, skipping duplicate processing for order:', orderData.id);
      return new Response(
        JSON.stringify({ 
          message: 'Order already paid - skipping duplicate', 
          order_id: orderData.id 
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Verificar se o pedido ja foi cancelado por expiracao
    if (orderData.status === 'cancelled' && orderData.payment_status === 'expired') {
      console.log('?? Order was already cancelled due to expiration');
      return new Response(
        JSON.stringify({ 
          message: 'Order expired and cancelled', 
          order_id: orderData.id 
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log('Updating order status:', { newStatus, paymentStatus });

    // Update order status - atomic update para evitar duplicatas
    const { data: updatedOrderData, error: updateError } = await supabase
      .from('orders')
      .update({
        status: newStatus,
        payment_status: paymentStatus,
        updated_at: new Date().toISOString()
      })
      .eq('id', orderData.id)
      .neq('payment_status', 'paid')
      .select('id')
      .maybeSingle();

    if (!updatedOrderData && !updateError) {
      console.log('?? Order already marked as paid by another process, skipping webhook dispatch');
      return new Response('OK', { status: 200, headers: corsHeaders });
    }
    if (updateError) {
      console.error('Failed to update order:', updateError);
      return new Response('Failed to update order', { status: 500, headers: corsHeaders });
    }

    // Create status history entry
    const { error: historyError } = await supabase
      .from('order_status_history')
      .insert({
        order_id: orderData.id,
        status: newStatus,
        notes: `Payment ${paymentData.status} - Mercado Pago ID: ${paymentId}`
      });

    if (historyError) {
      console.error('Failed to create status history:', historyError);
    }

    console.log('Order updated successfully');

    // Disparar split de pagamento e notificação quando aprovado
    if (paymentData.status === 'approved') {
      console.log(`✅ Payment approved for order ${orderData.order_number}`);

      // Disparar evento order.paid para webhooks registrados (n8n, etc.) com await
      try {
        await supabase.functions.invoke('dispatch-webhook', {
          body: { event_type: 'order.paid', payload: { order_id: orderData.id } },
        });
        console.log(`✅ Webhook order.paid disparado com sucesso para pedido ${orderData.order_number}`);
      } catch (e: any) {
        console.error('[mp-webhook] Webhook dispatch failed:', e);
      }

      // Split de pagamento
      try {
        await supabase.functions.invoke('process-payment-split', {
          body: { order_id: orderData.id },
        });
      } catch (e: any) {
        console.error('[mp-webhook] Split failed:', e);
      }

      // Notificar comprador ou revendedor (se pedido Mercado Livre)
      if (orderData.user_id) {
        try {
          const isMlOrder = !!orderData.ml_order_id;
          await supabase.from('notifications').insert({
            user_id: orderData.user_id,
            title: isMlOrder ? '✅ Pagamento Pix Mercado Livre confirmado!' : '✅ Pagamento confirmado!',
            message: isMlOrder
              ? `O Pix de fulfillment do pedido ML #${orderData.order_number} foi confirmado! A etiqueta oficial e os dados foram liberados para o fornecedor preparar o envio.`
              : `Seu pedido ${orderData.order_number} foi pago e está sendo processado.`,
            type: 'order_paid',
            action_url: isMlOrder ? '/reseller/pedidos' : '/minha-conta/pedidos',
            action_label: 'Ver Pedido',
          });
        } catch (e: any) {
          console.error('[mp-webhook] Notification failed:', e);
        }
      }
    }

    return new Response('OK', { status: 200, headers: corsHeaders });

  } catch (error) {
    console.error('Error processing webhook:', error);
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});