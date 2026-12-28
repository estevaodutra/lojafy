// ml-order-webhook v2.5 - deduplication, pack reference and pix fulfillment
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { getPublicSignedUrl } from '../_shared/get-public-signed-url.ts';
import { isInternalRequest } from '../_shared/internalAuth.ts';
import { notifyMlOrder, flagOrderPendencia, flagIfPaidManualDuplicate } from '../_shared/mlOrderNotify.ts';
import { enqueueAdminAlert } from '../_shared/email.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-signature, x-request-id',
};

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const MP_ACCESS_TOKEN = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN') ?? '';

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

interface MlUserToken {
  accessToken: string;
  resellerUserId: string;
  mlUserId?: number;
}

/**
 * Obtém token válido para uma integração específica, renovando preventivamente se necessário.
 */
async function getValidTokenForIntegration(integration: {
  user_id: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: string | null;
  ml_user_id?: number | null;
}): Promise<string> {
  let accessToken = integration.access_token;
  const expiresAt = integration.expires_at ? new Date(integration.expires_at) : null;

  if (expiresAt && expiresAt.getTime() < Date.now() + 10 * 60 * 1000) {
    try {
      const { data: refreshData } = await supabase.functions.invoke('ml-token-refresh', {
        body: { user_id: integration.user_id },
      });
      if (refreshData?.access_token) {
        accessToken = refreshData.access_token;
      }
    } catch (err) {
      console.warn('[ml-order-webhook] Falha no refresh preventivo, usando token atual:', err);
    }
  }

  return accessToken;
}

/**
 * Busca dados completos de um pedido no Mercado Livre.
 * Suporta IDs de pedido (/orders/{id}), IDs de carrinho/pacote (/packs/{id}) e IDs de remessa (/shipments/{id}).
 */
async function fetchOrderOrPack(id: string, token: string): Promise<any | null> {
  const cleanId = String(id).trim();

  // 1. Tentar /orders/{id}
  try {
    const oRes = await fetch(`https://api.mercadolibre.com/orders/${cleanId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (oRes.ok) {
      const mlOrder = await oRes.json();
      return mlOrder;
    }
  } catch {}

  // 2. Tentar /packs/{id} (pedidos com múltiplos itens ou gerados via carrinho)
  try {
    const pRes = await fetch(`https://api.mercadolibre.com/packs/${cleanId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (pRes.ok) {
      const pack = await pRes.json();
      const firstOrderId = pack.orders?.[0]?.id;
      if (firstOrderId) {
        const subRes = await fetch(`https://api.mercadolibre.com/orders/${firstOrderId}`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (subRes.ok) {
          const mlOrder = await subRes.json();
          mlOrder.pack_id = pack.id || cleanId;
          return mlOrder;
        }
      }
    }
  } catch {}

  // 3. Tentar /shipments/{id}
  try {
    const shRes = await fetch(`https://api.mercadolibre.com/shipments/${cleanId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (shRes.ok) {
      const shData = await shRes.json();
      if (shData.order_id) {
        const subRes = await fetch(`https://api.mercadolibre.com/orders/${shData.order_id}`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (subRes.ok) {
          const mlOrder = await subRes.json();
          if (shData.pack_id) mlOrder.pack_id = shData.pack_id;
          return mlOrder;
        }
      }
    }
  } catch {}

  return null;
}

/**
 * Encontra a conta/revendedor dona de um pedido no Mercado Livre.
 * Testa preferredUserId primeiro; se falhar, busca nas contas ativas.
 */
async function findSellerForOrder(
  mlOrderId: string,
  preferredUserId?: string | number | null
): Promise<{ accessToken: string; resellerUserId: string; mlOrder: any; mlUserId?: number } | null> {
  if (preferredUserId) {
    let query = supabase
      .from('mercadolivre_integrations')
      .select('access_token, refresh_token, expires_at, user_id, ml_user_id')
      .eq('is_active', true);

    const numericId = Number(preferredUserId);
    if (!isNaN(numericId) && numericId > 0) {
      query = query.or(`ml_user_id.eq.${numericId},user_id.eq.${preferredUserId}`);
    } else {
      query = query.eq('user_id', String(preferredUserId));
    }

    const { data: prefIntg } = await query.maybeSingle();

    if (prefIntg) {
      const token = await getValidTokenForIntegration(prefIntg);
      const mlOrder = await fetchOrderOrPack(mlOrderId, token);

      if (mlOrder) {
        return {
          accessToken: token,
          resellerUserId: prefIntg.user_id,
          mlOrder,
          mlUserId: prefIntg.ml_user_id || mlOrder.seller?.id,
        };
      }
    }
  }

  console.log(`[ml-order-webhook] Buscando proprietário do pedido ML #${mlOrderId} entre contas ativas...`);
  const { data: allIntegrations, error } = await supabase
    .from('mercadolivre_integrations')
    .select('user_id, ml_user_id, access_token, refresh_token, expires_at')
    .eq('is_active', true);

  if (error || !allIntegrations || allIntegrations.length === 0) {
    console.error('[ml-order-webhook] Nenhuma integração ML ativa encontrada no banco.');
    return null;
  }

  for (const intg of allIntegrations) {
    try {
      const token = await getValidTokenForIntegration(intg);
      const mlOrder = await fetchOrderOrPack(mlOrderId, token);

      if (mlOrder) {
        console.log(`[ml-order-webhook] ✅ Pedido ML #${mlOrderId} pertence ao revendedor ${intg.user_id} (ML User: ${mlOrder.seller?.id})`);

        if (!intg.ml_user_id && mlOrder.seller?.id) {
          await supabase
            .from('mercadolivre_integrations')
            .update({ ml_user_id: mlOrder.seller.id, updated_at: new Date().toISOString() })
            .eq('user_id', intg.user_id);
        }

        return {
          accessToken: token,
          resellerUserId: intg.user_id,
          mlOrder,
          mlUserId: mlOrder.seller?.id || intg.ml_user_id,
        };
      }
    } catch (testErr) {
      console.warn(`[ml-order-webhook] Erro ao testar integração ${intg.user_id}:`, testErr);
    }
  }

  return null;
}

/**
 * Gera QR Code e Copia e Cola Pix com validade de 24 horas.
 */
async function generatePix24h(params: {
  orderNumber: string;
  amount: number;
  description: string;
  resellerUserId: string;
  resellerProfile: any;
  resellerEmail: string | null;
  items: Array<{ productId: string | null; name: string; quantity: number; costPrice: number }>;
  mlOrderId: string;
  walletDeducted: number;
  totalCost: number;
}): Promise<{ qrCode: string | null; qrCodeBase64: string | null; paymentId: string | null; expiresAt: string }> {
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const externalReference = `ml_pay_${params.orderNumber}`;

  const n8nBaseUrl = Deno.env.get('N8N_WEBHOOK_BASE_URL') || 'https://n8n.d2x.site';
  const webhookUrl = Deno.env.get('N8N_WEBHOOK_URL') || `${n8nBaseUrl}/webhook/generate_payments`;

  const n8nPayload = {
    pedido: {
      numero_pedido: params.orderNumber,
      external_reference: externalReference,
      timestamp: new Date().toISOString(),
      valor_total: Number(params.amount),
      descricao: params.description,
      quantidade_itens: params.items.reduce((acc, i) => acc + i.quantity, 0) || 1,
      expires_at: expiresAt,
      expiration_hours: 24,
    },
    cliente: {
      user_id: params.resellerUserId,
      nome_completo: `${params.resellerProfile?.first_name || ''} ${params.resellerProfile?.last_name || ''}`.trim() || 'Revendedor Lojafy',
      email: params.resellerEmail || 'revendedor@lojafy.app',
      telefone: params.resellerProfile?.phone || '',
      cpf: (params.resellerProfile?.cpf || '').replace(/\D/g, ''),
      endereco: null,
    },
    produtos: params.items.map((i) => ({
      id: i.productId || 'ml-item',
      nome: i.name,
      preco_unitario: i.costPrice,
      quantidade: i.quantity,
      valor_total_item: Math.round(i.costPrice * i.quantity * 100) / 100,
    })),
    pagamento: {
      metodo: 'pix',
      valor: Number(params.amount),
      date_of_expiration: expiresAt,
    },
    metadata: {
      platform: 'lojafy',
      source: 'mercadolivre_automatic_fulfillment',
      ml_order_id: params.mlOrderId,
      order_number: params.orderNumber,
      reseller_id: params.resellerUserId,
      total_cost: params.totalCost,
      wallet_deducted: params.walletDeducted,
      pix_amount: params.amount,
    },
  };

  let qrCode: string | null = null;
  let qrCodeBase64: string | null = null;
  let paymentId: string | null = null;

  try {
    console.log('[ml-order-webhook] Chamando N8N para gerar Pix (24h)...');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    const n8nRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(n8nPayload),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (n8nRes.ok) {
      const responseData = await n8nRes.json();
      const pixData = Array.isArray(responseData) ? responseData[0] : responseData;
      const firstPayment = pixData?.transactions?.payments?.[0];

      qrCode = pixData?.qrCodeCopyPaste ?? pixData?.qr_code ?? firstPayment?.payment_method?.qr_code ?? null;
      qrCodeBase64 = pixData?.qrCodeBase64 ?? pixData?.qr_code_base64 ?? firstPayment?.payment_method?.qr_code_base64 ?? null;
      paymentId = pixData?.paymentId ? String(pixData.paymentId) : (firstPayment?.id ? String(firstPayment.id) : null);

      if (qrCode) {
        console.log('[ml-order-webhook] Pix gerado com sucesso via N8N:', paymentId);
      }
    } else {
      console.warn('[ml-order-webhook] N8N retornou status:', n8nRes.status);
    }
  } catch (err) {
    console.warn('[ml-order-webhook] Erro ao chamar N8N:', err);
  }

  if (!qrCode && MP_ACCESS_TOKEN) {
    try {
      console.log('[ml-order-webhook] Gerando Pix via API direta Mercado Pago com expiração 24h...');
      const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${MP_ACCESS_TOKEN}`,
          'X-Idempotency-Key': `ml_pix_${params.orderNumber}_${Date.now()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transaction_amount: Number(params.amount),
          description: params.description,
          payment_method_id: 'pix',
          date_of_expiration: expiresAt,
          payer: {
            email: params.resellerEmail || 'revendedor@lojafy.app',
            first_name: params.resellerProfile?.first_name || 'Revendedor',
            last_name: params.resellerProfile?.last_name || 'Lojafy',
            identification: params.resellerProfile?.cpf ? {
              type: 'CPF',
              number: params.resellerProfile.cpf.replace(/\D/g, ''),
            } : undefined,
          },
          external_reference: externalReference,
          notification_url: `${SUPABASE_URL}/functions/v1/webhook-mercadopago`,
        }),
      });

      if (mpRes.ok) {
        const mpData = await mpRes.json();
        qrCode = mpData?.point_of_interaction?.transaction_data?.qr_code ?? null;
        qrCodeBase64 = mpData?.point_of_interaction?.transaction_data?.qr_code_base64 ?? null;
        paymentId = mpData?.id ? String(mpData.id) : null;
        console.log('[ml-order-webhook] Pix gerado via Mercado Pago API:', paymentId);
      } else {
        const errText = await mpRes.text();
        console.error('[ml-order-webhook] Erro API Mercado Pago:', mpRes.status, errText);
      }
    } catch (mpErr) {
      console.error('[ml-order-webhook] Exceção Mercado Pago:', mpErr);
    }
  }

  return {
    qrCode,
    qrCodeBase64,
    paymentId: paymentId || `ml_pix_${params.orderNumber}`,
    expiresAt,
  };
}

/**
 * Localiza com máxima precisão o produto do catálogo da Lojafy correspondente a um item vendido no Mercado Livre.
 * Valida a coerência semântica entre o SKU retornado e o título do anúncio, prevenindo que
 * erros de digitação no seller_sku do Mercado Livre vinculem produtos totalmente incorretos.
 */
async function resolveMatchedProduct(
  item: any,
  mlItemId: string | null,
  resellerUserId?: string | null
): Promise<{ product: any; matchedBy: string; bundleQuantity: number; adSku: string | null }> {
  const itemTitle = (item.item?.title || '').trim();
  const rawSku = (
    item.item?.seller_sku ||
    item.item?.seller_custom_field ||
    item.item?.variation_attributes?.find((a: any) => a.id === 'SELLER_SKU')?.value_name ||
    ''
  ).trim() || null;

  let matchedProduct: any = null;
  let matchedBy = 'none';

  // Match the commercial offer before the physical product. A kit consumes
  // several units of one product, but retains its own marketplace SKU.
  let matchedAd: any = null;
  if (rawSku) {
    const { data: offers } = await supabase.from('ml_listing_variants')
      .select('product_id, sku, bundle_quantity, user_id')
      .eq('sku', rawSku).not('product_id', 'is', null).limit(20);
    matchedAd = offers?.find((offer: any) => offer.user_id === resellerUserId) ||
      (offers?.length === 1 ? offers[0] : null);
  }
  if (!matchedAd && mlItemId) {
    const { data: offers } = await supabase.from('ml_listing_variants')
      .select('product_id, sku, bundle_quantity, user_id')
      .eq('ml_item_id', mlItemId).not('product_id', 'is', null).limit(20);
    matchedAd = offers?.find((offer: any) => offer.user_id === resellerUserId) ||
      (offers?.length === 1 ? offers[0] : null);
  }
  if (matchedAd?.product_id) {
    const { data: physicalProduct } = await supabase.from('products')
      .select('*').eq('id', matchedAd.product_id).maybeSingle();
    if (physicalProduct) return { product: physicalProduct, matchedBy: 'listing_offer',
      bundleQuantity: Math.max(1, Number(matchedAd.bundle_quantity) || 1),
      adSku: matchedAd.sku || rawSku };
  }

  // 1. Tentar por ml_item_id em mercadolivre_published_products
  if (mlItemId) {
    const { data: pub } = await supabase
      .from('mercadolivre_published_products')
      .select('product_id')
      .eq('ml_item_id', mlItemId)
      .maybeSingle();
    if (pub?.product_id) {
      const { data: p } = await supabase.from('products').select('*').eq('id', pub.product_id).maybeSingle();
      if (p) {
        matchedProduct = p;
        matchedBy = 'published_products';
      }
    }
  }

  // 2. Tentar por ml_listing_variants (se tiver product_id vinculado)
  if (!matchedProduct && mlItemId) {
    const { data: vItem } = await supabase
      .from('ml_listing_variants')
      .select('product_id')
      .eq('ml_item_id', mlItemId)
      .not('product_id', 'is', null)
      .maybeSingle();
    if (vItem?.product_id) {
      const { data: p } = await supabase.from('products').select('*').eq('id', vItem.product_id).maybeSingle();
      if (p) {
        matchedProduct = p;
        matchedBy = 'listing_variants';
      }
    }
  }

  // 3. Tentar por SKU exato, validando se o título condiz com o produto
  if (!matchedProduct && rawSku) {
    const { data: prodBySku } = await supabase
      .from('products')
      .select('*')
      .eq('sku', rawSku)
      .maybeSingle();

    if (prodBySku) {
      if (!itemTitle) {
        matchedProduct = prodBySku;
        matchedBy = 'exact_sku';
      } else {
        const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ');
        const tTokens = new Set(normalize(itemTitle).split(/\s+/).filter(w => w.length > 3));
        const pTokens = new Set(normalize(prodBySku.name).split(/\s+/).filter(w => w.length > 3));

        let commonWords = 0;
        for (const tok of tTokens) {
          if (pTokens.has(tok)) commonWords++;
        }

        if (commonWords > 0 || tTokens.size === 0) {
          matchedProduct = prodBySku;
          matchedBy = 'sku_verified';
        } else {
          console.warn(`[ml-order-webhook] ⚠️ SKU ${rawSku} pertence a "${prodBySku.name}", mas o anúncio ML é "${itemTitle}". Títulos incompatíveis (0 palavras em comum)! Buscando produto real por título...`);
        }
      }
    }
  }

  // 4. Se não casou (ou SKU conflitava com o título), tentar correspondência por título no catálogo
  if (!matchedProduct && itemTitle) {
    // 4.1 Busca exata de título
    const { data: exactTitle } = await supabase
      .from('products')
      .select('*')
      .ilike('name', itemTitle.substring(0, 60))
      .maybeSingle();

    if (exactTitle) {
      matchedProduct = exactTitle;
      matchedBy = 'exact_title';
    } else {
      // 4.2 Busca fuzzy por tokens principais
      const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ');
      const words = normalize(itemTitle).split(/\s+/).filter(w => w.length >= 4);
      if (words.length >= 2) {
        const queryTerm = words.slice(0, 3).join('%');
        const { data: candidates } = await supabase
          .from('products')
          .select('*')
          .ilike('name', `%${queryTerm}%`)
          .limit(10);

        if (candidates && candidates.length > 0) {
          let bestCandidate = candidates[0];
          let bestScore = 0;
          for (const cand of candidates) {
            const cTokens = new Set(normalize(cand.name).split(/\s+/).filter(w => w.length > 3));
            let score = 0;
            for (const w of words) if (cTokens.has(w)) score++;
            if (score > bestScore) {
              bestScore = score;
              bestCandidate = cand;
            }
          }
          if (bestScore >= 2) {
            matchedProduct = bestCandidate;
            matchedBy = 'fuzzy_title';
          }
        }
      }
    }
  }

  // 5. Fallback final: se não encontrou nada por título, aceita o SKU retornado como último recurso
  if (!matchedProduct && rawSku) {
    const { data: prodBySkuFallback } = await supabase
      .from('products')
      .select('*')
      .eq('sku', rawSku)
      .maybeSingle();
    if (prodBySkuFallback) {
      matchedProduct = prodBySkuFallback;
      matchedBy = 'fallback_sku';
    }
  }

  // Se identificamos um produto com sucesso e temos ml_item_id, curar os mapeamentos no banco para próximas chamadas
  if (matchedProduct && mlItemId && (matchedBy === 'exact_title' || matchedBy === 'fuzzy_title' || matchedBy === 'sku_verified')) {
    try {
      if (resellerUserId) {
        await supabase.from('mercadolivre_published_products').upsert({
          user_id: resellerUserId,
          product_id: matchedProduct.id,
          ml_item_id: mlItemId,
          status: 'published',
          published_at: new Date().toISOString(),
        }, { onConflict: 'user_id,ml_item_id' });
      }

      await supabase.from('ml_listing_variants').update({
        product_id: matchedProduct.id,
        sku: matchedProduct.sku,
      }).eq('ml_item_id', mlItemId);
    } catch (healErr) {
      console.warn('[ml-order-webhook] Aviso ao curar mapeamento de anúncio:', healErr);
    }
  }

  return { product: matchedProduct, matchedBy, bundleQuantity: 1, adSku: rawSku };
}

/**
 * Repara um pedido existente garantindo que etiqueta, rastreio, itens, custo e cobrança Pix estejam 100% corretos.
 */
async function repairExistingOrder(orderRecord: any, resellerUserId: string, targetMlOrderId?: string | null) {
  const mlOrderIdStr = String(targetMlOrderId || orderRecord.ml_order_id || '').trim();
  if (!mlOrderIdStr || mlOrderIdStr === 'null' || mlOrderIdStr === 'undefined') {
    console.warn(`[ml-order-webhook] Pedido #${orderRecord.order_number} não possui ml_order_id válido.`);
    return;
  }
  console.log(`[ml-order-webhook] Reparando pedido #${orderRecord.order_number} (ML #${mlOrderIdStr})...`);

  // Se o pedido no banco não tinha ml_order_id gravado, atualiza agora
  if (!orderRecord.ml_order_id && mlOrderIdStr) {
    await supabase.from('orders').update({
      ml_order_id: mlOrderIdStr,
      external_reference: mlOrderIdStr,
    }).eq('id', orderRecord.id);
  }

  // Tenta encontrar vendedor e pedido usando findSellerForOrder
  const sellerInfo = await findSellerForOrder(mlOrderIdStr, resellerUserId);
  if (!sellerInfo) {
    console.warn(`[ml-order-webhook] Não foi possível encontrar vendedor/pedido ML #${mlOrderIdStr}`);
    return;
  }
  const token = sellerInfo.accessToken;
  const mlOrder = sellerInfo.mlOrder;
  if (!mlOrder) return;

  // 1. Extrair ID da remessa oficial (shipping.id no ML)
  const shipmentId = mlOrder.shipping?.id
    ?? mlOrder.shipping_id
    ?? mlOrder.shipments?.id
    ?? mlOrder.shipments?.[0]?.id
    ?? mlOrder.order_items?.[0]?.shipping?.id
    ?? mlOrder.order_items?.[0]?.shipment?.id
    ?? orderRecord.ml_shipment_id
    ?? null;

  let publicLabelUrl = orderRecord.ml_label_url;
  let trackingCode = orderRecord.tracking_code;
  let isDelivered = false;
  let isShipped = false;
  let labelDownloaded = false;
  let labelStatus = 'pending';
  let labelMessage: string | null = null;

  if (shipmentId) {
    try {
      console.log(`[ml-order-webhook] Baixando shipment ${shipmentId} para pedido #${orderRecord.order_number}...`);
      const shRes = await fetch(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      let shData: any = null;
      if (shRes.ok) {
        shData = await shRes.json();
        trackingCode = shData.tracking_number ?? shData.tracking_id ?? trackingCode;
        if (shData.status === 'delivered') isDelivered = true;
        if (shData.status === 'shipped') isShipped = true;
        labelStatus = shData.status ?? 'pending';
      }

      if (!isDelivered) {
        let labelRes = await fetch(`https://api.mercadolibre.com/shipment_labels?shipment_ids=${shipmentId}&response_type=pdf`, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/pdf, application/json, */*',
          }
        });

        if (!labelRes.ok) {
          // Tenta formato alternativo savePdf=Y aceito pela API do ML
          labelRes = await fetch(`https://api.mercadolibre.com/shipment_labels?shipment_ids=${shipmentId}&savePdf=Y`, {
            headers: {
              'Authorization': `Bearer ${token}`,
              'Accept': 'application/pdf, */*',
            }
          });
        }

        if (labelRes.ok) {
          const labelBytes = await labelRes.arrayBuffer();
          if (labelBytes.byteLength > 200) {
            const filePath = `labels/${resellerUserId}/${orderRecord.id}/etiqueta-${mlOrderIdStr}.pdf`;
            let targetBucket = 'shipping-labels';
            const uploadRes = await supabase.storage.from(targetBucket).upload(filePath, labelBytes, {
              contentType: 'application/pdf',
              upsert: true,
            });

            if (uploadRes.error) {
              const fbRes = await supabase.storage.from('shipping-files').upload(filePath, labelBytes, {
                contentType: 'application/pdf',
                upsert: true,
              });
              if (!fbRes.error) targetBucket = 'shipping-files';
            }

            const { data: signedData } = await supabase.storage.from(targetBucket).createSignedUrl(filePath, 604800);
            publicLabelUrl = getPublicSignedUrl(signedData?.signedUrl) ?? null;

            // Insere ou atualiza de forma garantida em order_shipping_files
            const { data: existingFile } = await supabase
              .from('order_shipping_files')
              .select('id')
              .eq('order_id', orderRecord.id)
              .eq('file_path', filePath)
              .maybeSingle();

            if (existingFile) {
              await supabase
                .from('order_shipping_files')
                .update({
                  file_name: `etiqueta-${mlOrderIdStr}.pdf`,
                  file_size: labelBytes.byteLength,
                  uploaded_at: new Date().toISOString(),
                })
                .eq('id', existingFile.id);
            } else {
              await supabase
                .from('order_shipping_files')
                .insert({
                  order_id: orderRecord.id,
                  file_name: `etiqueta-${mlOrderIdStr}.pdf`,
                  file_path: filePath,
                  file_size: labelBytes.byteLength,
                  uploaded_at: new Date().toISOString(),
                });
            }

            labelDownloaded = true;
          }
        } else {
          const errText = await labelRes.text().catch(() => '');
          console.warn(`[ml-order-webhook] Mercado Livre etiqueta HTTP ${labelRes.status}:`, errText);
          if (errText.includes('NOT_PRINTABLE_STATUS') || errText.includes('not_printable')) {
            labelMessage = 'O Mercado Livre informou que a remessa ainda não está liberada para impressão (aguardando conferência/liberação no ML).';
          } else if (errText.includes('status is delivered')) {
            labelMessage = 'Remessa já entregue no Mercado Livre.';
          } else {
            labelMessage = `Etiqueta não liberada no Mercado Livre no momento (Status: ${shData?.status || 'pendente'}).`;
          }
        }
      }
    } catch (e: any) {
      console.warn(`[ml-order-webhook] Erro ao baixar etiqueta no repair:`, e);
      labelMessage = 'Não foi possível conectar ao Mercado Livre para baixar a etiqueta.';
    }
  } else {
    labelMessage = 'Este pedido não possui identificador de remessa (Mercado Envios) vinculado no Mercado Livre.';
  }

  // 1.5 Extrair dados do comprador/endereço
  const buyerName = (
    mlOrder.shipping?.receiver_address?.receiver_name ||
    mlOrder.receiver_address?.receiver_name ||
    `${mlOrder.buyer?.first_name || ''} ${mlOrder.buyer?.last_name || ''}`.trim() ||
    mlOrder.buyer?.nickname ||
    orderRecord.shipping_address?.name ||
    'Cliente Mercado Livre'
  );
  const receiverAddress = mlOrder.shipping?.receiver_address || mlOrder.receiver_address;
  const shippingAddressPayload = {
    name: buyerName,
    email: mlOrder.buyer?.email || orderRecord.shipping_address?.email || null,
    phone: mlOrder.buyer?.phone?.number || orderRecord.shipping_address?.phone || null,
    cpf: mlOrder.buyer?.billing_info?.doc_number || orderRecord.shipping_address?.cpf || null,
    receiver_name: receiverAddress?.receiver_name || buyerName,
    street: receiverAddress?.street_name || orderRecord.shipping_address?.street || null,
    number: receiverAddress?.street_number || orderRecord.shipping_address?.number || null,
    city: receiverAddress?.city?.name || orderRecord.shipping_address?.city || null,
    state: receiverAddress?.state?.name || orderRecord.shipping_address?.state || null,
    zip_code: receiverAddress?.zip_code || orderRecord.shipping_address?.zip_code || null,
    neighborhood: receiverAddress?.neighborhood?.name || orderRecord.shipping_address?.neighborhood || null,
    comment: receiverAddress?.comment || orderRecord.shipping_address?.comment || null,
  };

  // 2. Recalcular itens e custo real do fornecedor e da Lojafy
  const orderItems = mlOrder.order_items ?? [];
  let totalSupplierCost = 0;
  let totalResellerCost = 0;
  let primarySupplierId: string | null = null;
  const compiledItems: any[] = [];

  for (const item of orderItems) {
    const mlItemId = item.item?.id ?? null;
    const { product: matchedProd, bundleQuantity, adSku } = await resolveMatchedProduct(item, mlItemId, resellerUserId);

    const rawSku = (
      item.item?.seller_sku ||
      item.item?.seller_custom_field ||
      item.item?.variation_attributes?.find((a: any) => a.id === 'SELLER_SKU')?.value_name ||
      ''
    ).trim() || null;

    const unitPrice = Number(item.unit_price ?? 0);
    const marketplaceQuantity = Number(item.quantity ?? 1);
    const quantity = marketplaceQuantity * bundleQuantity;
    const productUnitPrice = unitPrice / bundleQuantity;
    const costPrice = Number(matchedProd?.cost_price ?? 0);
    const resellerPrice = Number(matchedProd?.price ?? costPrice);
    const itemTotalCost = Math.round(costPrice * quantity * 100) / 100;
    const itemTotalResellerCost = Math.round(resellerPrice * quantity * 100) / 100;
    totalSupplierCost += itemTotalCost;
    totalResellerCost += itemTotalResellerCost;
    if (matchedProd?.supplier_id && !primarySupplierId) primarySupplierId = matchedProd.supplier_id;

    compiledItems.push({
      productId: matchedProd?.id ?? null,
      name: matchedProd?.name || item.item?.title || 'Produto Mercado Livre',
      sku: matchedProd?.sku || rawSku || null,
      quantity,
      unitPrice: productUnitPrice,
      marketplaceQuantity,
      bundleQuantity,
      adSku,
      costPrice,
      resellerPrice,
      totalCost: itemTotalCost,
      totalResellerCost: itemTotalResellerCost,
      supplierId: matchedProd?.supplier_id ?? null,
      mlItemId: item.item?.id ?? null,
      imageUrl: matchedProd?.image_url || matchedProd?.images?.[0] || null,
    });
  }

  totalSupplierCost = Math.round(totalSupplierCost * 100) / 100;
  totalResellerCost = Math.round(totalResellerCost * 100) / 100;

  // Atualizar itens do pedido no banco — somente enquanto o pedido não tem fulfillment
  // (apagar itens com fulfillment criado removeria os itens do fornecedor em cascata).
  const { count: fulfillmentCount } = await supabase
    .from('supplier_fulfillments')
    .select('id', { count: 'exact', head: true })
    .eq('order_id', orderRecord.id);
  const allItemsMapped = compiledItems.length > 0 && compiledItems.every((ci) => !!ci.productId);

  if (allItemsMapped && !fulfillmentCount) {
    await supabase.from('order_items').delete().eq('order_id', orderRecord.id);
    for (const ci of compiledItems) {
      await supabase.from('order_items').insert({
        order_id: orderRecord.id,
        product_id: ci.productId,
        quantity: ci.quantity,
        unit_price: ci.unitPrice,
        total_price: Math.round(ci.unitPrice * ci.quantity * 100) / 100,
        supplier_id: ci.supplierId,
        supplier_unit_cost: ci.costPrice,
        supplier_total_cost: ci.totalCost,
        product_snapshot: {
          name: ci.name,
          sku: ci.sku,
          ad_sku: ci.adSku,
          bundle_quantity: ci.bundleQuantity,
          marketplace_quantity: ci.marketplaceQuantity,
          ml_item_id: ci.mlItemId,
          cost_price: ci.costPrice,
          price: ci.resellerPrice,
          image_url: ci.imageUrl,
        },
      });
    }
  }

  // 3. Status a partir da remessa. O PAGAMENTO À LOJAFY NUNCA é alterado aqui:
  //    venda paga no ML não significa que o parceiro pagou o fulfillment.
  const isPaidToLojafy = orderRecord.payment_status === 'paid';
  const STATUS_KEYS: Record<string, string> = {
    'Pedido Pago': 'pago',
    'Pedido Recebido': 'recebido',
    'Ag Liberação de Etiqueta': 'ag_liberacao_etiqueta',
    'Pedido Enviado': 'enviado',
    'Finalizado': 'finalizado',
  };
  let finalStatus: string = STATUS_KEYS[orderRecord.status] ?? orderRecord.status;

  if (isPaidToLojafy) {
    if (isDelivered) finalStatus = 'finalizado';
    else if (isShipped && !['finalizado', 'devolucao_andamento'].includes(finalStatus)) finalStatus = 'enviado';
    // etiqueta disponível: o trigger move ag_liberacao_etiqueta -> pago
  } else if ((isDelivered || isShipped) && !['pendencia', 'cancelado'].includes(finalStatus)) {
    // Revalida o pagamento antes de abrir pendência (pode ter sido pago durante o reparo)
    const { data: freshPay } = await supabase.from('orders').select('payment_status').eq('id', orderRecord.id).maybeSingle();
    if (freshPay?.payment_status !== 'paid') await flagOrderPendencia(supabase, orderRecord.id, 'enviado_sem_pagamento', {
      status_remessa_ml: isDelivered ? 'delivered' : 'shipped',
      payment_status: orderRecord.payment_status,
    }, 'Pedido despachado no ML sem pagamento à Lojafy');
    finalStatus = STATUS_KEYS[orderRecord.status] ?? orderRecord.status; // status gravado pela pendência
  }

  // Extrair tarifas reais do Mercado Livre/Mercado Pago
  let totalMarketplaceFee = 0;
  for (const p of mlOrder.payments || []) {
    if (p.status === 'approved' || p.status === 'accredited') {
      totalMarketplaceFee += Number(p.marketplace_fee || 0);
    }
  }
  if (totalMarketplaceFee <= 0 && Array.isArray(mlOrder.order_items)) {
    for (const it of mlOrder.order_items) {
      totalMarketplaceFee += Number(it.sale_fee || 0) * Number(it.quantity || 1);
    }
  }
  totalMarketplaceFee = Math.round(totalMarketplaceFee * 100) / 100;

  const remainingPixAmount = Number(orderRecord.pix_amount ?? 0);
  const notesSummary = `Pedido via Mercado Livre #${mlOrderIdStr}. Taxas ML: R$ ${totalMarketplaceFee.toFixed(2)} | Custo Lojafy: R$ ${totalResellerCost.toFixed(2)} | Custo Fornecedor: R$ ${totalSupplierCost.toFixed(2)}`;

  const repairUpdate: Record<string, unknown> = {
    tax_amount: totalMarketplaceFee,
    ml_shipment_id: shipmentId ? String(shipmentId) : orderRecord.ml_shipment_id,
    ml_label_url: publicLabelUrl,
    tracking_code: trackingCode,
    shipping_address: shippingAddressPayload,
    has_shipping_file: !!publicLabelUrl,
    notes: notesSummary,
    updated_at: new Date().toISOString(),
  };
  // Custo só é recalculado antes de qualquer cobrança (pedido da esteira ainda sem débito/PIX,
  // ex.: pendência por produto não vinculado). Pedidos antigos não entram na esteira por aqui.
  if (
    !isPaidToLojafy && totalResellerCost > 0 &&
    orderRecord.fulfillment_amount != null &&
    Number(orderRecord.wallet_deducted ?? 0) === 0 &&
    !orderRecord.pix_qr_code
  ) {
    repairUpdate.fulfillment_amount = round2(totalResellerCost);
  }

  await supabase.from('orders').update(repairUpdate).eq('id', orderRecord.id);

  // Status só muda se o pedido não mudou durante o reparo (evita sobrescrever pagamento/cancelamento)
  const originalStatus = orderRecord.status;
  if (finalStatus !== originalStatus && finalStatus !== 'pendencia') {
    await supabase.from('orders')
      .update({ status: finalStatus, updated_at: new Date().toISOString() })
      .eq('id', orderRecord.id)
      .eq('status', originalStatus)
      .eq('payment_status', orderRecord.payment_status);
  }

  console.log(`✅ [ml-order-webhook] Pedido #${orderRecord.order_number} reparado! Status: ${finalStatus}, Custo: R$ ${totalSupplierCost}, Pix: R$ ${remainingPixAmount}, Etiqueta: ${!!publicLabelUrl}`);

  return {
    label_downloaded: labelDownloaded,
    label_status: labelStatus,
    label_message: labelMessage,
  };
}

/**
 * Identifica e arquiva pedidos duplicados do Mercado Livre,
 * mantendo apenas o mais completo (com etiqueta/pago) e arquivando os excedentes.
 */
async function archiveDuplicateMlOrders(
  supabaseClient: any
): Promise<{ archivedCount: number; archivedOrders: string[] }> {
  try {
    const { data: activeOrders, error } = await supabaseClient
      .from('orders')
      .select('id, order_number, ml_order_id, ml_shipment_id, payment_id, status, payment_status, ml_label_url, has_shipping_file, created_at')
      .not('ml_order_id', 'is', null)
      .or('is_archived.is.null,is_archived.eq.false')
      .order('created_at', { ascending: false });

    if (error) {
      console.warn('[ml-order-webhook] Erro ao buscar pedidos para arquivamento:', error);
      return { archivedCount: 0, archivedOrders: [], query_error: error };
    }

    if (!activeOrders || activeOrders.length === 0) {
      return { archivedCount: 0, archivedOrders: [], query_error: null, total_found: 0 };
    }

    const groups = new Map<string, any[]>();
    for (const ord of activeOrders) {
      const key = String(ord.ml_order_id).trim();
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(ord);
    }

    const archivedOrders: string[] = [];
    for (const [mlId, ordersInGroup] of groups.entries()) {
      if (ordersInGroup.length <= 1) continue;

      // Ordena para determinar qual manter ativo:
      // 1. Quem tem etiqueta anexada ou ml_label_url
      // 2. Quem tem status avançado / pago
      // 3. Mais recente
      ordersInGroup.sort((a, b) => {
        const aHasLabel = !!(a.ml_label_url || a.has_shipping_file);
        const bHasLabel = !!(b.ml_label_url || b.has_shipping_file);
        if (aHasLabel !== bHasLabel) return aHasLabel ? -1 : 1;

        const aIsPaid = a.payment_status === 'paid' || (a.status !== 'pendente' && a.status !== 'Novo Pedido');
        const bIsPaid = b.payment_status === 'paid' || (b.status !== 'pendente' && b.status !== 'Novo Pedido');
        if (aIsPaid !== bIsPaid) return aIsPaid ? -1 : 1;

        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      });

      const keeper = ordersInGroup[0];
      const duplicates = ordersInGroup.slice(1);

      for (const dup of duplicates) {
        const isUnpaid = dup.payment_status !== 'paid' && (dup.status === 'pendente' || dup.status === 'Novo Pedido');
        await supabaseClient
          .from('orders')
          .update({
            is_archived: true,
            archived_at: new Date().toISOString(),
            archived_reason: `Pedido duplicado do Mercado Livre (ML #${mlId}) - Mantido Pedido #${keeper.order_number}`,
            archived_type: 'auto',
            status: isUnpaid ? 'cancelado' : dup.status,
          })
          .eq('id', dup.id);

        archivedOrders.push(dup.order_number);
        console.log(`[ml-order-webhook] Pedido duplicado #${dup.order_number} arquivado (ML #${mlId}, mantido #${keeper.order_number})`);
      }
    }

    return { archivedCount: archivedOrders.length, archivedOrders };
  } catch (err: any) {
    console.warn('[ml-order-webhook] Erro ao arquivar pedidos duplicados:', err);
    return { archivedCount: 0, archivedOrders: [] };
  }
}

/**
 * Processa um único pedido do Mercado Livre de forma ponta a ponta.
 */
async function processSingleMlOrder(
  mlOrderId: string,
  preferredUserId?: string | number | null
): Promise<{
  success: boolean;
  order_id?: string;
  order_number?: string;
  already_processed?: boolean;
  is_fully_paid?: boolean;
  wallet_deducted?: number;
  pix_amount_required?: number;
  has_shipping_label?: boolean;
  error?: string;
  details?: any;
}> {
  const mlOrderIdStr = String(mlOrderId).trim();

  // 1. Idempotência antecipada: verificar se já existe pedido ATIVO por ml_order_id, payment_id ou notes
  const { data: existingOrders } = await supabase
    .from('orders')
    .select('id, order_number, status, payment_status, ml_shipment_id, ml_order_id, tracking_code')
    .or(`payment_id.eq.ml_${mlOrderIdStr},ml_order_id.eq.${mlOrderIdStr},marketplace_order_id.eq.${mlOrderIdStr},notes.ilike.%#${mlOrderIdStr}%`)
    .or('is_archived.is.null,is_archived.eq.false')
    .order('created_at', { ascending: false })
    .limit(1);

  if (existingOrders && existingOrders.length > 0) {
    const existingOrder = existingOrders[0];
    console.log(`[ml-order-webhook] Pedido ML #${mlOrderIdStr} já existe: #${existingOrder.order_number}`);

    // Pedido já existe: a notificação pode ser um cancelamento no ML
    const existingSeller = await findSellerForOrder(mlOrderIdStr, preferredUserId);
    if (existingSeller?.mlOrder?.status === 'cancelled') {
      const { data: fullOrder } = await supabase.from('orders').select('*').eq('id', existingOrder.id).maybeSingle();
      const cancellation = fullOrder ? await handleMlCancellation(fullOrder, existingSeller.mlOrder) : null;
      return {
        success: true,
        already_processed: true,
        order_id: existingOrder.id,
        order_number: existingOrder.order_number,
        details: cancellation,
      };
    }

    // Venda ainda não paga sem rastreio: grava o rastreio quando a remessa do ML o libera e
    // confere se o parceiro já comprou essa etiqueta "por fora" (pedido manual pago).
    if (existingOrder.status === 'pendente' && existingOrder.payment_status !== 'paid' && !existingOrder.tracking_code && existingSeller) {
      const shipId = existingSeller.mlOrder?.shipping?.id ?? existingSeller.mlOrder?.shipping_id ?? existingOrder.ml_shipment_id;
      if (shipId) {
        try {
          const shRes = await fetch(`https://api.mercadolibre.com/shipments/${shipId}`, {
            headers: { 'Authorization': `Bearer ${existingSeller.accessToken}` },
          });
          const shData = shRes.ok ? await shRes.json() : null;
          const tracking = shData?.tracking_number ?? shData?.tracking_id ?? null;
          if (tracking) {
            await supabase.from('orders').update({
              tracking_code: String(tracking),
              ml_shipment_id: String(shipId),
            }).eq('id', existingOrder.id);
            await flagIfPaidManualDuplicate(supabase, { id: existingOrder.id, tracking_code: String(tracking) });
          }
        } catch (e) {
          console.warn(`[ml-order-webhook] Falha ao atualizar rastreio do pedido #${existingOrder.order_number}:`, e);
        }
      }
    }

    return {
      success: true,
      already_processed: true,
      order_id: existingOrder.id,
      order_number: existingOrder.order_number,
    };
  }

  // Localizar o revendedor/conta correspondente e os dados do pedido no Mercado Livre
  const sellerInfo = await findSellerForOrder(mlOrderIdStr, preferredUserId);
  if (!sellerInfo) {
    console.error('[ml-order-webhook] Pedido ML não encontrado em nenhuma conta conectada:', mlOrderIdStr);
    return {
      success: false,
      error: `Pedido #${mlOrderIdStr} não foi localizado em nenhuma conta Mercado Livre conectada`,
    };
  }

  const { accessToken, resellerUserId, mlOrder } = sellerInfo;

  // Determinar o identificador de referência que o revendedor vê no painel do ML (pack_id se houver, ou id)
  const packIdStr = mlOrder.pack_id ? String(mlOrder.pack_id) : null;
  const realOrderIdStr = String(mlOrder.id);
  const displayRef = packIdStr || realOrderIdStr;

  console.log(`[ml-order-webhook] Pedido ML recuperado. Ref: #${displayRef} (Order #${realOrderIdStr}). Status ML:`, mlOrder.status);

  // 2. Se for um carrinho/pack ou tiver pack_id, checar idempotência por ele e pelo order ID real
  const { data: checkExistingPack } = await supabase
    .from('orders')
    .select('id, order_number, status, payment_status, ml_shipment_id, ml_order_id')
    .or(`ml_order_id.eq.${displayRef},ml_order_id.eq.${realOrderIdStr},marketplace_order_id.eq.${displayRef},marketplace_order_id.eq.${realOrderIdStr},notes.ilike.%#${displayRef}%,notes.ilike.%#${realOrderIdStr}%`)
    .or('is_archived.is.null,is_archived.eq.false')
    .order('created_at', { ascending: false })
    .limit(1);

  if (checkExistingPack && checkExistingPack.length > 0) {
    const existingOrder = checkExistingPack[0];
    console.log(`[ml-order-webhook] Pedido ML #${displayRef} já existe no banco: #${existingOrder.order_number}`);
    if (mlOrder.status === 'cancelled') {
      const { data: fullOrder } = await supabase.from('orders').select('*').eq('id', existingOrder.id).maybeSingle();
      const cancellation = fullOrder ? await handleMlCancellation(fullOrder, mlOrder) : null;
      return { success: true, already_processed: true, order_id: existingOrder.id, order_number: existingOrder.order_number, details: cancellation };
    }
    return {
      success: true,
      already_processed: true,
      order_id: existingOrder.id,
      order_number: existingOrder.order_number,
    };
  }

  // 3. Checar idempotência pelo ID da remessa (shipping ID)
  const shipmentId = mlOrder.shipping?.id
    ?? mlOrder.shipping_id
    ?? mlOrder.shipments?.id
    ?? mlOrder.order_items?.[0]?.shipping?.id
    ?? mlOrder.order_items?.[0]?.shipment?.id
    ?? null;

  if (shipmentId) {
    const { data: checkExistingShipment } = await supabase
      .from('orders')
      .select('id, order_number, status, payment_status, ml_shipment_id, ml_order_id')
      .eq('ml_shipment_id', String(shipmentId))
      .or('is_archived.is.null,is_archived.eq.false')
      .limit(1);

    if (checkExistingShipment && checkExistingShipment.length > 0) {
      const existingOrder = checkExistingShipment[0];
      console.log(`[ml-order-webhook] Pedido ML com remessa #${shipmentId} já existe no banco: #${existingOrder.order_number}`);
      if (mlOrder.status === 'cancelled') {
        const { data: fullOrder } = await supabase.from('orders').select('*').eq('id', existingOrder.id).maybeSingle();
        const cancellation = fullOrder ? await handleMlCancellation(fullOrder, mlOrder) : null;
        return { success: true, already_processed: true, order_id: existingOrder.id, order_number: existingOrder.order_number, details: cancellation };
      }
      return {
        success: true,
        already_processed: true,
        order_id: existingOrder.id,
        order_number: existingOrder.order_number,
      };
    }
  }

  // Processar apenas pedidos pagos no Mercado Livre
  if (mlOrder.status !== 'paid') {
    console.log('[ml-order-webhook] Pedido ML ainda não está pago. Status:', mlOrder.status);
    return {
      success: true,
      already_processed: false,
      error: `Pedido ML ainda não está pago (status: ${mlOrder.status})`,
    };
  }

  // Extrair dados do comprador ML
  const buyer = mlOrder.buyer;
  const buyerName = `${buyer?.first_name ?? ''} ${buyer?.last_name ?? ''}`.trim() || 'Comprador Mercado Livre';
  const buyerEmail = buyer?.email ?? null;
  const buyerPhone = `${buyer?.phone?.area_code ?? ''} ${buyer?.phone?.number ?? ''}`.trim() || null;
  const buyerDoc = buyer?.billing_info?.doc_number ?? null;
  const receiverAddress = mlOrder.shipping?.receiver_address ?? null;
  const totalOrderAmount = Number(mlOrder.total_amount ?? 0);
  const orderItems = mlOrder.order_items ?? [];

  // Buscar perfil e loja do revendedor
  const { data: resellerProfile } = await supabase
    .from('profiles')
    .select('first_name, last_name, cpf, phone')
    .eq('user_id', resellerUserId)
    .maybeSingle();

  const { data: resellerStore } = await supabase
    .from('reseller_stores')
    .select('store_name')
    .eq('user_id', resellerUserId)
    .maybeSingle();

  let resellerEmail: string | null = null;
  try {
    const { data: authUser } = await supabase.auth.admin.getUserById(resellerUserId);
    resellerEmail = authUser?.user?.email ?? null;
  } catch {}

  // Identificar produtos catalogados e custos de fornecedor e Lojafy
  interface CompiledItem {
    productId: string | null;
    name: string;
    sku: string | null;
    quantity: number;
    marketplaceQuantity: number;
    bundleQuantity: number;
    adSku: string | null;
    unitPrice: number;
    costPrice: number;
    resellerPrice: number;
    totalCost: number;
    totalResellerCost: number;
    supplierId: string | null;
    mlItemId: string | null;
    imageUrl?: string | null;
  }

  const compiledItems: CompiledItem[] = [];
  let totalSupplierCost = 0;
  let totalResellerCost = 0;
  let primarySupplierId: string | null = null;

  for (const item of orderItems) {
    const mlItemId = item.item?.id ?? null;
    const unitPrice = Number(item.unit_price ?? 0);
    const { product: dbProduct, matchedBy, bundleQuantity, adSku } = await resolveMatchedProduct(item, mlItemId, resellerUserId);
    const marketplaceQuantity = Number(item.quantity ?? 1);
    const quantity = marketplaceQuantity * bundleQuantity;
    const productUnitPrice = unitPrice / bundleQuantity;
    const matchedProductId = dbProduct?.id ?? null;

    const rawSku = (
      item.item?.seller_sku ||
      item.item?.seller_custom_field ||
      item.item?.variation_attributes?.find((a: any) => a.id === 'SELLER_SKU')?.value_name ||
      ''
    ).trim() || null;

    let costPrice = 0;
    let resellerPrice = 0;
    let productName = item.item?.title || 'Produto Mercado Livre';
    let sku: string | null = rawSku;
    let supplierId: string | null = null;

    if (dbProduct) {
      productName = dbProduct.name;
      sku = dbProduct.sku || sku;
      costPrice = Number(dbProduct.cost_price ?? 0);
      resellerPrice = Number(dbProduct.price ?? costPrice);
      supplierId = dbProduct.supplier_id;
      if (supplierId && !primarySupplierId) primarySupplierId = supplierId;
    }

    const itemTotalCost = Math.round(costPrice * quantity * 100) / 100;
    const itemTotalResellerCost = Math.round(resellerPrice * quantity * 100) / 100;
    totalSupplierCost += itemTotalCost;
    totalResellerCost += itemTotalResellerCost;

    compiledItems.push({
      productId: matchedProductId,
      name: productName,
      sku,
      quantity,
      unitPrice: productUnitPrice,
      marketplaceQuantity,
      bundleQuantity,
      adSku,
      costPrice,
      resellerPrice,
      totalCost: itemTotalCost,
      totalResellerCost: itemTotalResellerCost,
      supplierId,
      mlItemId,
      imageUrl: dbProduct?.image_url || dbProduct?.images?.[0] || null,
    });
  }

  totalSupplierCost = Math.round(totalSupplierCost * 100) / 100;
  totalResellerCost = Math.round(totalResellerCost * 100) / 100;

  let supplierName: string | null = null;
  if (primarySupplierId) {
    const { data: supProfile } = await supabase
      .from('profiles')
      .select('first_name, last_name, company_name')
      .eq('user_id', primarySupplierId)
      .maybeSingle();
    supplierName = supProfile?.company_name || `${supProfile?.first_name || ''} ${supProfile?.last_name || ''}`.trim() || null;
  }

  // 4. Checagem pré-inserção para impedir condições de corrida entre requisições simultâneas
  const { data: preInsertCheck } = await supabase
    .from('orders')
    .select('id, order_number')
    .or(`ml_order_id.eq.${displayRef},ml_order_id.eq.${realOrderIdStr},payment_id.eq.ml_${displayRef},payment_id.eq.ml_${realOrderIdStr}${shipmentId ? `,ml_shipment_id.eq.${shipmentId}` : ''}`)
    .or('is_archived.is.null,is_archived.eq.false')
    .order('created_at', { ascending: false })
    .limit(1);

  if (preInsertCheck && preInsertCheck.length > 0) {
    const existingOrder = preInsertCheck[0];
    console.log(`[ml-order-webhook] Prevenção de concorrência: pedido ML #${displayRef} já inserido (#${existingOrder.order_number})`);
    return {
      success: true,
      already_processed: true,
      order_id: existingOrder.id,
      order_number: existingOrder.order_number,
    };
  }

  const { data: orderNumData } = await supabase.rpc('generate_order_number');
  const orderNumber = (orderNumData as string) || String(Date.now()).slice(-8);

  // O valor devido pelo parceiro é o custo do produto na Lojafy (totalResellerCost)
  const amountToCharge = round2(totalResellerCost > 0 ? totalResellerCost : totalSupplierCost);

  // Itens sem produto vinculado ao catálogo: o pedido vai para pendência (sem cobrar e
  // sem liberar ao fornecedor). Nunca usar um produto "qualquer" como substituto.
  const unmappedItems = compiledItems.filter((i) => !i.productId);

  const shippingAddressPayload = {
    name: buyerName,
    email: buyerEmail,
    phone: buyerPhone,
    cpf: buyerDoc,
    receiver_name: buyerName,
    street: receiverAddress?.street_name || null,
    number: receiverAddress?.street_number || null,
    city: receiverAddress?.city?.name || null,
    state: receiverAddress?.state?.name || null,
    zip_code: receiverAddress?.zip_code || null,
    neighborhood: receiverAddress?.neighborhood?.name || null,
    comment: receiverAddress?.comment || null,
  };

  // Extrair tarifas reais do Mercado Livre/Mercado Pago
  let totalMarketplaceFee = 0;
  for (const p of mlOrder.payments || []) {
    if (p.status === 'approved' || p.status === 'accredited') {
      totalMarketplaceFee += Number(p.marketplace_fee || 0);
    }
  }
  if (totalMarketplaceFee <= 0 && Array.isArray(mlOrder.order_items)) {
    for (const it of mlOrder.order_items) {
      totalMarketplaceFee += Number(it.sale_fee || 0) * Number(it.quantity || 1);
    }
  }
  totalMarketplaceFee = Math.round(totalMarketplaceFee * 100) / 100;

  const notesSummary = `Pedido via Mercado Livre #${displayRef} (ML Order #${realOrderIdStr}). Taxas ML: R$ ${totalMarketplaceFee.toFixed(2)} | Custo Lojafy: R$ ${totalResellerCost.toFixed(2)} | Custo Fornecedor: R$ ${totalSupplierCost.toFixed(2)}`;

  // O pedido nasce SEMPRE pendente. A cobrança (carteira/PIX) só acontece depois que
  // os itens estiverem gravados — é isso que garante o fulfillment do fornecedor.
  const { data: newOrder, error: orderError } = await supabase
    .from('orders')
    .insert({
      user_id: resellerUserId,
      reseller_id: resellerUserId,
      order_number: orderNumber,
      total_amount: totalOrderAmount,
      tax_amount: totalMarketplaceFee,
      payment_method: 'pix',
      payment_status: 'pending',
      status: 'pendente',
      payment_id: `ml_${displayRef}`,
      external_reference: `ml_pay_${orderNumber}`,
      ml_order_id: displayRef,
      shipping_address: shippingAddressPayload,
      notes: notesSummary,
      fulfillment_amount: amountToCharge,
      wallet_deducted: 0,
    })
    .select('id, order_number')
    .single();

  if (orderError || !newOrder) {
    const errText = String(orderError?.message || orderError?.details || '');
    if (errText.includes('DUPLICATE_ML_ORDER') || errText.includes('unq_active_orders_ml_order_id') || orderError?.code === '23505') {
      const { data: recoveredOrder } = await supabase
        .from('orders')
        .select('id, order_number')
        .or(`ml_order_id.eq.${displayRef},ml_order_id.eq.${realOrderIdStr}`)
        .or('is_archived.is.null,is_archived.eq.false')
        .order('created_at', { ascending: false })
        .limit(1);

      if (recoveredOrder && recoveredOrder.length > 0) {
        console.log(`[ml-order-webhook] Inserção duplicada evitada pelo banco. Pedido ativo existente: #${recoveredOrder[0].order_number}`);
        return {
          success: true,
          already_processed: true,
          order_id: recoveredOrder[0].id,
          order_number: recoveredOrder[0].order_number,
        };
      }
    }

    console.error('[ml-order-webhook] Falha ao criar pedido no banco:', orderError);
    return {
      success: false,
      error: 'Falha ao salvar pedido no banco de dados',
      details: orderError,
    };
  }

  const orderId = newOrder.id;

  // Itens do pedido (somente produtos vinculados) — erros são verificados
  const itemErrors: string[] = [];
  for (const item of compiledItems) {
    if (!item.productId) continue;
    const { error: itemErr } = await supabase.from('order_items').insert({
      order_id: orderId,
      product_id: item.productId,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      total_price: Math.round(item.unitPrice * item.quantity * 100) / 100,
      supplier_id: item.supplierId,
      supplier_unit_cost: item.costPrice,
      supplier_total_cost: item.totalCost,
      product_snapshot: {
        name: item.name,
        sku: item.sku,
        ad_sku: item.adSku,
        bundle_quantity: item.bundleQuantity,
        marketplace_quantity: item.marketplaceQuantity,
        ml_item_id: item.mlItemId,
        cost_price: item.costPrice,
        price: item.resellerPrice,
        image_url: item.imageUrl,
      },
    });
    if (itemErr) itemErrors.push(`${item.name}: ${itemErr.message}`);
  }

  await supabase.from('order_status_history').insert({
    order_id: orderId,
    status: 'pendente',
    notes: `Pedido ML #${displayRef} recebido (custo Lojafy R$ ${amountToCharge.toFixed(2)}).`,
  });

  let publicLabelUrl: string | null = null;
  let trackingCode: string | null = null;

  if (shipmentId) {
    try {
      console.log(`[ml-order-webhook] Buscando shipment ${shipmentId} no ML...`);
      const shipmentRes = await fetch(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
      });

      if (shipmentRes.ok) {
        const shipmentData = await shipmentRes.json();
        trackingCode = shipmentData.tracking_number ?? shipmentData.tracking_id ?? null;
      }

      const labelRes = await fetch(`https://api.mercadolibre.com/shipment_labels?shipment_ids=${shipmentId}&response_type=pdf`, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
      });

      if (labelRes.ok) {
        const labelBytes = await labelRes.arrayBuffer();
        const filePath = `labels/${resellerUserId}/${orderId}/etiqueta-${mlOrderIdStr}.pdf`;

        let targetBucket = 'shipping-labels';
        const uploadRes = await supabase.storage.from(targetBucket).upload(filePath, labelBytes, {
          contentType: 'application/pdf',
          upsert: true,
        });

        if (uploadRes.error) {
          const fbRes = await supabase.storage.from('shipping-files').upload(filePath, labelBytes, {
            contentType: 'application/pdf',
            upsert: true,
          });
          if (!fbRes.error) targetBucket = 'shipping-files';
        }

        const { data: signedData } = await supabase.storage
          .from(targetBucket)
          .createSignedUrl(filePath, 604800);

        publicLabelUrl = getPublicSignedUrl(signedData?.signedUrl) ?? null;

        await supabase.from('order_shipping_files').insert({
          order_id: orderId,
          file_name: `etiqueta-${mlOrderIdStr}.pdf`,
          file_path: filePath,
          file_size: labelBytes.byteLength,
          uploaded_at: new Date().toISOString(),
        });

        console.log(`[ml-order-webhook] ✅ Etiqueta PDF armazenada: ${filePath}`);
      } else {
        publicLabelUrl = null;
      }

      await supabase
        .from('orders')
        .update({
          ml_shipment_id: String(shipmentId),
          ml_label_url: publicLabelUrl,
          tracking_code: trackingCode,
          has_shipping_file: !!publicLabelUrl,
          shipping_label_status: publicLabelUrl ? 'ready' : 'pending',
        })
        .eq('id', orderId);

    } catch (labelErr) {
      console.error('[ml-order-webhook] Erro ao processar etiqueta ML:', labelErr);
    }
  }

  // Pendência (exige ação do admin) ou cobrança automática
  let settlement: { status: string; wallet_deducted?: number; pix_amount?: number } = { status: 'skipped' };
  if (unmappedItems.length > 0 || itemErrors.length > 0) {
    await flagOrderPendencia(
      supabase,
      orderId,
      unmappedItems.length > 0 ? 'produto_nao_mapeado' : 'falha_itens',
      {
        itens_nao_mapeados: unmappedItems.map((i) => ({ titulo: i.name, sku: i.sku, ml_item_id: i.mlItemId, quantidade: i.quantity })),
        erros: itemErrors,
      },
      unmappedItems.length > 0 ? 'Venda ML com produto não vinculado ao catálogo' : 'Falha ao gravar itens do pedido',
    );
    settlement = { status: 'pendencia' };
  } else if (await flagIfPaidManualDuplicate(supabase, { id: orderId, tracking_code: trackingCode })) {
    // Parceiro já comprou esta venda pelo checkout com a mesma etiqueta: não cobrar de novo
    settlement = { status: 'pendencia' };
  } else {
    try {
      settlement = await settleMlOrder(orderId);
    } catch (settleErr: any) {
      console.error('[ml-order-webhook] Falha na cobrança do pedido:', settleErr);
      await flagOrderPendencia(supabase, orderId, 'falha_cobranca', { erro: settleErr?.message || String(settleErr) },
        'Falha ao cobrar o pedido (carteira/PIX)');
      settlement = { status: 'pendencia' };
    }
  }

  // order.created (contrato existente com o CRM) — já com PIX e etiqueta quando houver
  try {
    await supabase.functions.invoke('dispatch-webhook', {
      body: { event_type: 'order.created', order_id: orderId },
    });
  } catch (whErr) {
    console.warn('[ml-order-webhook] Falha não bloqueante ao disparar webhook order.created:', whErr);
  }

  return {
    success: true,
    order_id: orderId,
    order_number: newOrder.order_number,
    is_fully_paid: settlement.status === 'paid',
    wallet_deducted: settlement.wallet_deducted ?? 0,
    pix_amount_required: settlement.pix_amount ?? 0,
    has_shipping_label: !!publicLabelUrl,
    details: { settlement: settlement.status },
  };
}

/**
 * Sincroniza os pedidos recentes de um revendedor buscando direto na API do Mercado Livre.
 * Também repara automaticamente pedidos pré-existentes que faltem etiqueta ou cálculo de custo.
 */
async function syncResellerRecentOrders(resellerUserId: string) {
  console.log(`[ml-order-webhook] Sincronizando pedidos recentes do revendedor: ${resellerUserId}`);

  const { data: intg, error } = await supabase
    .from('mercadolivre_integrations')
    .select('user_id, ml_user_id, access_token, refresh_token, expires_at')
    .eq('user_id', resellerUserId)
    .eq('is_active', true)
    .single();

  if (error || !intg) {
    throw new Error('Integração do Mercado Livre não encontrada ou inativa para este revendedor.');
  }

  const token = await getValidTokenForIntegration(intg);

  let mlUserId = intg.ml_user_id;
  if (!mlUserId) {
    try {
      const meRes = await fetch('https://api.mercadolibre.com/users/me', {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (meRes.ok) {
        const meData = await meRes.json();
        mlUserId = meData.id;
        await supabase
          .from('mercadolivre_integrations')
          .update({ ml_user_id: mlUserId, updated_at: new Date().toISOString() })
          .eq('user_id', resellerUserId);
      }
    } catch (meErr) {
      console.warn('[ml-order-webhook] Falha ao obter /users/me:', meErr);
    }
  }

  if (!mlUserId) {
    throw new Error('Não foi possível identificar o ID do vendedor no Mercado Livre.');
  }

  // 1. Reparar pedidos existentes que estejam sem etiqueta ou com custo zerado
  const { data: existingUserOrders } = await supabase
    .from('orders')
    .select('*')
    .eq('reseller_id', resellerUserId)
    .not('ml_order_id', 'is', null);

  for (const existingOrd of existingUserOrders || []) {
    if (!existingOrd.ml_shipment_id || existingOrd.notes?.includes('Custo Fornecedor: R$ 0.00')) {
      try {
        await repairExistingOrder(existingOrd, resellerUserId);
      } catch (repErr) {
        console.warn(`[ml-order-webhook] Erro no auto-repair do pedido #${existingOrd.order_number}:`, repErr);
      }
    }
  }

  // 2. Buscar pedidos recentes no Mercado Livre (últimos 50 pedidos pagos)
  const searchUrl = `https://api.mercadolibre.com/orders/search?seller=${mlUserId}&order.status=paid&sort=date_desc&limit=50`;
  const searchRes = await fetch(searchUrl, {
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (!searchRes.ok) {
    const errText = await searchRes.text();
    throw new Error(`Falha ao buscar pedidos no Mercado Livre: ${searchRes.status} ${errText}`);
  }

  const searchData = await searchRes.json();
  const mlOrders = searchData.results || [];
  console.log(`[ml-order-webhook] Encontrados ${mlOrders.length} pedidos no Mercado Livre para o usuário ${mlUserId}`);

  let imported = 0;
  let alreadyExisted = 0;
  const errors: string[] = [];

  for (const order of mlOrders) {
    const orderIdStr = String(order.id);
    try {
      const result = await processSingleMlOrder(orderIdStr, resellerUserId);
      if (result.already_processed) {
        alreadyExisted++;
      } else if (result.success) {
        imported++;
      } else if (result.error) {
        errors.push(`Pedido #${orderIdStr}: ${result.error}`);
      }
    } catch (orderErr: any) {
      errors.push(`Pedido #${orderIdStr}: ${orderErr.message}`);
    }
  }

  return {
    total_found: mlOrders.length,
    imported,
    already_existed: alreadyExisted,
    errors,
  };
}

/**
 * Sincroniza pedidos recentes de todas as contas ativas do Mercado Livre.
 */
async function syncAllRecentOrders() {
  const { data: allIntegrations, error } = await supabase
    .from('mercadolivre_integrations')
    .select('user_id')
    .eq('is_active', true);

  if (error || !allIntegrations) {
    throw new Error(`Erro ao buscar integrações ativas: ${error?.message}`);
  }

  const results: Record<string, any> = {};
  let totalImported = 0;
  let totalFound = 0;

  for (const intg of allIntegrations) {
    try {
      const res = await syncResellerRecentOrders(intg.user_id);
      results[intg.user_id] = res;
      totalImported += res.imported;
      totalFound += res.total_found;
    } catch (err: any) {
      results[intg.user_id] = { error: err.message };
    }
  }

  return {
    total_accounts: allIntegrations.length,
    total_orders_found: totalFound,
    total_imported: totalImported,
    details: results,
  };
}

/**
 * Sincroniza periodicamente ou sob demanda etiquetas pendentes do Mercado Livre.
 * Busca pedidos sem etiqueta, consulta a API do ML para saber se a remessa já está liberada (ready_to_print),
 * baixa o PDF, anexa ao pedido e avança o status operacional se o pedido já estiver pago.
 */
async function syncPendingLabels(options?: { resellerUserId?: string; orderId?: string }) {
  console.log('[ml-order-webhook] Iniciando syncPendingLabels...', options);

  let query = supabase
    .from('orders')
    .select('id, order_number, reseller_id, ml_order_id, ml_shipment_id, status, payment_status, created_at, has_shipping_file, ml_label_url, tracking_code, tracking_number')
    .not('ml_order_id', 'is', null)
    .not('status', 'in', '("cancelado","finalizado")')
    .order('created_at', { ascending: false })
    .limit(60);

  if (options?.orderId) {
    query = query.eq('id', options.orderId);
  } else if (options?.resellerUserId) {
    query = query.eq('reseller_id', options.resellerUserId);
  } else {
    // Apenas pedidos que realmente ainda não têm arquivo de etiqueta válido
    query = query.or('has_shipping_file.eq.false,ml_label_url.is.null');
  }

  const { data: pendingOrders, error: pError } = await query;
  if (pError || !pendingOrders) {
    console.error('[ml-order-webhook] Erro ao buscar pedidos pendentes de etiqueta:', pError);
    return { success: false, error: pError?.message };
  }

  console.log(`[ml-order-webhook] Encontrados ${pendingOrders.length} pedidos para checar etiquetas.`);

  // Cache de tokens por reseller
  const tokenMap = new Map<string, string>();
  let checked = 0;
  let downloaded = 0;
  let advancedToPaid = 0;
  let notReadyCount = 0;
  const errors: string[] = [];

  for (const ord of pendingOrders) {
    checked++;
    const resellerUserId = ord.reseller_id;
    if (!resellerUserId) continue;

    let token = tokenMap.get(resellerUserId);
    if (!token) {
      const { data: intg } = await supabase
        .from('mercadolivre_integrations')
        .select('user_id, ml_user_id, access_token, refresh_token, expires_at')
        .eq('user_id', resellerUserId)
        .eq('is_active', true)
        .maybeSingle();

      if (intg) {
        token = await getValidTokenForIntegration(intg);
        tokenMap.set(resellerUserId, token);
      }
    }

    if (!token) {
      errors.push(`Sem integração ativa para revendedor ${resellerUserId}`);
      continue;
    }

    let shipmentId = ord.ml_shipment_id;
    const mlOrderIdStr = String(ord.ml_order_id);

    // Se não tiver shipment_id gravado, busca no pedido do Mercado Livre
    if (!shipmentId) {
      try {
        const mlOrder = await fetchOrderOrPack(mlOrderIdStr, token);
        if (mlOrder) {
          shipmentId = mlOrder.shipping?.id
            ?? mlOrder.shipping_id
            ?? mlOrder.shipments?.id
            ?? mlOrder.order_items?.[0]?.shipping?.id
            ?? mlOrder.order_items?.[0]?.shipment?.id
            ?? null;

          if (shipmentId) {
            await supabase.from('orders').update({ ml_shipment_id: String(shipmentId) }).eq('id', ord.id);
          }
        }
      } catch (err: any) {
        console.warn(`[ml-order-webhook] Erro ao buscar shipment_id do pedido #${ord.order_number}:`, err);
      }
    }

    if (!shipmentId) {
      notReadyCount++;
      continue;
    }

    // Consulta status da remessa no Mercado Livre
    try {
      const shRes = await fetch(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });

      if (!shRes.ok) {
        notReadyCount++;
        continue;
      }

      const shData = await shRes.json();
      const trackingCode = shData.tracking_number ?? shData.tracking_id ?? ord.tracking_code;

      // Tenta baixar a etiqueta se estiver pronta
      const labelRes = await fetch(`https://api.mercadolibre.com/shipment_labels?shipment_ids=${shipmentId}&response_type=pdf`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });

      if (!labelRes.ok) {
        notReadyCount++;
        continue; // Etiqueta ainda não foi liberada pelo ML (NOT_PRINTABLE_STATUS)
      }

      // Etiqueta liberada e baixada com sucesso!
      const labelBytes = await labelRes.arrayBuffer();
      const filePath = `labels/${resellerUserId}/${ord.id}/etiqueta-${mlOrderIdStr}.pdf`;
      let targetBucket = 'shipping-labels';

      const uploadRes = await supabase.storage.from(targetBucket).upload(filePath, labelBytes, {
        contentType: 'application/pdf',
        upsert: true,
      });

      if (uploadRes.error) {
        const fbRes = await supabase.storage.from('shipping-files').upload(filePath, labelBytes, {
          contentType: 'application/pdf',
          upsert: true,
        });
        if (!fbRes.error) targetBucket = 'shipping-files';
      }

      const { data: signedData } = await supabase.storage
        .from(targetBucket)
        .createSignedUrl(filePath, 604800);

      const publicLabelUrl = getPublicSignedUrl(signedData?.signedUrl) ?? null;

      const { data: existingFile } = await supabase
        .from('order_shipping_files')
        .select('id')
        .eq('order_id', ord.id)
        .eq('file_path', filePath)
        .maybeSingle();

      if (existingFile) {
        await supabase
          .from('order_shipping_files')
          .update({
            file_name: `etiqueta-${mlOrderIdStr}.pdf`,
            file_size: labelBytes.byteLength,
            uploaded_at: new Date().toISOString(),
          })
          .eq('id', existingFile.id);
      } else {
        await supabase
          .from('order_shipping_files')
          .insert({
            order_id: ord.id,
            file_name: `etiqueta-${mlOrderIdStr}.pdf`,
            file_path: filePath,
            file_size: labelBytes.byteLength,
            uploaded_at: new Date().toISOString(),
          });
      }

      // Lógica de avanço de status
      let nextStatus = ord.status;

      // Etiqueta liberada: pago -> "aguardando recebimento da expedição" (status 'pago').
      // "recebido" só quando o fornecedor confirma o recebimento.
      if (ord.payment_status === 'paid' && ['ag_liberacao_etiqueta', 'Ag Liberação de Etiqueta', 'pendente'].includes(ord.status)) {
        nextStatus = 'pago';
        advancedToPaid++;
      }

      await supabase
        .from('orders')
        .update({
          has_shipping_file: true,
          ml_label_url: publicLabelUrl,
          ml_shipment_id: String(shipmentId),
          tracking_code: trackingCode,
          tracking_number: trackingCode,
          shipping_label_status: 'ready',
          status: nextStatus,
          updated_at: new Date().toISOString(),
        })
        .eq('id', ord.id);

      await supabase.from('order_status_history').insert({
        order_id: ord.id,
        status: nextStatus,
        notes: ord.payment_status === 'paid'
          ? `Etiqueta sincronizada automaticamente do Mercado Livre. Pedido pago e pronto para separação/envio.`
          : `Etiqueta sincronizada automaticamente do Mercado Livre. Aguardando confirmação do pagamento Pix do revendedor.`,
      });

      downloaded++;
      console.log(`[ml-order-webhook] ✅ Pedido #${ord.order_number} teve etiqueta sincronizada com sucesso!`);

      // Disparar webhook order.updated com event_reason: 'shipping_label_attached'
      try {
        console.log(`[ml-order-webhook] Disparando webhook order.updated (shipping_label_attached) para pedido ${ord.id}`);
        await supabase.functions.invoke('dispatch-webhook', {
          body: {
            event_type: 'order.updated',
            order_id: ord.id,
            event_reason: 'shipping_label_attached',
            changes: {
              shipping_label: {
                attached: true,
                file_name: `etiqueta-${mlOrderIdStr}.pdf`,
                download_url: publicLabelUrl,
                tracking_code: trackingCode,
                carrier: 'Mercado Envios',
              },
              previous_status: ord.status,
              current_status: nextStatus,
            },
          },
        });
      } catch (whErr) {
        console.warn('[ml-order-webhook] Falha não bloqueante ao disparar webhook order.updated:', whErr);
      }
    } catch (err: any) {
      console.error(`[ml-order-webhook] Erro ao sincronizar etiqueta do pedido #${ord.order_number}:`, err);
      errors.push(`Pedido #${ord.order_number}: ${err.message}`);
    }
  }

  return {
    checked,
    downloaded,
    advancedToPaid,
    notReadyCount,
    errors,
  };
}

// =============================================================================
// Esteira fechada de pedidos ML — helpers
// =============================================================================

const round2 = (v: number) => Math.round(v * 100) / 100;
const moneyBR = (v: number) => Number(v || 0).toFixed(2).replace('.', ',');

async function isSuperAdminRequest(req: Request): Promise<boolean> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return false;
  try {
    const { data } = await supabase.auth.getUser(auth.slice(7));
    if (!data?.user?.id) return false;
    const { data: prof } = await supabase.from('profiles').select('role').eq('user_id', data.user.id).maybeSingle();
    return prof?.role === 'super_admin';
  } catch {
    return false;
  }
}

/** Integrações candidatas para uma notificação: primeiro a conta dona (ml_user_id), senão todas. */
async function getIntegrationsForNotification(mlUserId?: string | number | null) {
  const cols = 'user_id, ml_user_id, access_token, refresh_token, expires_at';
  if (mlUserId) {
    const { data: own } = await supabase
      .from('mercadolivre_integrations')
      .select(cols)
      .eq('is_active', true)
      .eq('ml_user_id', String(mlUserId));
    if (own && own.length > 0) return own;
  }
  const { data: all } = await supabase.from('mercadolivre_integrations').select(cols).eq('is_active', true);
  return all ?? [];
}

async function findOrderByMlRef(ref: string) {
  const { data } = await supabase
    .from('orders')
    .select('*')
    .or(`ml_order_id.eq.${ref},marketplace_order_id.eq.${ref},notes.ilike.%#${ref}%`)
    .or('is_archived.is.null,is_archived.eq.false')
    .order('created_at', { ascending: false })
    .limit(1);
  return data?.[0] ?? null;
}

const MAX_EVENT_ATTEMPTS = 6;
const RETRY_DELAYS_MIN = [2, 5, 15, 30, 60, 120];

/** Processa uma notificação registrada em ml_webhook_events e atualiza o status dela. */
async function runLoggedNotification(eventId: string, body: any) {
  const { data: evRow } = await supabase.from('ml_webhook_events').select('attempts').eq('id', eventId).maybeSingle();
  const attempts = Number(evRow?.attempts ?? 0) + 1;
  await supabase.from('ml_webhook_events').update({ status: 'processing', attempts }).eq('id', eventId);

  let result: any;
  let errorText: string | null = null;
  try {
    result = await handleMlNotification(body);
    if (result && result.success === false) errorText = String(result.error ?? 'Falha no processamento');
  } catch (err: any) {
    errorText = err?.message || String(err);
    result = { success: false, error: errorText };
  }

  const notPaidYet = !!result?.error && String(result.error).includes('ainda não está pago');
  let status: string;
  let nextRetry: string | null = null;
  if (!errorText || notPaidYet) {
    status = notPaidYet || result?.ignored_topic ? 'ignored' : 'processed';
  } else if (attempts < MAX_EVENT_ATTEMPTS) {
    status = 'retry';
    nextRetry = new Date(Date.now() + (RETRY_DELAYS_MIN[attempts - 1] ?? 120) * 60_000).toISOString();
  } else {
    status = 'failed';
  }

  await supabase.from('ml_webhook_events').update({
    status,
    last_error: notPaidYet ? null : errorText,
    result,
    order_id: typeof result?.order_id === 'string' ? result.order_id : null,
    next_retry_at: nextRetry,
    processed_at: new Date().toISOString(),
  }).eq('id', eventId);

  if (status === 'failed') {
    await enqueueAdminAlert(supabase, {
      titulo: 'Notificação do Mercado Livre falhou após várias tentativas',
      orderId: typeof result?.order_id === 'string' ? result.order_id : null,
      numeroPedidoMl: String(body?.resource ?? ''),
      detalhes: `Tópico: ${body?.topic}\nRecurso: ${body?.resource}\nTentativas: ${attempts}\nErro: ${errorText}`,
      dedupeKey: `ml-event-failed:${eventId}`,
    });
  }
  return result;
}

/** Roteia uma notificação do ML (orders_v2, shipments, claims). Retorna objeto (não Response). */
async function handleMlNotification(body: any): Promise<any> {
  const { topic, resource, user_id: mlUserId, seller_id: sellerId } = body;
  const ownerId = mlUserId || sellerId || null;

  if (topic === 'shipments') {
    const m = String(resource).match(/\/shipments\/(\d+)/);
    if (!m) return { ok: true, ignored_topic: 'shipments_invalid_resource' };
    const shipmentId = m[1];

    for (const intg of await getIntegrationsForNotification(ownerId)) {
      try {
        const token = await getValidTokenForIntegration(intg);
        const shRes = await fetch(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
          headers: { 'Authorization': `Bearer ${token}` },
        });
        if (!shRes.ok) continue;
        const shData = await shRes.json();
        if (shData.order_id) {
          console.log(`[ml-order-webhook] Shipment #${shipmentId} pertence ao pedido ML #${shData.order_id}`);
          return await processSingleMlOrder(String(shData.order_id), intg.user_id);
        }
      } catch (e) {
        console.warn('[ml-order-webhook] Erro ao consultar shipment:', e);
      }
    }
    return { ok: true, shipment_handled: false };
  }

  if (topic === 'claims') {
    const m = String(resource).match(/\/claims\/(\d+)/);
    if (!m) return { ok: true, ignored_topic: 'claims_invalid_resource' };
    const claimId = m[1];

    for (const intg of await getIntegrationsForNotification(ownerId)) {
      try {
        const token = await getValidTokenForIntegration(intg);
        const clRes = await fetch(`https://api.mercadolibre.com/v1/claims/${claimId}`, {
          headers: { 'Authorization': `Bearer ${token}` },
        });
        if (!clRes.ok) continue;
        const claimData = await clRes.json();
        const mlOrderId = claimData.resource_id ? String(claimData.resource_id) : null;
        if (!mlOrderId) continue;

        const ord = await findOrderByMlRef(mlOrderId);
        if (!ord) {
          return { ok: true, claim_handled: false, reason: 'pedido_nao_encontrado', ml_order_id: mlOrderId };
        }
        if (['devolucao_andamento', 'cancelado', 'cancelled'].includes(ord.status)) {
          return { ok: true, claim_handled: true, already: true, order_id: ord.id };
        }

        const claimReason = claimData.reason_id || claimData.type || 'Devolução/Reclamação iniciada no Mercado Livre';
        await supabase.from('orders').update({
          status: 'devolucao_andamento',
          devolucao_motivo: claimReason,
          devolucao_iniciada_em: new Date().toISOString(),
        }).eq('id', ord.id);

        const { data: existingTicket } = await supabase
          .from('order_tickets')
          .select('id')
          .eq('order_id', ord.id)
          .limit(1);
        if (!existingTicket || existingTicket.length === 0) {
          await supabase.from('order_tickets').insert({
            order_id: ord.id,
            ticket_number: `ML-CLAIM-${claimId}`,
            tipo: 'reembolso',
            status: 'aberto',
            reason: `[MERCADO LIVRE] Devolução/Reclamação aberta no ML (#${claimId}): ${claimReason}`,
            customer_id: ord.reseller_id,
            reseller_id: ord.reseller_id,
          });
        }

        await supabase.from('order_status_history').insert({
          order_id: ord.id,
          status: 'devolucao_andamento',
          notes: `Reclamação/Devolução detectada via Mercado Livre (#${claimId}). Pedido transferido automaticamente para Ocorrências.`,
        });

        await enqueueAdminAlert(supabase, {
          titulo: 'Reclamação/devolução aberta no Mercado Livre',
          orderId: ord.id,
          numeroPedido: ord.order_number,
          numeroPedidoMl: mlOrderId,
          detalhes: `Reclamação #${claimId}: ${claimReason}\nStatus anterior do pedido: ${ord.status}\nPagamento Lojafy: ${ord.payment_status}`,
          dedupeKey: `${ord.id}:claim:${claimId}`,
        });

        return { ok: true, claim_handled: true, ml_order_id: mlOrderId, order_id: ord.id };
      } catch (clErr) {
        console.warn('[ml-order-webhook] Erro ao processar claim:', clErr);
      }
    }
    return { ok: true, claim_handled: false };
  }

  if (topic !== 'orders_v2' && topic !== 'orders') {
    return { ok: true, ignored_topic: topic };
  }

  const orderIdMatch = String(resource).match(/\/orders\/(\d+)/);
  if (!orderIdMatch) return { ok: true, ignored_topic: 'orders_invalid_resource' };

  return await processSingleMlOrder(orderIdMatch[1], ownerId);
}

/** Valor que o parceiro paga à Lojafy pelo pedido (custo de fulfillment). */
function getChargedAmount(order: any): number {
  const stored = Number(order.fulfillment_amount ?? 0);
  if (stored > 0) return stored;
  const m = typeof order.notes === 'string' ? order.notes.match(/Custo Lojafy:\s*R\$\s*([0-9.,]+)/i) : null;
  return m ? Number(m[1].replace(',', '.')) : 0;
}

const SHIPPED_STATUSES = ['enviado', 'finalizado', 'Pedido Enviado', 'Finalizado', 'devolucao_andamento'];

/**
 * Venda cancelada no Mercado Livre:
 *  - não pago: cancela, invalida PIX, estorna abatimento parcial da carteira;
 *  - pago e não enviado: cancela fulfillments, estorna o valor pago na carteira, avisa fornecedor;
 *  - já enviado: fluxo de devolução (sem estorno automático) + alerta admin.
 */
async function handleMlCancellation(order: any, mlOrder: any, depth = 0): Promise<any> {
  if (['cancelado', 'cancelled'].includes(order.status)) {
    // Venda resolvida como duplicada: quem segue é o pedido manual pago com a mesma etiqueta.
    // Se o ML cancelar a venda, esse pedido manual não pode ser enviado.
    if (String(order.cancelamento_motivo ?? '').startsWith('Duplicado do pedido manual')) {
      await enqueueAdminAlert(supabase, {
        titulo: 'Venda ML cancelada — verificar o pedido manual vinculado',
        orderId: order.id,
        numeroPedido: order.order_number,
        numeroPedidoMl: order.ml_order_id,
        detalhes: `O Mercado Livre cancelou esta venda. Ela tinha sido tratada como duplicada (${order.cancelamento_motivo}). Bloqueie o envio e estorne o pedido manual, se ainda não foi enviado.`,
        dedupeKey: `${order.id}:ml-cancel-after-duplicate`,
      });
    }
    return { cancellation: 'already_canceled' };
  }

  const reason = mlOrder?.cancel_detail?.description || mlOrder?.cancel_detail?.code || 'Venda cancelada no Mercado Livre';
  const now = new Date().toISOString();

  if (SHIPPED_STATUSES.includes(order.status)) {
    if (order.status !== 'devolucao_andamento') {
      await supabase.from('orders').update({
        status: 'devolucao_andamento',
        devolucao_motivo: reason,
        devolucao_iniciada_em: now,
      }).eq('id', order.id);
      await supabase.from('order_status_history').insert({
        order_id: order.id,
        status: 'devolucao_andamento',
        notes: `Venda cancelada no ML após o envio (${reason}). Tratar devolução.`,
      });
    }
    await enqueueAdminAlert(supabase, {
      titulo: 'Venda cancelada no ML após o envio — tratar devolução',
      orderId: order.id,
      numeroPedido: order.order_number,
      numeroPedidoMl: order.ml_order_id,
      detalhes: `Motivo: ${reason}\nStatus do pedido: ${order.status}\nO estorno ao parceiro deve ser feito após o recebimento da devolução.`,
      dedupeKey: `${order.id}:ml-cancel-after-ship`,
    });
    return { cancellation: 'return_flow' };
  }

  const wasPaid = order.payment_status === 'paid';
  const refund = round2(wasPaid ? getChargedAmount(order) : Number(order.wallet_deducted ?? 0));

  const { data: canceledRow, error: cancelErr } = await supabase.from('orders').update({
    status: 'cancelado',
    payment_status: wasPaid ? 'refunded' : 'failed',
    cancelado_em: now,
    cancelamento_motivo: reason,
    pix_qr_code: null,
    pix_qr_code_base64: null,
    payment_expires_at: null,
    ...(refund > 0 ? { reembolsado_em: now, valor_reembolso: refund } : {}),
    updated_at: now,
  })
    .eq('id', order.id)
    .eq('payment_status', order.payment_status) // pagamento confirmado no meio do caminho? reavalia
    .select('id')
    .maybeSingle();

  if (cancelErr) throw new Error(`Falha ao cancelar pedido #${order.order_number}: ${cancelErr.message}`);
  if (!canceledRow) {
    if (depth >= 1) throw new Error(`Pedido #${order.order_number} mudou durante o cancelamento`);
    const { data: fresh } = await supabase.from('orders').select('*').eq('id', order.id).maybeSingle();
    return fresh ? await handleMlCancellation(fresh, mlOrder, depth + 1) : { cancellation: 'order_missing' };
  }

  if (wasPaid) {
    const { data: ffs } = await supabase
      .from('supplier_fulfillments')
      .select('id, status, supplier_user_id')
      .eq('order_id', order.id);
    for (const f of ffs || []) {
      if (['cancelled', 'shipped', 'in_transit', 'delivered', 'returned'].includes(f.status)) continue;
      const { error: fErr } = await supabase
        .from('supplier_fulfillments')
        .update({ status: 'cancelled', notes: `Cancelado: ${reason}` })
        .eq('id', f.id);
      if (fErr) console.warn('[ml-order-webhook] Falha ao cancelar fulfillment:', fErr);
      if (f.supplier_user_id) {
        await supabase.from('notifications').insert({
          user_id: f.supplier_user_id,
          title: '❌ Pedido cancelado — não enviar',
          message: `O pedido #${order.order_number} foi cancelado no Mercado Livre. Não separe/envie este pedido.`,
          type: 'order_canceled',
          action_url: '/supplier/pedidos',
          action_label: 'Ver Pedidos',
        });
      }
    }
  }

  await supabase.from('order_status_history').insert({
    order_id: order.id,
    status: 'cancelado',
    notes: `Venda cancelada no Mercado Livre (${reason}).${refund > 0 ? ` Estorno de R$ ${refund.toFixed(2)} na carteira.` : ''}`,
  });

  if (refund > 0) {
    const { error: crErr } = await supabase.rpc('ml_wallet_credit_for_order', {
      p_user_id: order.reseller_id || order.user_id,
      p_order_id: order.id,
      p_amount: refund,
      p_referencia_tipo: 'estorno_cancelamento_ml',
      p_descricao: `Estorno — venda cancelada no Mercado Livre — Pedido #${order.order_number}`,
    });
    if (crErr) {
      console.error('[ml-order-webhook] Falha no estorno do cancelamento:', crErr);
      await enqueueAdminAlert(supabase, {
        titulo: 'Falha ao estornar pedido cancelado',
        orderId: order.id,
        numeroPedido: order.order_number,
        numeroPedidoMl: order.ml_order_id,
        detalhes: `Valor: R$ ${refund.toFixed(2)}\nErro: ${crErr.message}`,
        dedupeKey: `${order.id}:refund-fail`,
      });
    }
  }

  await notifyMlOrder(supabase, order.id, 'canceled', {
    extraVars: { valor_estornado: moneyBR(refund), motivo: reason },
  });

  return { cancellation: wasPaid ? 'paid_refunded' : 'unpaid_canceled', refund };
}

/** Custo Lojafy calculado a partir dos itens (pedidos antigos sem fulfillment_amount). */
async function legacyResellerCost(order: any): Promise<number> {
  const { data: orderItems } = await supabase.from('order_items').select('*').eq('order_id', order.id);
  let total = 0;
  for (const it of orderItems || []) {
    let itemPrice = 0;
    if (it.product_id) {
      const { data: p } = await supabase.from('products').select('price, cost_price').eq('id', it.product_id).maybeSingle();
      if (p?.price && Number(p.price) > 0) itemPrice = Number(p.price);
      else if (p?.cost_price && Number(p.cost_price) > 0) itemPrice = Number(p.cost_price);
    }
    if (itemPrice <= 0) {
      const snap = it.product_snapshot || {};
      itemPrice = Number(snap.price || snap.reseller_price || it.supplier_unit_cost || snap.cost_price || 0);
    }
    total += round2(itemPrice * Number(it.quantity || 1));
  }
  total = round2(total);
  if (total <= 0) total = getChargedAmount(order);
  return total;
}

/**
 * Garante um PIX válido para um pedido ML pendente (reaproveita o vigente se ainda
 * válido e com o valor correto). Nunca gera PIX para pedido pago/cancelado/em pendência.
 */
async function ensureOrderPix(orderId: string, opts: { force?: boolean; notifyRegenerated?: boolean } = {}) {
  const { data: order } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
  if (!order) return { success: false, error: 'Pedido não encontrado.' };
  if (order.payment_status === 'paid') return { success: false, already_paid: true, error: 'Este pedido já está pago.' };
  if (['cancelado', 'cancelled'].includes(order.status)) return { success: false, error: 'Este pedido foi cancelado.' };
  if (order.status === 'pendencia') {
    return { success: false, error: 'Pedido em análise pela equipe Lojafy. Você será avisado assim que for liberado para pagamento.' };
  }

  let base = Number(order.fulfillment_amount ?? 0);
  if (base <= 0) base = await legacyResellerCost(order);
  const walletDeducted = Number(order.wallet_deducted ?? 0);

  const resellerId = order.reseller_id || order.user_id;
  const { data: w } = await supabase.from('wallets').select('saldo').eq('user_id', resellerId).maybeSingle();
  const walletDebt = w && Number(w.saldo) < 0 ? round2(Math.abs(Number(w.saldo))) : 0;
  const amount = round2(Math.max(base - walletDeducted, 0) + walletDebt);

  if (amount <= 0) return { success: false, error: 'Não há valor a cobrar neste pedido.' };

  const isExpired = !order.payment_expires_at || new Date(order.payment_expires_at).getTime() <= Date.now();
  const amountStr = amount.toFixed(2);
  const amountTag = `54${String(amountStr.length).padStart(2, '0')}${amountStr}`;
  const pixHasWrongAmount = !!order.pix_qr_code && !order.pix_qr_code.includes(amountTag);

  if (order.pix_qr_code && !opts.force && !isExpired && !pixHasWrongAmount) {
    return {
      success: true,
      reused: true,
      pix_qr_code: order.pix_qr_code,
      pix_qr_code_base64: order.pix_qr_code_base64,
      payment_expires_at: order.payment_expires_at,
      amount,
      order_cost: base,
      wallet_debt: walletDebt,
    };
  }

  // Já houve cobrança antes (inclusive tentativa sem QR): o próximo PIX é uma "regeneração"
  const hadPix = !!order.pix_qr_code || Number(order.pix_amount ?? 0) > 0;
  const { data: resellerProfile } = await supabase.from('profiles').select('first_name, last_name, cpf, phone').eq('user_id', resellerId).maybeSingle();
  let resellerEmail: string | null = null;
  try {
    const { data: authUser } = await supabase.auth.admin.getUserById(resellerId);
    resellerEmail = authUser?.user?.email ?? null;
  } catch { /* sem e-mail */ }
  const { data: orderItems } = await supabase.from('order_items').select('product_id, quantity, supplier_unit_cost, product_snapshot').eq('order_id', orderId);

  const description = walletDebt > 0
    ? `Fulfillment Pedido #${order.order_number} (Pedido R$ ${(base - walletDeducted).toFixed(2)} + Débito Carteira R$ ${walletDebt.toFixed(2)})`
    : order.shopee_order_id
      ? `Fulfillment Pedido Shopee #${order.shopee_order_id} (Ped. #${order.order_number})`
      : `Fulfillment Pedido ML #${order.ml_order_id ?? ''} (Ped. #${order.order_number})`;

  const pixRes = await generatePix24h({
    orderNumber: order.order_number,
    amount,
    description,
    resellerUserId: resellerId,
    resellerProfile,
    resellerEmail,
    items: (orderItems || []).map((i: any) => ({
      productId: i.product_id,
      name: i.product_snapshot?.name || 'Produto',
      quantity: Number(i.quantity || 1),
      costPrice: Number(i.product_snapshot?.price ?? i.supplier_unit_cost ?? 0),
    })),
    mlOrderId: order.ml_order_id || order.order_number,
    walletDeducted,
    totalCost: base,
  });

  const now = new Date().toISOString();
  const update: Record<string, unknown> = {
    pix_qr_code: pixRes.qrCode,
    pix_qr_code_base64: pixRes.qrCodeBase64,
    // Sem QR: vencimento imediato para o cron tentar de novo no próximo ciclo
    payment_expires_at: pixRes.qrCode ? pixRes.expiresAt : now,
    payment_method: 'pix',
    pix_amount: amount,
    fulfillment_amount: base,
    updated_at: now,
  };
  if (pixRes.paymentId && !String(pixRes.paymentId).startsWith('ml_pix_')) update.payment_id = String(pixRes.paymentId);
  const regenCount = Number(order.pix_regenerated_count ?? 0) + (hadPix ? 1 : 0);
  if (hadPix) update.pix_regenerated_count = regenCount;

  await supabase.from('orders').update(update).eq('id', orderId).neq('payment_status', 'paid');

  if (!pixRes.qrCode) {
    await enqueueAdminAlert(supabase, {
      titulo: 'Falha ao gerar PIX do pedido',
      orderId,
      numeroPedido: order.order_number,
      numeroPedidoMl: order.ml_order_id,
      detalhes: `n8n e Mercado Pago falharam ao gerar o PIX de R$ ${amount.toFixed(2)}. O sistema tentará novamente a cada 10 minutos.`,
      dedupeKey: `${orderId}:pix-fail:${now.slice(0, 13)}`,
    });
  } else if (hadPix) {
    await supabase.from('order_status_history').insert({
      order_id: orderId,
      status: order.status,
      notes: `Novo PIX gerado (R$ ${amount.toFixed(2)}, válido até ${pixRes.expiresAt}).`,
    });
    if (opts.notifyRegenerated) {
      await notifyMlOrder(supabase, orderId, 'pix_regenerated', { dedupeKey: `${orderId}:pix_regenerated:${regenCount}` });
    }
  }

  return {
    success: !!pixRes.qrCode,
    pix_qr_code: pixRes.qrCode,
    pix_qr_code_base64: pixRes.qrCodeBase64,
    payment_expires_at: pixRes.expiresAt,
    amount,
    order_cost: base,
    wallet_debt: walletDebt,
    ...(pixRes.qrCode ? {} : { error: 'Não foi possível gerar o PIX agora. Tente novamente em alguns minutos.' }),
  };
}

/**
 * Cobra o pedido ML: abate o saldo da carteira (atômico) e, se faltar, gera o PIX
 * da diferença. Sempre chamado DEPOIS de gravar os itens do pedido.
 */
async function settleMlOrder(orderId: string) {
  const { data: order } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
  if (!order) return { status: 'skipped' as const };
  if (order.payment_status === 'paid' || ['cancelado', 'cancelled', 'pendencia'].includes(order.status)) {
    return { status: 'skipped' as const };
  }

  const resellerId = order.reseller_id || order.user_id;
  const amountToCharge = round2(Number(order.fulfillment_amount ?? 0));
  if (amountToCharge <= 0) {
    await flagOrderPendencia(supabase, orderId, 'custo_zerado', { fulfillment_amount: order.fulfillment_amount },
      'Pedido sem custo calculado — revisar preço dos produtos');
    return { status: 'pendencia' as const };
  }

  const { data: debit, error: debitErr } = await supabase.rpc('ml_wallet_debit_for_order', {
    p_user_id: resellerId,
    p_order_id: orderId,
    p_max_amount: amountToCharge,
    p_descricao: `Pagamento via carteira — Pedido ML #${order.ml_order_id} (Ped. #${order.order_number})`,
  });
  if (debitErr) throw debitErr;

  const deducted = round2(Number(debit?.deducted ?? 0));
  const remaining = round2(amountToCharge - deducted);

  if (remaining <= 0.009) {
    const { data: paid } = await supabase.from('orders').update({
      wallet_deducted: deducted,
      pix_amount: 0,
      payment_method: 'wallet',
      payment_id: `wallet_${order.order_number}`,
      payment_status: 'paid',
      status: 'pago', // trigger ajusta para ag_liberacao_etiqueta se não houver etiqueta
      pago_em: new Date().toISOString(),
      payment_expires_at: null,
    }).eq('id', orderId).neq('payment_status', 'paid').select('id, status').maybeSingle();

    if (paid) {
      await supabase.from('order_status_history').insert({
        order_id: orderId,
        status: paid.status,
        notes: `Pago integralmente com saldo da carteira (R$ ${deducted.toFixed(2)}).`,
      });
      try {
        await supabase.functions.invoke('dispatch-webhook', {
          body: { event_type: 'order.paid', payload: { order_id: orderId } },
        });
      } catch (e) {
        console.warn('[ml-order-webhook] Falha ao disparar order.paid (carteira):', e);
      }
      await notifyMlOrder(supabase, orderId, 'paid', { dedupeKey: `${orderId}:paid` });
    }
    return { status: 'paid' as const, wallet_deducted: deducted, pix_amount: 0 };
  }

  await supabase.from('orders').update({ wallet_deducted: deducted }).eq('id', orderId);
  const pix = await ensureOrderPix(orderId, { force: true, notifyRegenerated: false });
  await supabase.from('order_status_history').insert({
    order_id: orderId,
    status: 'pendente',
    notes: deducted > 0
      ? `R$ ${deducted.toFixed(2)} abatidos da carteira. PIX de R$ ${Number(pix.amount ?? remaining).toFixed(2)} gerado (24h).`
      : `PIX de R$ ${Number(pix.amount ?? remaining).toFixed(2)} gerado (24h).`,
  });
  await notifyMlOrder(supabase, orderId, 'payment_required', { dedupeKey: `${orderId}:payment_required` });
  return { status: 'pix' as const, wallet_deducted: deducted, pix_amount: Number(pix.amount ?? remaining), has_qr: !!pix.pix_qr_code };
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    console.log('[ml-order-webhook] Payload recebido:', JSON.stringify(body));

    // Ações administrativas destrutivas/financeiras: somente chamada interna ou super admin
    const RESTRICTED_ACTIONS = [
      'inspect_orders', 'fix_mismatched_orders', 'cleanup_phantom_commissions',
      'clean_duplicates_and_refund', 'regenerate_pix_internal', 'process_event', 'resolve_pendencia',
    ];
    if (body.action && RESTRICTED_ACTIONS.includes(body.action)) {
      const allowed = await isInternalRequest(req, supabase) || await isSuperAdminRequest(req);
      if (!allowed) {
        return new Response(JSON.stringify({ success: false, error: 'Não autorizado' }), {
          status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Ação interna: (re)gerar PIX de um pedido ML pendente — usada pelo cron de manutenção
    if (body.action === 'regenerate_pix_internal' && body.order_id) {
      const result = await ensureOrderPix(body.order_id, { force: !!body.force, notifyRegenerated: true });
      return new Response(JSON.stringify(result), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação interna: reprocessar um evento do ML registrado em ml_webhook_events
    if (body.action === 'process_event' && body.event_id) {
      const { data: ev } = await supabase.from('ml_webhook_events').select('*').eq('id', body.event_id).maybeSingle();
      if (!ev) {
        return new Response(JSON.stringify({ success: false, error: 'Evento não encontrado' }), {
          status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const result = await runLoggedNotification(ev.id, ev.payload ?? { topic: ev.topic, resource: ev.resource, user_id: ev.ml_user_id });
      return new Response(JSON.stringify(result), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação 0: Diagnóstico e inspeção
    if (body.action === 'inspect_orders') {
      let query = supabase
        .from('orders')
        .select('id, order_number, reseller_id, total_amount, payment_status, status, ml_order_id, ml_shipment_id, tracking_code, notes, shipping_address, created_at')
        .order('created_at', { ascending: false });

      if (body.order_id) {
        query = query.eq('id', body.order_id);
      } else if (body.order_number) {
        query = query.eq('order_number', body.order_number);
      } else if (body.reseller_id) {
        query = query.eq('reseller_id', body.reseller_id);
      }

      const { data: ordersData, error: ordersError } = await query.limit(20);

      let itemsData = null;
      if (ordersData && ordersData.length > 0 && (body.order_id || body.order_number)) {
        const { data: its } = await supabase
          .from('order_items')
          .select('*, product:products(*)')
          .eq('order_id', ordersData[0].id);
        itemsData = its;
      }

      let walletData = null;
      if (body.reseller_id) {
        const { data: w } = await supabase.from('wallets').select('*').eq('user_id', body.reseller_id).maybeSingle();
        walletData = w;
      }

      let debugData: any = {};
      if (body.debug_investigate) {
        // 1. Published products for relevant MLB item IDs
        const { data: pubData } = await supabase
          .from('mercadolivre_published_products')
          .select('*, product:products(id, name, sku, cost_price)')
          .in('ml_item_id', ['MLB7603326488', 'MLB5379767281', '7603326488', '5379767281']);
        debugData.published = pubData;

        // 2. Listing variants
        const { data: variantsData } = await supabase
          .from('ml_listing_variants')
          .select('*')
          .in('ml_item_id', ['MLB7603326488', 'MLB5379767281', '7603326488', '5379767281']);
        debugData.variants = variantsData;

        // 3. Search products by keywords
        const { data: bastaoProds } = await supabase
          .from('products')
          .select('id, name, sku, cost_price, supplier_id, supplier_cost_price')
          .or('name.ilike.%bastão%,name.ilike.%bastao%,name.ilike.%desentup%,name.ilike.%silicone%,name.ilike.%air fryer%')
          .limit(20);
        debugData.matching_products = bastaoProds;

        // 4. Products by SKUs
        const { data: skuProds } = await supabase
          .from('products')
          .select('id, name, sku, cost_price, supplier_id')
          .in('sku', ['LJFADM000197', 'LJFADM000140']);
        debugData.sku_products = skuProds;

        // 5. ML API check for orders
        const testOrders = ['2000019411133852', '2000019409877076', '2000015928621835', '2000015927574317'];
        const mlOrdersFound: any[] = [];
        for (const tOrd of testOrders) {
          const sInfo = await findSellerForOrder(tOrd, body.reseller_id || '2640edf0-819c-4f2f-89c7-c459dcf00413');
          if (sInfo && sInfo.mlOrder) {
            mlOrdersFound.push({
              searched_id: tOrd,
              found_order_id: sInfo.mlOrder.id,
              pack_id: sInfo.mlOrder.pack_id,
              status: sInfo.mlOrder.status,
              total_amount: sInfo.mlOrder.total_amount,
              order_items: (sInfo.mlOrder.order_items || []).map((oi: any) => ({
                item_id: oi.item?.id,
                title: oi.item?.title,
                seller_sku: oi.item?.seller_sku,
                seller_custom_field: oi.item?.seller_custom_field,
                variation_attributes: oi.item?.variation_attributes,
                quantity: oi.quantity,
                unit_price: oi.unit_price,
              }))
            });
          }
        }
        debugData.ml_orders = mlOrdersFound;
      }

      return new Response(JSON.stringify({
        success: true,
        orders: ordersData,
        items: itemsData,
        wallet: walletData,
        debug: debugData,
        error: ordersError,
      }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação Especial: Correção cirúrgica de pedidos com vinculação incorreta de produtos (909, 910, 911)
    if (body.action === 'fix_mismatched_orders') {
      const BASTAO_PROD_ID = 'eade0422-8f3f-41f5-9b25-ab56d64ae8c4'; // Limpador E Desentupidor De Pias Ralos, SKU LJFADM000194, Custo R$ 6.00
      const SILICONE_PROD_ID = 'db0bcf41-21bb-4cb2-9695-507858797243'; // Forma Airfryer Silicone Redonda, SKU LJFADM000147, Custo R$ 5.00
      const RESELLER_ID = body.reseller_id || '2640edf0-819c-4f2f-89c7-c459dcf00413';

      const { data: prodBastao } = await supabase.from('products').select('*').eq('id', BASTAO_PROD_ID).single();
      const { data: prodSilicone } = await supabase.from('products').select('*').eq('id', SILICONE_PROD_ID).single();

      // 1. Atualizar mapeamentos oficiais de MLB7603326488 e MLB5379767281 no banco
      await supabase.from('mercadolivre_published_products').upsert([
        {
          user_id: RESELLER_ID,
          product_id: BASTAO_PROD_ID,
          ml_item_id: 'MLB7603326488',
          status: 'published',
          published_at: new Date().toISOString()
        },
        {
          user_id: RESELLER_ID,
          product_id: SILICONE_PROD_ID,
          ml_item_id: 'MLB5379767281',
          status: 'published',
          published_at: new Date().toISOString()
        }
      ], { onConflict: 'user_id,ml_item_id' });

      await supabase.from('ml_listing_variants').update({
        product_id: BASTAO_PROD_ID,
        sku: 'LJFADM000194'
      }).eq('ml_item_id', 'MLB7603326488');

      await supabase.from('ml_listing_variants').update({
        product_id: SILICONE_PROD_ID,
        sku: 'LJFADM000147'
      }).eq('ml_item_id', 'MLB5379767281');

      // Tentar atualizar seller_custom_field no Mercado Livre via API
      let mlUpdateLog: any = {};
      try {
        const { data: intg } = await supabase
          .from('mercadolivre_integrations')
          .select('user_id, ml_user_id, access_token, refresh_token, expires_at')
          .eq('user_id', RESELLER_ID)
          .eq('is_active', true)
          .maybeSingle();

        if (intg) {
          const token = await getValidTokenForIntegration(intg);
          const r1 = await fetch('https://api.mercadolibre.com/items/MLB7603326488', {
            method: 'PUT',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ seller_custom_field: 'LJFADM000194' })
          });
          mlUpdateLog.bastao = { status: r1.status, body: await r1.json().catch(() => ({})) };

          const r2 = await fetch('https://api.mercadolibre.com/items/MLB5379767281', {
            method: 'PUT',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ seller_custom_field: 'LJFADM000147' })
          });
          mlUpdateLog.silicone = { status: r2.status, body: await r2.json().catch(() => ({})) };
        }
      } catch (mlErr: any) {
        mlUpdateLog.error = mlErr.message;
      }

      const results: any[] = [];

      // 2. Corrigir Pedidos 910 e 911 (Limpador e Desentupidor de Pias Ralos)
      for (const ordNum of ['910', '911']) {
        const { data: ord } = await supabase.from('orders').select('*').eq('order_number', ordNum).maybeSingle();
        if (ord) {
          // Atualizar item do pedido
          await supabase.from('order_items').delete().eq('order_id', ord.id);
          await supabase.from('order_items').insert({
            order_id: ord.id,
            product_id: BASTAO_PROD_ID,
            quantity: 1,
            unit_price: 39,
            total_price: 39,
            supplier_id: prodBastao.supplier_id,
            supplier_organization_id: prodBastao.supplier_organization_id,
            supplier_unit_cost: 6,
            supplier_total_cost: 6,
            reseller_margin_amount: 33,
            platform_fee_amount: 0,
            supplier_net_amount: 6,
            financials_frozen_at: new Date().toISOString(),
            product_snapshot: {
              name: prodBastao.name,
              sku: prodBastao.sku,
              ml_item_id: 'MLB7603326488',
              cost_price: 6,
              image_url: prodBastao.image_url || prodBastao.images?.[0] || null,
            }
          });

          // Verificar se já houve estorno prévio para evitar estorno duplicado
          const { data: existingRefund } = await supabase
            .from('wallet_transactions')
            .select('id')
            .eq('referencia_id', ord.id)
            .eq('tipo', 'estorno')
            .maybeSingle();

          let refundAmount = 0;
          let newBal = 0;
          if (!existingRefund) {
            refundAmount = 19.00; // debitado R$ 25.00, custo real R$ 6.00
            const { data: w } = await supabase.from('wallets').select('id, saldo').eq('user_id', ord.reseller_id).single();
            const currentBal = Number(w.saldo);
            newBal = Math.round((currentBal + refundAmount) * 100) / 100;

            await supabase.from('wallets').update({ saldo: newBal }).eq('user_id', ord.reseller_id);

            await supabase.from('wallet_transactions').insert({
              wallet_id: w.id,
              tipo: 'estorno',
              valor: refundAmount,
              saldo_anterior: currentBal,
              saldo_posterior: newBal,
              descricao: `Reembolso de diferença de custo: Pedido #${ord.order_number} corrigido para "${prodBastao.name}" (Custo corrigido de R$ 25.00 para R$ 6.00)`,
              referencia_tipo: 'order',
              referencia_id: ord.id,
              status: 'completed',
            });
          }

          // Atualizar notes do pedido
          const updatedNotes = ord.notes
            ? ord.notes.replace(/Custo Fornecedor: R\$ [0-9.]+/g, 'Custo Fornecedor: R$ 6.00').replace(/Abate Carteira: R\$ [0-9.]+/g, 'Abate Carteira: R$ 6.00')
            : `Pedido via Mercado Livre. Custo Fornecedor: R$ 6.00 | Abate Carteira: R$ 6.00 | Pix 24h: R$ 0.00`;

          await supabase.from('orders').update({ notes: updatedNotes }).eq('id', ord.id);
          results.push({ order_number: ordNum, product: prodBastao.name, refunded: refundAmount, new_balance: newBal });
        }
      }

      // 3. Corrigir Pedido 909 (Forma Airfryer Silicone Redonda)
      const { data: ord909 } = await supabase.from('orders').select('*').eq('order_number', '909').maybeSingle();
      if (ord909) {
        await supabase.from('order_items').delete().eq('order_id', ord909.id);
        await supabase.from('order_items').insert({
          order_id: ord909.id,
          product_id: SILICONE_PROD_ID,
          quantity: 2,
          unit_price: 21.99,
          total_price: 43.98,
          supplier_id: prodSilicone.supplier_id,
          supplier_organization_id: prodSilicone.supplier_organization_id,
          supplier_unit_cost: 5,
          supplier_total_cost: 10,
          reseller_margin_amount: 33.98,
          platform_fee_amount: 0,
          supplier_net_amount: 10,
          financials_frozen_at: new Date().toISOString(),
          product_snapshot: {
            name: prodSilicone.name,
            sku: prodSilicone.sku,
            ml_item_id: 'MLB5379767281',
            cost_price: 5,
            image_url: prodSilicone.image_url || prodSilicone.images?.[0] || null,
          }
        });

        const { data: existingRefund909 } = await supabase
          .from('wallet_transactions')
          .select('id')
          .eq('referencia_id', ord909.id)
          .eq('tipo', 'estorno')
          .maybeSingle();

        let refundAmount909 = 0;
        let newBal909 = 0;
        if (!existingRefund909) {
          refundAmount909 = 56.00; // debitado R$ 66.00, custo real R$ 10.00
          const { data: w } = await supabase.from('wallets').select('id, saldo').eq('user_id', ord909.reseller_id).single();
          const currentBal = Number(w.saldo);
          newBal909 = Math.round((currentBal + refundAmount909) * 100) / 100;

          await supabase.from('wallets').update({ saldo: newBal909 }).eq('user_id', ord909.reseller_id);

          await supabase.from('wallet_transactions').insert({
            wallet_id: w.id,
            tipo: 'estorno',
            valor: refundAmount909,
            saldo_anterior: currentBal,
            saldo_posterior: newBal909,
            descricao: `Reembolso de diferença de custo: Pedido #909 corrigido para "${prodSilicone.name}" (Custo corrigido de R$ 66.00 para R$ 10.00)`,
            referencia_tipo: 'order',
            referencia_id: ord909.id,
            status: 'completed',
          });
        }

        const updatedNotes909 = ord909.notes
          ? ord909.notes.replace(/Custo Fornecedor: R\$ [0-9.]+/g, 'Custo Fornecedor: R$ 10.00').replace(/Abate Carteira: R\$ [0-9.]+/g, 'Abate Carteira: R$ 10.00')
          : `Pedido via Mercado Livre. Custo Fornecedor: R$ 10.00 | Abate Carteira: R$ 10.00 | Pix 24h: R$ 0.00`;

        await supabase.from('orders').update({ notes: updatedNotes909 }).eq('id', ord909.id);
        results.push({ order_number: '909', product: prodSilicone.name, refunded: refundAmount909, new_balance: newBal909 });
      }

      return new Response(JSON.stringify({ success: true, results, ml_update: mlUpdateLog }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação: Limpeza completa das comissões indevidas e reversão de pedidos pagos com saldo fantasma
    if (body.action === 'cleanup_phantom_commissions') {
      const resellerUserId = body.reseller_id || '2640edf0-819c-4f2f-89c7-c459dcf00413';

      const { data: wallet } = await supabase
        .from('wallets')
        .select('*')
        .eq('user_id', resellerUserId)
        .maybeSingle();

      if (!wallet) {
        return new Response(JSON.stringify({ error: 'Carteira não encontrada' }), { status: 404, headers: corsHeaders });
      }

      // 1. Excluir todas as transações fantasmas de comissão, estorno temporário e pagamentos com saldo fantasma
      const { data: phantomTxs } = await supabase
        .from('wallet_transactions')
        .select('id, tipo, valor, descricao')
        .eq('wallet_id', wallet.id)
        .or('descricao.ilike.%Comissão de venda%,descricao.ilike.%Reembolso de diferença de custo%,descricao.ilike.%Pagamento integral de pedido Mercado Livre%,descricao.ilike.%Abate parcial via carteira%');

      const phantomCount = phantomTxs?.length || 0;
      let phantomTotalCredit = 0;
      let phantomTotalDebit = 0;

      for (const pt of phantomTxs || []) {
        if (pt.tipo === 'cashback' || pt.tipo === 'estorno' || pt.tipo === 'recarga') {
          phantomTotalCredit += Number(pt.valor);
        } else {
          phantomTotalDebit += Number(pt.valor);
        }
      }

      if (phantomCount > 0) {
        const idsToDelete = phantomTxs!.map(t => t.id);
        for (let i = 0; i < idsToDelete.length; i += 100) {
          const slice = idsToDelete.slice(i, i + 100);
          await supabase.from('wallet_transactions').delete().in('id', slice);
        }
      }

      // 2. Calcular saldo real remanescente a partir de transações legítimas
      const { data: remainingTxs } = await supabase
        .from('wallet_transactions')
        .select('tipo, valor')
        .eq('wallet_id', wallet.id);

      let realBalance = 0;
      for (const t of remainingTxs || []) {
        if (t.tipo === 'recarga' || t.tipo === 'estorno') {
          realBalance += Number(t.valor);
        } else if (t.tipo === 'debito' || t.tipo === 'saque') {
          realBalance -= Number(t.valor);
        }
      }
      realBalance = Math.max(0, Math.round(realBalance * 100) / 100);

      await supabase.from('wallets').update({
        saldo: realBalance,
        saldo_bloqueado: 0,
        saldo_reservado_saque: 0,
        updated_at: new Date().toISOString(),
      }).eq('id', wallet.id);

      // 3. Buscar perfil e e-mail do revendedor para gerar os Pix
      const { data: resellerProfile } = await supabase
        .from('profiles')
        .select('first_name, last_name, cpf, phone')
        .eq('user_id', resellerUserId)
        .maybeSingle();

      let resellerEmail: string | null = null;
      try {
        const { data: authUser } = await supabase.auth.admin.getUserById(resellerUserId);
        resellerEmail = authUser?.user?.email ?? null;
      } catch {}

      // 4. Reverter pedidos que foram marcados como pagos indevidamente (#909, #910, #911)
      const targetOrderNumbers = ['909', '910', '911'];
      const revertedOrders: any[] = [];

      for (const ordNum of targetOrderNumbers) {
        const { data: ord } = await supabase
          .from('orders')
          .select('*, items:order_items(*)')
          .eq('order_number', ordNum)
          .maybeSingle();

        if (ord) {
          const items = ord.items || [];
          let totalSupplierCost = 0;
          const itemsForPix: any[] = [];

          for (const it of items) {
            const cost = Number(it.supplier_total_cost ?? (it.supplier_unit_cost * it.quantity) ?? 0);
            totalSupplierCost += cost;
            itemsForPix.push({
              productId: it.product_id,
              name: it.product_snapshot?.name || 'Item do pedido',
              quantity: it.quantity,
              costPrice: Number(it.supplier_unit_cost ?? 0),
            });
          }

          totalSupplierCost = Math.round(totalSupplierCost * 100) / 100;

          // Gerar Pix de 24h real
          let pixData: any = { qrCode: null, qrCodeBase64: null, paymentId: `ml_pay_${ord.order_number}`, expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString() };
          try {
            pixData = await generatePix24h({
              orderNumber: ord.order_number,
              amount: totalSupplierCost,
              description: `Pagamento de fulfillment do Pedido #${ord.order_number}`,
              resellerUserId: ord.reseller_id,
              resellerProfile,
              resellerEmail,
              items: itemsForPix,
              mlOrderId: ord.ml_order_id,
              walletDeducted: 0,
              totalCost: totalSupplierCost,
            });
          } catch (pixErr: any) {
            console.warn(`[ml-order-webhook] Erro ao gerar Pix no cleanup para #${ord.order_number}:`, pixErr.message);
          }

          const updatedNotes = `Pedido via Mercado Livre #${ord.ml_order_id}. Custo Fornecedor: R$ ${totalSupplierCost.toFixed(2)} | Abate Carteira: R$ 0.00 | Pix 24h: R$ ${totalSupplierCost.toFixed(2)} (Aguardando pagamento)`;

          await supabase.from('orders').update({
            payment_status: 'pending',
            status: 'pendente',
            pix_qr_code: pixData.qrCode,
            pix_qr_code_base64: pixData.qrCodeBase64,
            payment_id: pixData.paymentId,
            payment_expires_at: pixData.expiresAt,
            notes: updatedNotes,
            updated_at: new Date().toISOString(),
          }).eq('id', ord.id);

          await supabase.from('order_status_history').insert({
            order_id: ord.id,
            status: 'pendente',
            notes: `Status revertido para Pendente — cobrança Pix de R$ ${totalSupplierCost.toFixed(2)} gerada para pagamento de fulfillment`,
            created_at: new Date().toISOString(),
          });

          revertedOrders.push({
            order_number: ord.order_number,
            status: 'pendente',
            payment_status: 'pending',
            total_supplier_cost: totalSupplierCost,
            has_pix_qr_code: !!pixData.qrCode,
          });
        }
      }

      return new Response(JSON.stringify({
        success: true,
        phantom_transactions_deleted: phantomCount,
        phantom_credits_removed: phantomTotalCredit,
        phantom_debits_removed: phantomTotalDebit,
        real_wallet_balance: realBalance,
        reverted_orders: revertedOrders,
      }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação 1: Sincronização manual dos pedidos de um revendedor específico
    if (body.action === 'sync_reseller_orders' && body.user_id) {
      try {
        const summary = await syncResellerRecentOrders(body.user_id);
        await archiveDuplicateMlOrders(supabase);
        return new Response(JSON.stringify({ success: true, summary }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (syncErr: any) {
        console.warn(`[ml-order-webhook] Aviso na sincronização do usuário ${body.user_id}:`, syncErr.message);
        return new Response(JSON.stringify({
          success: false,
          not_connected: syncErr.message.includes('não encontrada') || syncErr.message.includes('inativa'),
          error: syncErr.message,
        }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Ação 2: Sincronização em lote de todas as contas ativas (Cron ou Super Admin)
    if (body.action === 'sync_all_recent_orders' || body.mode === 'sync_all_recent_orders') {
      try {
        const summary = await syncAllRecentOrders();
        await archiveDuplicateMlOrders(supabase);
        return new Response(JSON.stringify({ success: true, summary }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (allErr: any) {
        return new Response(JSON.stringify({ success: false, error: allErr.message }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Ação 3: Importação direta por ID de pedido
    if (body.action === 'process_order' || (body.order_id && !body.action)) {
      const targetOrderId = String(body.order_id || body.ml_order_id);
      const result = await processSingleMlOrder(targetOrderId, body.user_id);
      return new Response(JSON.stringify(result), {
        status: result.success ? 200 : 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação 4: Reparar pedidos de um revendedor ou pedido específico
    if (body.action === 'repair_orders') {
      if (body.order_id) {
        const { data: ord } = await supabase.from('orders').select('*').eq('id', body.order_id).maybeSingle();
        if (ord) {
          const targetMlId = body.ml_order_id || ord.ml_order_id;
          const repairResult = await repairExistingOrder(ord, ord.reseller_id, targetMlId);
          await archiveDuplicateMlOrders(supabase);
          return new Response(JSON.stringify({ 
            success: true, 
            repaired: 1,
            label_downloaded: repairResult?.label_downloaded ?? false,
            label_status: repairResult?.label_status ?? 'unknown',
            label_message: repairResult?.label_message ?? null,
          }), {
            status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }
      if (body.user_id) {
        const { data: userOrders } = await supabase
          .from('orders')
          .select('*')
          .eq('reseller_id', body.user_id)
          .not('ml_order_id', 'is', null)
          .limit(5);

        let repaired = 0;
        for (const ord of userOrders || []) {
          await repairExistingOrder(ord, body.user_id);
          repaired++;
        }

        return new Response(JSON.stringify({ success: true, repaired }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Ação 4.5: Sincronização periódica ou sob demanda de etiquetas pendentes do Mercado Livre
    if (body.action === 'sync_pending_labels' || body.mode === 'sync_pending_labels') {
      try {
        const result = await syncPendingLabels({
          resellerUserId: body.user_id,
          orderId: body.order_id,
        });
        await archiveDuplicateMlOrders(supabase);
        return new Response(JSON.stringify({ success: true, result }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (labelSyncErr: any) {
        return new Response(JSON.stringify({ success: false, error: labelSyncErr.message }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Ação 5: Gerar Pix de fulfillment sob demanda para um pedido
    if (body.action === 'generate_pix_for_order' && body.order_id) {
      // Reaproveita o PIX vigente quando válido; nunca gera para pedido pago/cancelado/pendência.
      // Forçar um novo PIX só é permitido para chamadas internas ou super admin.
      const canForce = !!body.force_regenerate && (await isInternalRequest(req, supabase) || await isSuperAdminRequest(req));
      const result = await ensureOrderPix(body.order_id, { force: canForce, notifyRegenerated: false });
      return new Response(JSON.stringify(result), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação: liberar um pedido em pendência (super admin) — revalida itens e cobra
    if (body.action === 'resolve_pendencia' && body.order_id) {
      const { data: ord } = await supabase.from('orders').select('*').eq('id', body.order_id).maybeSingle();
      if (!ord || ord.status !== 'pendencia') {
        return new Response(JSON.stringify({ success: false, error: 'Pedido não está em pendência.' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      // Venda da Shopee: o reparo abaixo consulta o Mercado Livre e não se aplica
      if (ord.shopee_order_id) {
        return new Response(JSON.stringify({
          success: false,
          error: ord.payment_status === 'paid'
            ? 'Venda da Shopee já paga: trate manualmente (estorno ao parceiro ou ajuste de status).'
            : 'Venda da Shopee: cadastre no catálogo o SKU e o preço do produto. O pedido é liberado na próxima sincronização (até 15 minutos).',
        }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      // Venda ML que o parceiro já pagou "por fora" (pedido manual pago com a mesma etiqueta):
      // cancela o pedido ML na plataforma e devolve à carteira o que a esteira debitou.
      // O pedido manual segue normalmente para o fornecedor.
      if (ord.pendencia_motivo === 'possivel_duplicidade') {
        if (ord.payment_status === 'paid') {
          return new Response(JSON.stringify({
            success: false,
            error: 'Este pedido do ML também está pago: trate manualmente (estorno de um dos pedidos) para não devolver em dobro.',
          }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const manualNumber = ord.pendencia_detalhes?.pedido_manual_numero ?? '?';
        const now = new Date().toISOString();
        const { data: canceled, error: cancelErr } = await supabase.from('orders').update({
          status: 'cancelado',
          payment_status: 'failed',
          cancelado_em: now,
          cancelamento_motivo: `Duplicado do pedido manual #${manualNumber}`,
          pix_qr_code: null,
          pix_qr_code_base64: null,
          payment_expires_at: null,
          pendencia_motivo: null,
          updated_at: now,
        })
          .eq('id', ord.id)
          .eq('status', 'pendencia')
          .neq('payment_status', 'paid')
          .select('id')
          .maybeSingle();
        if (cancelErr || !canceled) {
          return new Response(JSON.stringify({
            success: false,
            error: cancelErr?.message || 'O pedido mudou enquanto era cancelado. Atualize a tela e tente de novo.',
          }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const refund = round2(Number(ord.wallet_deducted ?? 0));
        let refundError: string | null = null;
        if (refund > 0) {
          const { error: crErr } = await supabase.rpc('ml_wallet_credit_for_order', {
            p_user_id: ord.reseller_id || ord.user_id,
            p_order_id: ord.id,
            p_amount: refund,
            p_referencia_tipo: 'estorno_duplicidade',
            p_descricao: `Estorno — venda ML #${ord.ml_order_id} já paga no pedido #${manualNumber}`,
          });
          if (crErr) {
            refundError = crErr.message;
            await enqueueAdminAlert(supabase, {
              titulo: 'Falha ao estornar pedido duplicado',
              orderId: ord.id,
              numeroPedido: ord.order_number,
              numeroPedidoMl: ord.ml_order_id,
              detalhes: `Valor: R$ ${refund.toFixed(2)}\nErro: ${crErr.message}`,
              dedupeKey: `${ord.id}:duplicate-refund-fail`,
            });
          }
        }
        await supabase.from('order_status_history').insert({
          order_id: ord.id,
          status: 'cancelado',
          notes: `Cancelado pelo admin: venda já paga no pedido manual #${manualNumber}.${refund > 0 ? ` Estorno de R$ ${refund.toFixed(2)} na carteira${refundError ? ' FALHOU' : ''}.` : ''}`,
        });
        return new Response(JSON.stringify({ success: true, canceled: true, refund, refund_error: refundError }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const RESOLVABLE = ['produto_nao_mapeado', 'falha_itens', 'custo_zerado', 'falha_cobranca'];
      if (!RESOLVABLE.includes(ord.pendencia_motivo ?? '')) {
        // valor_pago_menor / enviado_sem_pagamento envolvem dinheiro já movimentado:
        // tratar manualmente (ajuste de carteira / atualização de status) para não cobrar em dobro.
        return new Response(JSON.stringify({
          success: false,
          error: `Pendência "${ord.pendencia_motivo}" precisa de tratamento manual (verifique o pagamento e ajuste o status/carteira).`,
        }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      if (ord.pendencia_motivo !== 'falha_cobranca') {
        await repairExistingOrder(ord, ord.reseller_id, ord.ml_order_id);
      }
      const { data: items } = await supabase.from('order_items').select('id').eq('order_id', ord.id);
      const { data: fresh } = await supabase.from('orders').select('fulfillment_amount, payment_status').eq('id', ord.id).maybeSingle();
      if (!items || items.length === 0 || Number(fresh?.fulfillment_amount ?? 0) <= 0) {
        return new Response(JSON.stringify({ success: false, error: 'Ainda há itens sem produto vinculado ou sem custo. Vincule os anúncios ao catálogo e tente novamente.' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      await supabase.from('orders').update({
        status: fresh?.payment_status === 'paid' ? 'pago' : 'pendente',
        pendencia_motivo: null,
        updated_at: new Date().toISOString(),
      }).eq('id', ord.id);
      await supabase.from('order_status_history').insert({
        order_id: ord.id,
        status: fresh?.payment_status === 'paid' ? 'pago' : 'pendente',
        notes: `Pendência "${ord.pendencia_motivo}" resolvida pelo admin.`,
      });
      const settlement = fresh?.payment_status === 'paid' ? { status: 'already_paid' } : await settleMlOrder(ord.id);
      return new Response(JSON.stringify({ success: true, settlement }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação: Arquivar pedidos duplicados do Mercado Livre
    if (body.action === 'archive_duplicates' || body.action === 'clean_duplicates') {
      const result = await archiveDuplicateMlOrders(supabase);
      return new Response(JSON.stringify({
        success: true,
        archived_count: result.archivedCount,
        archived_orders: result.archivedOrders,
        ...result,
      }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ação 6: Limpar pedidos duplicados, estornar carteira e importar pedido pendente do ML
    if (body.action === 'clean_duplicates_and_refund') {
      console.log('[ml-order-webhook] Executando limpeza de pedidos duplicados e estorno de carteira...');

      // 1. Localizar pedidos duplicados de 2000019284106296
      const { data: allDuplicates } = await supabase
        .from('orders')
        .select('id, order_number, reseller_id, created_at, notes')
        .or('ml_order_id.eq.2000019284106296,notes.ilike.%#2000019284106296%')
        .order('created_at', { ascending: true });

      const deletedOrders: any[] = [];
      let refundedTotal = 0;
      const resellerUserId = allDuplicates?.[0]?.reseller_id || '2640edf0-819c-4f2f-89c7-c459dcf00413';

      if (allDuplicates && allDuplicates.length > 1) {
        // Manter o original (index 0: #890) e deletar os duplicados subsequentes
        const duplicatesToDelete = allDuplicates.slice(1);
        for (const dup of duplicatesToDelete) {
          await supabase.from('order_items').delete().eq('order_id', dup.id);
          await supabase.from('order_shipping_files').delete().eq('order_id', dup.id);
          await supabase.from('order_status_history').delete().eq('order_id', dup.id);
          await supabase.from('orders').delete().eq('id', dup.id);
          deletedOrders.push(dup.order_number);
          refundedTotal += 16.40;
        }

        // Estornar carteira da revendedora
        if (refundedTotal > 0 && resellerUserId) {
          const { data: w } = await supabase.from('wallets').select('*').eq('user_id', resellerUserId).maybeSingle();
          if (w) {
            const currentBal = Number(w.saldo || 0);
            const newBal = Math.round((currentBal + refundedTotal) * 100) / 100;
            await supabase.from('wallets').update({ saldo: newBal, updated_at: new Date().toISOString() }).eq('id', w.id);
            await supabase.from('wallet_transactions').insert({
              wallet_id: w.id,
              tipo: 'estorno',
              valor: refundedTotal,
              taxa: 0,
              valor_pago: refundedTotal,
              saldo_anterior: currentBal,
              saldo_posterior: newBal,
              descricao: `Estorno de ${deletedOrders.length} cobranças duplicadas do pedido ML #2000019284106296 (Pedidos #${deletedOrders.join(', #')})`,
              referencia_tipo: 'order',
              status: 'completed',
            });
          }
        }
      }

      // 2. Importar o pedido pendente do print #2000015837503663 (Hissao Saito)
      let hissaoResult = null;
      try {
        hissaoResult = await processSingleMlOrder('2000015837503663', resellerUserId);
      } catch (hErr: any) {
        hissaoResult = { success: false, error: hErr.message };
      }

      // Garantir que a referência exibida seja o ID da venda/pack do ML (2000015837503663)
      await supabase
        .from('orders')
        .update({ ml_order_id: '2000015837503663' })
        .eq('id', 'ee95cba6-472a-45fd-aa84-e910a461cd9a');

      return new Response(JSON.stringify({
        success: true,
        deleted_orders: deletedOrders,
        refunded_total: refundedTotal,
        hissao_order: hissaoResult,
      }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { topic, resource } = body;

    if (!topic || !resource) {
      return new Response(JSON.stringify({ ok: true, message: 'Ping recebido' }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Toda notificação do ML é registrada antes de processar: se falhar, o cron de
    // manutenção reprocessa (ml_webhook_events) e, esgotadas as tentativas, alerta o admin.
    const { data: ev } = await supabase
      .from('ml_webhook_events')
      .insert({
        topic,
        resource,
        ml_user_id: String(body.user_id ?? body.seller_id ?? ''),
        payload: body,
        status: 'received',
      })
      .select('id')
      .single();

    const result = ev?.id
      ? await runLoggedNotification(ev.id, body)
      : await handleMlNotification(body);

    // Sempre 200 para o ML: a garantia de reprocessamento é nossa (ml_webhook_events)
    return new Response(JSON.stringify(result), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (err: any) {
    console.error('[ml-order-webhook] Erro geral:', err);
    return new Response(JSON.stringify({ error: 'Erro interno ao processar webhook ML', details: err?.message || String(err) }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
