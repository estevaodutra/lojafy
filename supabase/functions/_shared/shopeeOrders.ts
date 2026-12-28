// Importação de vendas da Shopee para a esteira de pedidos da Lojafy.
//
// O pedido nasce PENDENTE e sem cobrança automática: o parceiro gera o PIX pelo botão
// já existente. Depois do pagamento segue o mesmo caminho dos pedidos do Mercado Livre.
import { getShopToken, shopGet, type ShopeeConfig, type ShopeeIntegration } from './shopee.ts';
import { flagOrderPendencia } from './mlOrderNotify.ts';

// deno-lint-ignore-file no-explicit-any

/** Situações em que a venda está paga na Shopee e ainda precisa ser despachada. */
const IMPORTABLE = new Set(['READY_TO_SHIP', 'PROCESSED', 'RETRY_SHIP']);
/** Pendências que se resolvem sozinhas quando o SKU passa a existir no catálogo. */
const REMAPPABLE = new Set(['produto_nao_mapeado', 'falha_itens', 'custo_zerado']);
const SHIPPED = new Set(['enviado', 'finalizado']);
const DETAIL_FIELDS = 'buyer_username,recipient_address,item_list,total_amount,shipping_carrier,package_list';
const WINDOW_SECONDS = 15 * 86_400 - 60; // a Shopee aceita janelas de até 15 dias

const round2 = (v: number) => Math.round(v * 100) / 100;
const iso = () => new Date().toISOString();

function check(error: any, what: string) {
  if (error) throw new Error(`${what}: ${error.message}`);
}

interface CompiledItem {
  title: string;
  sku: string | null;
  shopeeItemId: string;
  soldQuantity: number;
  bundleQuantity: number;
  adSku: string | null;
  unitPrice: number;
  product: any | null;
}

export async function matchProduct(supabase: any, sku: string | null, resellerId: string) {
  if (!sku) return null;

  // Anúncio/kit primeiro: um kit consome várias unidades do mesmo produto físico
  const { data: offers, error } = await supabase
    .from('ml_listing_variants')
    .select('product_id, sku, bundle_quantity, user_id')
    .eq('sku', sku).not('product_id', 'is', null).limit(20);
  check(error, 'Falha ao buscar anúncios por SKU');
  const offer = offers?.find((o: any) => o.user_id === resellerId) ?? (offers?.length === 1 ? offers[0] : null);

  const query = supabase.from('products').select('*');
  const { data: products, error: pErr } = await (offer
    ? query.eq('id', offer.product_id).limit(1)
    : query.eq('sku', sku).limit(2));
  check(pErr, 'Falha ao buscar produto por SKU');
  // SKU repetido no catálogo é ambíguo: melhor ir para análise do que enviar o item errado
  if (products?.length !== 1) return null;
  return {
    product: products[0],
    bundleQuantity: offer ? Math.max(1, Number(offer.bundle_quantity) || 1) : 1,
    adSku: offer?.sku ?? null,
  };
}

async function compileItems(supabase: any, detail: any, resellerId: string): Promise<CompiledItem[]> {
  const items: CompiledItem[] = [];
  for (const it of detail.item_list ?? []) {
    const modelSku = String(it.model_sku ?? '').trim();
    const itemSku = String(it.item_sku ?? '').trim();
    // O SKU da variação é mais específico; o principal só serve quando ela não tem SKU
    const sku = modelSku || itemSku || null;
    const match = await matchProduct(supabase, sku, resellerId);
    items.push({
      title: [it.item_name, it.model_name].filter(Boolean).join(' — ') || 'Produto Shopee',
      sku,
      shopeeItemId: String(it.item_id ?? ''),
      soldQuantity: Math.max(1, Number(it.model_quantity_purchased) || 1),
      bundleQuantity: match?.bundleQuantity ?? 1,
      adSku: match?.adSku ?? null,
      unitPrice: Number(it.model_discounted_price ?? 0) || Number(it.model_original_price ?? 0),
      product: match?.product ?? null,
    });
  }
  return items;
}

const costOf = (p: any) => Number(p.price ?? 0) || Number(p.cost_price ?? 0);

export function fulfillmentTotal(items: CompiledItem[]): number {
  return round2(items.reduce((sum, i) =>
    sum + (i.product ? round2(costOf(i.product) * i.soldQuantity * i.bundleQuantity) : 0), 0));
}

/** Grava os itens e devolve o motivo da pendência, se houver. */
async function saveItems(supabase: any, orderId: string, items: CompiledItem[]) {
  const rows = items.filter((i) => i.product).map((i) => {
    const quantity = i.soldQuantity * i.bundleQuantity;
    const unitPrice = i.unitPrice / i.bundleQuantity;
    const cost = Number(i.product.cost_price ?? 0);
    return {
      order_id: orderId,
      product_id: i.product.id,
      quantity,
      unit_price: unitPrice,
      total_price: round2(unitPrice * quantity),
      supplier_id: i.product.supplier_id,
      supplier_unit_cost: cost,
      supplier_total_cost: round2(cost * quantity),
      product_snapshot: {
        name: i.product.name,
        sku: i.product.sku ?? i.sku,
        ad_sku: i.adSku,
        bundle_quantity: i.bundleQuantity,
        marketplace_quantity: i.soldQuantity,
        shopee_item_id: i.shopeeItemId,
        cost_price: cost,
        price: costOf(i.product),
        image_url: i.product.image_url || i.product.images?.[0] || null,
      },
    };
  });

  const { error: delError } = await supabase.from('order_items').delete().eq('order_id', orderId);
  check(delError, 'Falha ao limpar itens do pedido');
  if (rows.length > 0) {
    const { error } = await supabase.from('order_items').insert(rows);
    if (error) return { motivo: 'falha_itens', detalhes: { erro: error.message }, titulo: 'Falha ao gravar itens da venda Shopee' };
  }

  const missing = items.filter((i) => !i.product);
  if (missing.length > 0 || items.length === 0) {
    return {
      motivo: 'produto_nao_mapeado',
      detalhes: {
        origem: 'shopee',
        itens_nao_mapeados: missing.map((i) => ({ titulo: i.title, sku: i.sku, shopee_item_id: i.shopeeItemId, quantidade: i.soldQuantity })),
      },
      titulo: 'Venda Shopee com produto não vinculado ao catálogo',
    };
  }
  if (items.some((i) => costOf(i.product) <= 0)) {
    return { motivo: 'custo_zerado', detalhes: { origem: 'shopee' }, titulo: 'Venda Shopee com produto sem preço' };
  }
  return null;
}

async function history(supabase: any, orderId: string, status: string, notes: string) {
  await supabase.from('order_status_history').insert({ order_id: orderId, status, notes });
}

async function notifyReseller(supabase: any, userId: string, title: string, message: string, type: string) {
  const { error } = await supabase.from('notifications').insert({
    user_id: userId, title, message, type, action_url: '/reseller/pedidos', action_label: 'Ver Pedido',
  });
  if (error) console.warn('[shopee] Falha ao notificar parceiro:', error.message);
}

async function createOrder(supabase: any, integ: ShopeeIntegration, detail: any) {
  const sn = String(detail.order_sn);
  const items = await compileItems(supabase, detail, integ.user_id);
  const amount = fulfillmentTotal(items);
  const addr = detail.recipient_address ?? {};

  const { data: number, error: numError } = await supabase.rpc('generate_order_number');
  check(numError, 'Falha ao gerar número do pedido');

  const { data: order, error } = await supabase.from('orders').insert({
    user_id: integ.user_id,
    reseller_id: integ.user_id,
    order_number: number,
    marketplace: 'shopee',
    shopee_order_id: sn,
    shopee_status: detail.order_status,
    shopee_items_claimed_at: iso(),
    total_amount: Number(detail.total_amount ?? 0),
    payment_method: 'pix',
    payment_status: 'pending',
    status: 'pendente',
    // Referência que o gerador de PIX envia ao n8n/Mercado Pago (localiza o pedido no retorno)
    external_reference: `ml_pay_${number}`,
    fulfillment_amount: amount,
    tracking_code: detail.package_list?.[0]?.tracking_number || null,
    shipping_method_name: detail.shipping_carrier || null,
    // A Shopee pode mascarar estes dados; o envio usa a etiqueta oficial
    shipping_address: {
      name: addr.name || detail.buyer_username || 'Comprador Shopee',
      receiver_name: addr.name || detail.buyer_username || 'Comprador Shopee',
      phone: addr.phone || null,
      street: addr.full_address || null,
      neighborhood: addr.district || null,
      city: addr.city || null,
      state: addr.state || null,
      zip_code: addr.zipcode || null,
    },
    notes: `Pedido via Shopee #${sn}. Custo Lojafy: R$ ${amount.toFixed(2)}`,
  }).select('id, order_number').single();

  // Push e sincronização podem chegar juntos: o índice único garante um pedido só
  if (error?.code === '23505') return { action: 'exists' };
  check(error, 'Falha ao criar pedido');

  await history(supabase, order.id, 'pendente', `Venda Shopee #${sn} recebida (custo Lojafy R$ ${amount.toFixed(2)}).`);
  const problem = await saveItems(supabase, order.id, items);
  if (problem) {
    await flagOrderPendencia(supabase, order.id, problem.motivo, problem.detalhes, problem.titulo);
  } else {
    await notifyReseller(supabase, integ.user_id, '🧡 Nova venda na Shopee!',
      `Pedido #${order.order_number} (Shopee #${sn}) — pague R$ ${amount.toFixed(2).replace('.', ',')} para liberar o envio.`,
      'payment_pending');
  }

  try {
    await supabase.functions.invoke('dispatch-webhook', { body: { event_type: 'order.created', order_id: order.id } });
  } catch (e) {
    console.warn('[shopee] Falha ao disparar order.created:', e);
  }
  return { action: problem ? 'created_pending_review' : 'created' };
}

async function cancelOrder(supabase: any, order: any, detail: any) {
  const sn = order.shopee_order_id;
  if (!['cancelado', 'cancelled'].includes(order.status) && order.payment_status !== 'paid') {
    const { data: canceled, error } = await supabase.from('orders').update({
      status: 'cancelado',
      payment_status: 'failed',
      shopee_status: 'CANCELLED',
      cancelado_em: iso(),
      cancelamento_motivo: `Cancelado na Shopee${detail.cancel_reason ? `: ${detail.cancel_reason}` : ''}`,
      pix_qr_code: null,
      pix_qr_code_base64: null,
      payment_expires_at: null,
      pendencia_motivo: null,
      updated_at: iso(),
    }).eq('id', order.id).neq('payment_status', 'paid').select('id').maybeSingle();
    check(error, 'Falha ao cancelar pedido');
    if (!canceled) throw new Error('O pedido foi pago durante o cancelamento; será reprocessado.');
    await history(supabase, order.id, 'cancelado', `Venda #${sn} cancelada na Shopee.`);
    await notifyReseller(supabase, order.reseller_id, '❌ Pedido cancelado na Shopee',
      `O pedido #${order.order_number} foi cancelado na Shopee. Não é preciso pagar.`, 'order_canceled');
    return { action: 'canceled' };
  }

  // Já pago à Lojafy: envolve dinheiro e mercadoria, quem decide é o admin
  if (order.payment_status === 'paid' && !['cancelado', 'cancelled'].includes(order.status)) {
    if (SHIPPED.has(order.status)) {
      await history(supabase, order.id, order.status, `Venda #${sn} cancelada na Shopee após o envio.`);
    } else {
      await flagOrderPendencia(supabase, order.id, 'cancelado_na_shopee',
        { origem: 'shopee', motivo: detail.cancel_reason ?? null, orientacao: 'Não enviar. Avaliar o estorno ao parceiro.' },
        'Venda cancelada na Shopee com pedido já pago');
    }
  }
  const { error } = await supabase.from('orders').update({ shopee_status: 'CANCELLED' }).eq('id', order.id);
  check(error, 'Falha ao registrar cancelamento');
  return { action: 'cancel_flagged' };
}

async function updateOrder(supabase: any, integ: ShopeeIntegration, order: any, detail: any) {
  if (detail.order_status === 'CANCELLED') {
    return order.shopee_status === 'CANCELLED' ? { action: 'unchanged' } : cancelOrder(supabase, order, detail);
  }

  const patch: Record<string, unknown> = {};
  if (detail.order_status !== order.shopee_status) patch.shopee_status = detail.order_status;
  const tracking = detail.package_list?.[0]?.tracking_number;
  if (tracking && !order.tracking_code) patch.tracking_code = tracking;
  if (Object.keys(patch).length > 0) {
    const { error } = await supabase.from('orders').update(patch).eq('id', order.id);
    check(error, 'Falha ao atualizar pedido');
  }

  // SKU cadastrado depois da venda, ou importação interrompida antes de gravar os itens
  const canRemap = order.payment_status !== 'paid' && (
    (order.status === 'pendencia' && REMAPPABLE.has(order.pendencia_motivo)) ||
    (order.status === 'pendente' && order.items_count === 0)
  );
  if (canRemap) {
    const items = await compileItems(supabase, detail, integ.user_id);
    const ready = items.length > 0 && items.every((i) => i.product && costOf(i.product) > 0);
    if (ready || order.status === 'pendente') {
      const { data: claimed, error } = await supabase.rpc('shopee_claim_order_items', { p_order_id: order.id });
      check(error, 'Falha ao reservar itens do pedido');
      if (!claimed) return { action: 'busy' };
      const problem = await saveItems(supabase, order.id, items);
      if (problem) {
        await flagOrderPendencia(supabase, order.id, problem.motivo, problem.detalhes, problem.titulo);
        return { action: 'pending_review' };
      }
      const { error: upError } = await supabase.from('orders').update({
        status: 'pendente', pendencia_motivo: null, fulfillment_amount: fulfillmentTotal(items), updated_at: iso(),
      }).eq('id', order.id).neq('payment_status', 'paid');
      check(upError, 'Falha ao liberar pedido');
      await history(supabase, order.id, 'pendente', 'Produtos vinculados ao catálogo. Pedido liberado para pagamento.');
      return { action: 'remapped' };
    }
  }
  return { action: Object.keys(patch).length > 0 ? 'updated' : 'unchanged' };
}

/** Cria ou atualiza o pedido correspondente a uma venda da Shopee. Idempotente. */
export async function processOrderDetail(supabase: any, integ: ShopeeIntegration, detail: any) {
  // Inclui arquivados de propósito: um pedido arquivado não deve ser importado de novo
  const { data: existing, error } = await supabase.from('orders')
    .select('id, order_number, reseller_id, status, payment_status, pendencia_motivo, shopee_order_id, shopee_status, tracking_code, is_archived, order_items(id)')
    .eq('shopee_order_id', String(detail.order_sn)).maybeSingle();
  check(error, 'Falha ao buscar pedido');

  if (existing) {
    if (existing.reseller_id !== integ.user_id) return { action: 'other_owner' };
    if (existing.is_archived) return { action: 'archived' };
    return updateOrder(supabase, integ, { ...existing, items_count: existing.order_items?.length ?? 0 }, detail);
  }
  if (!IMPORTABLE.has(detail.order_status)) return { action: 'skipped' };
  // Vendas de antes da conexão podem já ter sido compradas manualmente na Lojafy
  if (Number(detail.create_time ?? 0) * 1000 < new Date(integ.connected_at).getTime()) return { action: 'before_connection' };
  return createOrder(supabase, integ, detail);
}

export async function fetchOrderDetails(supabase: any, cfg: ShopeeConfig, integ: ShopeeIntegration, sns: string[]) {
  const details: any[] = [];
  for (let i = 0; i < sns.length; i += 50) {
    const shop = await getShopToken(supabase, cfg, integ.id);
    const json = await shopGet(cfg, shop, '/api/v2/order/get_order_detail', {
      order_sn_list: sns.slice(i, i + 50).join(','),
      response_optional_fields: DETAIL_FIELDS,
    });
    details.push(...(json.response?.order_list ?? []));
  }
  return details;
}

/** Busca as vendas alteradas desde a última sincronização. */
export async function syncShop(supabase: any, cfg: ShopeeConfig, integ: ShopeeIntegration) {
  const startedAt = Date.now();
  const connected = new Date(integ.connected_at).getTime();
  // 1h de sobreposição para não perder vendas alteradas durante a execução anterior
  const from = integ.last_synced_at ? new Date(integ.last_synced_at).getTime() - 3_600_000 : connected;
  let start = Math.floor(Math.max(from, connected) / 1000);
  const end = Math.floor(startedAt / 1000);

  const sns = new Set<string>();
  while (start < end) {
    const to = Math.min(start + WINDOW_SECONDS, end);
    let cursor = '';
    let more = true;
    while (more) {
      const shop = await getShopToken(supabase, cfg, integ.id);
      const { response } = await shopGet(cfg, shop, '/api/v2/order/get_order_list', {
        time_range_field: 'update_time', time_from: start, time_to: to, page_size: 100, cursor,
      });
      for (const o of response?.order_list ?? []) sns.add(String(o.order_sn));
      const next = String(response?.next_cursor ?? '');
      more = !!response?.more && next !== '' && next !== cursor;
      cursor = next;
    }
    start = to;
  }

  // Pedidos esperando cadastro de SKU não mudam na Shopee, então entram sempre
  const { data: waiting, error } = await supabase.from('orders').select('shopee_order_id')
    .eq('reseller_id', integ.user_id).not('shopee_order_id', 'is', null)
    .eq('status', 'pendencia').in('pendencia_motivo', [...REMAPPABLE])
    .or('is_archived.is.null,is_archived.eq.false').limit(50);
  check(error, 'Falha ao buscar pendências');
  for (const o of waiting ?? []) sns.add(o.shopee_order_id);

  const summary: Record<string, number> = { found: sns.size, errors: 0 };
  let lastError: string | null = null;
  for (const detail of await fetchOrderDetails(supabase, cfg, integ, [...sns])) {
    try {
      const { action } = await processOrderDetail(supabase, integ, detail);
      summary[action] = (summary[action] ?? 0) + 1;
    } catch (e) {
      summary.errors++;
      lastError = `Pedido ${detail.order_sn}: ${e instanceof Error ? e.message : String(e)}`;
      console.error('[shopee]', lastError);
    }
  }

  // Com erro, a marca não avança e a próxima execução tenta a mesma janela
  await supabase.from('shopee_integrations').update({
    last_error: lastError,
    updated_at: iso(),
    ...(lastError ? {} : { last_synced_at: new Date(startedAt).toISOString() }),
  }).eq('id', integ.id);
  return summary;
}

const MAX_ATTEMPTS = 8;

/** Processa um push já autenticado e gravado em shopee_webhook_events. */
export async function processPushEvent(supabase: any, cfg: ShopeeConfig, event: any) {
  const done = (status: string, extra: Record<string, unknown> = {}) =>
    supabase.from('shopee_webhook_events').update({ status, processed_at: iso(), last_error: null, ...extra }).eq('id', event.id);

  try {
    const { data: integ, error } = await supabase.from('shopee_integrations').select('*')
      .eq('shop_id', event.shop_id).eq('is_active', true).maybeSingle();
    check(error, 'Falha ao buscar loja');
    if (!integ) return await done('ignored', { last_error: 'Loja não conectada' });

    // 2 = autorização cancelada pelo vendedor
    if (event.code === 2) {
      // Push atrasado, de antes de uma reconexão: não derruba a autorização nova
      const sentAt = Number(event.payload?.timestamp ?? 0) * 1000;
      if (sentAt && integ.last_refreshed_at && sentAt < new Date(integ.last_refreshed_at).getTime() - 60_000) {
        return await done('ignored', { last_error: 'Evento anterior à conexão atual' });
      }
      const { error: offError } = await supabase.from('shopee_integrations').update({
        is_active: false, access_token: null, refresh_token: null,
        last_error: 'Autorização cancelada na Shopee', updated_at: iso(),
      }).eq('id', integ.id);
      check(offError, 'Falha ao desconectar loja');
      return await done('processed');
    }

    // 3 = situação do pedido, 4 = código de rastreio
    const sn = event.payload?.data?.ordersn ?? event.payload?.data?.order_sn;
    if (![3, 4].includes(event.code) || !sn) return await done('ignored');

    const [detail] = await fetchOrderDetails(supabase, cfg, integ, [String(sn)]);
    if (!detail) throw new Error(`Pedido ${sn} não encontrado na Shopee`);
    const tracking = event.payload?.data?.tracking_no;
    if (event.code === 4 && tracking) {
      detail.package_list = [{ ...(detail.package_list?.[0] ?? {}), tracking_number: tracking }];
    }
    await processOrderDetail(supabase, integ, detail);
    return await done('processed');
  } catch (e) {
    const attempts = Number(event.attempts ?? 0) + 1;
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[shopee] Push ${event.id} falhou (${attempts}/${MAX_ATTEMPTS}):`, message);
    await supabase.from('shopee_webhook_events').update({
      status: attempts >= MAX_ATTEMPTS ? 'failed' : 'retry',
      attempts,
      last_error: message,
      next_retry_at: new Date(Date.now() + Math.min(2 ** attempts, 120) * 60_000).toISOString(),
    }).eq('id', event.id);
  }
}
