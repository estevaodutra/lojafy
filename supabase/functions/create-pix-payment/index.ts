import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { logApiRequest, getClientIp } from '../_shared/logApiRequest.ts';

// Headers CORS para acesso do front-end
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
);

const MP_ACCESS_TOKEN = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN') ?? '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';

interface PixPaymentRequest {
  amount: number;
  description: string;
  payer: {
    email: string;
    firstName: string;
    lastName: string;
    cpf: string;
  };
  orderItems: Array<{
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
  }>;
  shippingAddress: any;
  reseller_id?: string;
  shippingLabel?: {
    marketplace: string | null;
    marketplaceOrderId: string | null;
    trackingCode: string | null;
    confidence: number;
    extractionMethod: string;
    manuallyEdited: boolean;
  };
  /** Código de rastreio digitado/confirmado no checkout (método etiqueta). */
  trackingCode?: string | null;
  metadata?: any;
}

const PUBLIC_SITE_URL = (Deno.env.get('PUBLIC_SITE_URL') || 'https://lojafy.app').replace(/\/$/, '');

/**
 * Trava anti-duplicidade: a etiqueta anexada no checkout pertence a uma venda do
 * Mercado Livre que já foi importada automaticamente? Nesse caso o parceiro deve pagar
 * o pedido importado — criar outro geraria um pedido "por fora" e deixaria o do ML pendente.
 */
async function findImportedMlOrder(
  trackingCodes: Array<string | null | undefined>,
  marketplaceOrderId: string | null | undefined,
) {
  const codes = [...new Set(
    trackingCodes
      .map((c) => (typeof c === 'string' ? c.trim() : ''))
      .filter((c) => /^[A-Za-z0-9-]{6,40}$/.test(c)),
  )];
  const mlRef = typeof marketplaceOrderId === 'string' ? marketplaceOrderId.replace(/\D/g, '') : '';

  const filters: string[] = [];
  for (const c of codes) filters.push(`tracking_code.ilike.${c}`, `tracking_number.ilike.${c}`);
  if (mlRef.length >= 10) filters.push(`ml_order_id.eq.${mlRef}`);
  if (filters.length === 0) return null;

  const { data, error } = await supabase
    .from('orders')
    .select('id, order_number, ml_order_id, user_id, reseller_id, status, payment_status')
    .not('ml_order_id', 'is', null)
    .neq('status', 'cancelado')
    .or(filters.join(','))
    .order('created_at', { ascending: false })
    .limit(1);

  if (error) {
    console.warn('[pix] Falha na checagem de venda ML duplicada:', error);
    return null;
  }
  return data?.[0] ?? null;
}

async function handleRequest(req: Request): Promise<Response> {
  try {
    if (!MP_ACCESS_TOKEN) {
      console.warn('MERCADO_PAGO_ACCESS_TOKEN not configured, proceeding with webhook payment creation');
    }

    const authHeader = req.headers.get('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(
        JSON.stringify({ error: 'Authentication required' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: 'Invalid or expired token' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { amount, description, payer, orderItems, shippingAddress, reseller_id, shippingLabel, trackingCode, metadata }: PixPaymentRequest = await req.json();

    if (!amount || !payer?.email || !payer?.cpf) {
      return new Response(
        JSON.stringify({ error: 'Missing required fields: amount, email, cpf' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const mlOrder = await findImportedMlOrder(
      [trackingCode, shippingLabel?.trackingCode],
      shippingLabel?.marketplaceOrderId,
    );
    if (mlOrder) {
      const isOwner = mlOrder.user_id === user.id || mlOrder.reseller_id === user.id;
      const isPaid = mlOrder.payment_status === 'paid';
      console.warn(`[pix] Bloqueado pedido por fora: etiqueta da venda ML ${mlOrder.ml_order_id} (pedido #${mlOrder.order_number}), usuário ${user.id}`);
      const message = !isOwner
        ? 'Esta etiqueta já está vinculada a uma venda do Mercado Livre cadastrada na plataforma. Fale com o suporte.'
        : isPaid
          ? `Esta etiqueta é da venda do Mercado Livre #${mlOrder.ml_order_id}, que já está paga no pedido #${mlOrder.order_number}. Não é preciso criar outro pedido.`
          : `Esta etiqueta é da venda do Mercado Livre #${mlOrder.ml_order_id}, que já entrou automaticamente como pedido #${mlOrder.order_number}. Pague esse pedido em Meus Pedidos, sem criar um novo.`;
      return new Response(
        JSON.stringify({
          error: message,
          code: 'ML_ORDER_ALREADY_IMPORTED',
          ...(isOwner ? {
            ml_order: {
              id: mlOrder.id,
              order_number: mlOrder.order_number,
              ml_order_id: mlOrder.ml_order_id,
              payment_status: mlOrder.payment_status,
              pay_url: isPaid ? null : `${PUBLIC_SITE_URL}/pagar/${mlOrder.id}`,
            },
          } : {}),
        }),
        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Gerar order number sequencial via banco primeiro
    const { data: orderNumData, error: orderNumError } = await supabase.rpc('generate_order_number');
    if (orderNumError) {
      console.error('[pix] Failed to generate order number:', orderNumError);
    }
    const orderNumber = (orderNumData as string) || String(Date.now()).substring(5);

    const externalReference = orderNumber;
    const notificationUrl = `${SUPABASE_URL}/functions/v1/webhook-mercadopago`;

    // Buscar informacoes atuais dos produtos no banco para garantir nome e preco corretos
    let dbProducts: any[] = [];
    let resellerProducts: any[] = [];
    if (orderItems?.length > 0) {
      const productIds = orderItems.map(i => i.productId).filter(Boolean);
      const { data: prods } = await supabase
        .from('products')
        .select('id, name, price, cost_price, image_url, brand, sku, supplier_id, active')
        .in('id', productIds);
      if (prods) dbProducts = prods;

      if (reseller_id) {
        const { data: resProds } = await supabase
          .from('reseller_products')
          .select('product_id, custom_price, active')
          .eq('reseller_id', reseller_id)
          .in('product_id', productIds);
        if (resProds) resellerProducts = resProds;
      }
    }

    // Build N8N payload (compatible format)
    const n8nPayload = {
      orderNumber,
      amount,
      description: description || `Pedido #${orderNumber} - ${externalReference}`,
      payer,
      orderItems,
      shippingAddress,
      reseller_id,
      externalReference,
      notificationUrl,
      metadata: {
        ...(metadata || {}),
        platform: 'lojafy'
      },

      // Structured format for compatibility with wallet-recharge style consumers
      pedido: {
        numero_pedido: orderNumber,
        external_reference: externalReference,
        timestamp: new Date().toISOString(),
        valor_total: Number(amount),
        descricao: description || `Pedido #${orderNumber} - ${externalReference}`,
        quantidade_itens: orderItems?.reduce((acc, i) => acc + i.quantity, 0) || 1,
      },
      cliente: {
        user_id: user.id,
        nome_completo: `${payer.firstName || ''} ${payer.lastName || ''}`.trim(),
        email: payer.email,
        telefone: '',
        cpf: payer.cpf.replace(/\D/g, ''),
        endereco: shippingAddress ?? null,
      },
      produtos: orderItems?.map(item => {
        const p = dbProducts.find(x => x.id === item.productId);
        const rp = resellerProducts.find(x => x.product_id === item.productId);
        const liveName = p?.name || item.productName;
        const livePrice = (rp?.custom_price && Number(rp.custom_price) > 0)
          ? Number(rp.custom_price)
          : (p?.price !== undefined ? Number(p.price) : Number(item.unitPrice));
        return {
          id: item.productId,
          nome: liveName,
          preco_unitario: livePrice,
          quantidade: Number(item.quantity),
          valor_total_item: Number(item.quantity) * livePrice,
        };
      }) || [],
      pagamento: {
        metodo: 'pix',
        valor: Number(amount),
      },
    };

    const n8nBaseUrl = Deno.env.get('N8N_WEBHOOK_BASE_URL') || 'https://n8n.d2x.site';
    const webhookUrl = Deno.env.get('N8N_WEBHOOK_URL') || `${n8nBaseUrl}/webhook/generate_payments`;
    console.log('[pix] Calling webhook for PIX payment:', webhookUrl);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000); // 20s timeout

    let webhookRes: Response;
    try {
      webhookRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(n8nPayload),
        signal: controller.signal,
      });
    } catch (fetchError) {
      clearTimeout(timeoutId);
      console.error('[pix] Webhook fetch failed or timed out:', fetchError);
      return new Response(
        JSON.stringify({ error: 'O serviço de PIX demorou para responder ou está fora do ar. Verifique as configurações do N8N na VPS.' }),
        { status: 504, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    clearTimeout(timeoutId);
    const responseText = await webhookRes.text();
    console.log('[pix] Webhook Response Status:', webhookRes.status);

    let n8nResult: any;
    try {
      n8nResult = JSON.parse(responseText);
    } catch {
      console.error('[pix] Failed to parse webhook response:', responseText);
      return new Response(
        JSON.stringify({ error: 'Invalid response from payment webhook' }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (!webhookRes.ok) {
      console.error('[pix] Webhook error:', webhookRes.status, JSON.stringify(n8nResult));
      return new Response(
        JSON.stringify({ error: 'Payment webhook error', details: n8nResult }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Parse response
    let pixData: any;
    if (Array.isArray(n8nResult) && n8nResult.length > 0) {
      pixData = n8nResult[0];
    } else if (n8nResult && typeof n8nResult === 'object') {
      pixData = n8nResult;
    } else {
      console.error('[pix] Invalid webhook response format:', n8nResult);
      return new Response(
        JSON.stringify({ error: 'Invalid PIX response format from webhook' }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Suporte para o formato aninhado do Mercado Pago (transactions.payments[0])
    const firstPayment = pixData.transactions?.payments?.[0];
    
    const qrCode = pixData.qrCodeCopyPaste ?? 
                   pixData.qr_code ?? 
                   firstPayment?.payment_method?.qr_code ?? 
                   null;
                   
    const qrCodeBase64 = pixData.qrCodeBase64 ?? 
                         pixData.qr_code_base64 ?? 
                         firstPayment?.payment_method?.qr_code_base64 ?? 
                         null;
                         
    const paymentId = pixData.paymentId ? String(pixData.paymentId) : 
                      (firstPayment?.id ? String(firstPayment.id) : null);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    if (!qrCode || !paymentId) {
      console.error('[pix] Missing required fields in webhook response:', pixData);
      return new Response(
        JSON.stringify({ error: 'PIX QR code or Payment ID not returned by webhook' }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Prepare label metadata if provided
    const labelData = shippingLabel ? {
      tracking_code: shippingLabel.trackingCode,
      tracking_number: shippingLabel.trackingCode,
      marketplace: shippingLabel.marketplace,
      marketplace_order_id: shippingLabel.marketplaceOrderId,
      shipping_label_confidence: shippingLabel.confidence,
      shipping_label_extraction_method: shippingLabel.extractionMethod,
      shipping_label_confirmed_at: new Date().toISOString(),
      shipping_label_confirmed_by: user.id,
      shipping_label_status: 'confirmed'
    } : {};

    // Criar pedido no banco
    const { data: orderData, error: orderError } = await supabase
      .from('orders')
      .insert({
        order_number: orderNumber,
        user_id: user.id,
        reseller_id: reseller_id ?? null,
        total_amount: amount,
        payment_method: 'pix',
        payment_status: 'pending',
        status: 'pendente',
        payment_id: paymentId,
        pix_qr_code: qrCode,
        pix_qr_code_base64: qrCodeBase64,
        shipping_address: shippingAddress ?? null,
        external_reference: externalReference,
        payment_expires_at: expiresAt,
        ...labelData
      })
      .select()
      .single();

    if (orderError) {
      console.error('[pix] Failed to create order:', orderError);
      return new Response(
        JSON.stringify({ error: 'Failed to create order' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Criar order items
    if (orderItems?.length > 0) {
      const itemsData = orderItems.map(item => {
        const p = dbProducts.find(x => x.id === item.productId);
        const rp = resellerProducts.find(x => x.product_id === item.productId);
        const liveName = p?.name || item.productName;
        const livePrice = (rp?.custom_price && Number(rp.custom_price) > 0)
          ? Number(rp.custom_price)
          : (p?.price !== undefined ? Number(p.price) : Number(item.unitPrice));

        return {
          order_id: orderData.id,
          product_id: item.productId,
          quantity: item.quantity,
          unit_price: livePrice,
          total_price: item.quantity * livePrice,
          product_snapshot: {
            name: liveName,
            price: livePrice,
            cost_price: p?.cost_price ?? 0,
            image_url: p?.image_url ?? null,
            brand: p?.brand ?? null,
            sku: p?.sku ?? null,
            supplier_id: p?.supplier_id ?? null,
          },
        };
      });

      const { error: itemsError } = await supabase.from('order_items').insert(itemsData);
      if (itemsError) console.error('[pix] Failed to create order items:', itemsError);
    }

    console.log(`✅ [pix] PIX created — order ${orderData.order_number}, payment_id ${paymentId}`);

    return new Response(
      JSON.stringify({
        order_id: orderData.id,
        payment_id: paymentId,
        status: 'pending',
        qr_code: qrCode,
        qr_code_base64: qrCodeBase64,
        ticket_url: pixData.ticket_url ?? pixData.point_of_interaction?.transaction_data?.ticket_url ?? '',
        expires_at: expiresAt,
        external_reference: externalReference,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('[pix] Unexpected error:', error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  const startTime = Date.now();
  const ipAddress = getClientIp(req);
  let userId: string | undefined = undefined;
  let requestBody: any = null;

  try {
    const clone = req.clone();
    requestBody = await clone.json();
  } catch (_) {}

  try {
    const authHeader = req.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.replace('Bearer ', '');
      const { data: { user } } = await supabase.auth.getUser(token);
      if (user) userId = user.id;
    }
  } catch (_) {}

  let response: Response;
  try {
    response = await handleRequest(req);
  } catch (error) {
    console.error('[pix] Handler uncaught error:', error);
    response = new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Log to database
  try {
    const duration = Date.now() - startTime;
    const responseClone = response.clone();
    const responseText = await responseClone.text();
    let responseSummary: any = null;
    let errorMessage: string | undefined = undefined;
    
    try {
      responseSummary = JSON.parse(responseText);
      if (response.status >= 400 && responseSummary?.error) {
        errorMessage = responseSummary.error;
      }
    } catch (_) {
      responseSummary = { text: responseText.substring(0, 200) };
      if (response.status >= 400) {
        errorMessage = responseText.substring(0, 200);
      }
    }

    await logApiRequest({
      function_name: 'create-pix-payment',
      method: req.method,
      path: '/functions/v1/create-pix-payment',
      user_id: userId,
      ip_address: ipAddress,
      request_body: requestBody,
      status_code: response.status,
      response_summary: responseSummary,
      error_message: errorMessage,
      duration_ms: duration,
    });
  } catch (logError) {
    console.error('[pix] Failed to write API log:', logError);
  }

  return response;
});
