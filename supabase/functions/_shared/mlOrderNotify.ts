// Notificações padronizadas do ciclo de vida de pedidos Mercado Livre:
// e-mail (fila interna) + evento de webhook (CRM/n8n) + notificação in-app.
import { enqueueEmail, enqueueAdminAlert, type EmailVars } from './email.ts';
import { collaboratorEmails } from './collaborators.ts';
import { buildOrderData, emitCommunicationEvent, emitSupplierOrderEvent } from './communications.ts';

export type MlOrderEvent =
  | 'payment_required'   // venda chegou, PIX gerado
  | 'payment_reminder'   // lembrete 2h/12h/20h
  | 'pix_regenerated'    // PIX venceu, novo gerado
  | 'paid'               // pago (PIX ou carteira)
  | 'canceled'           // cancelado no ML
  | 'credit'             // pagamento virou crédito na carteira
  | 'pending_review';    // pendência — exige ação do admin

const WEBHOOK_EVENT: Record<MlOrderEvent, string | null> = {
  payment_required: 'order.pix_generated',
  payment_reminder: 'order.payment_reminder',
  pix_regenerated: 'order.pix_generated',
  paid: null,              // order.paid é disparado pelo fluxo de confirmação
  canceled: 'order.canceled',
  credit: 'order.updated',   // event_reason: credit (crédito na carteira, não é reembolso)
  pending_review: 'order.pending_review',
};

const EMAIL_TEMPLATE: Partial<Record<MlOrderEvent, string>> = {
  payment_required: 'ml_order_payment_required',
  payment_reminder: 'ml_order_payment_reminder',
  pix_regenerated: 'ml_order_pix_regenerated',
  paid: 'ml_order_paid',
  canceled: 'ml_order_canceled',
  credit: 'ml_payment_credit',
};

export const STAGE_LABEL: Record<string, string> = {
  pendente: 'Aguardando pagamento',
  ag_liberacao_etiqueta: 'Aguardando emissão da etiqueta',
  pago: 'Aguardando recebimento da expedição',
  recebido: 'Recebido pela expedição',
  embalado: 'Embalado — aguardando envio',
  enviado: 'Enviado',
  finalizado: 'Finalizado',
  cancelado: 'Cancelado',
  pendencia: 'Em análise pela equipe Lojafy',
};

const money = (v: unknown) => Number(v ?? 0).toFixed(2).replace('.', ',');

function formatDateBR(iso?: string | null): string {
  if (!iso) return '-';
  return new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
}

export async function loadContext(supabase: any, orderId: string) {
  const { data: order } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
  if (!order) return null;

  const resellerId = order.reseller_id || order.user_id;
  const [{ data: profile }, { data: items }] = await Promise.all([
    supabase.from('profiles').select('first_name, last_name').eq('user_id', resellerId).maybeSingle(),
    supabase.from('order_items').select('quantity, product_snapshot').eq('order_id', orderId),
  ]);

  let email: string | null = null;
  try {
    const { data: authUser } = await supabase.auth.admin.getUserById(resellerId);
    email = authUser?.user?.email ?? null;
  } catch { /* sem e-mail */ }

  const nome = `${profile?.first_name ?? ''} ${profile?.last_name ?? ''}`.trim() || 'Parceiro';
  const produtos = (items || [])
    .map((i: any) => `${i.quantity}x ${i.product_snapshot?.name ?? 'Produto'}`)
    .join(', ') || '-';

  return { order, resellerId, email, nome, produtos };
}

export function buildOrderVars(ctx: NonNullable<Awaited<ReturnType<typeof loadContext>>>, extra: EmailVars = {}): EmailVars {
  const { order } = ctx;
  const baseUrl = (Deno.env.get('PUBLIC_SITE_URL') || 'https://lojafy.app').replace(/\/$/, '');
  const pix = order.pix_qr_code || '';
  const hours = Math.max(1, Math.round((Date.now() - new Date(order.created_at).getTime()) / 3_600_000));

  return {
    nome_parceiro: ctx.nome,
    numero_pedido: order.order_number,
    numero_pedido_ml: order.ml_order_id ?? order.shopee_order_id ?? '-',
    produtos: ctx.produtos,
    valor_venda: money(order.total_amount),
    valor_pagar: money(order.pix_amount ?? 0),
    valor_abatido_carteira: money(order.wallet_deducted ?? 0),
    valor_pago: money(Number(order.fulfillment_amount ?? 0)),
    forma_pagamento: Number(order.pix_amount ?? 0) > 0
      ? (Number(order.wallet_deducted ?? 0) > 0 ? 'carteira + PIX' : 'PIX')
      : 'carteira',
    etapa: STAGE_LABEL[order.status] ?? order.status,
    link_pagamento: `${baseUrl}/pagar/${order.id}`,
    link_pedido: `${baseUrl}/reseller/pedidos`,
    pix_copia_cola: pix || 'PIX indisponível no momento — acesse o link de pagamento para gerar um novo.',
    // Sem PIX no momento: o QR aponta para o link de pagamento (que gera o PIX na hora)
    qr_code_url: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(pix || `${baseUrl}/pagar/${order.id}`)}`,
    expira_em: formatDateBR(order.payment_expires_at),
    horas_aguardando: hours,
    ...extra,
  };
}

/**
 * Notifica o parceiro (e-mail + webhook + in-app). Nunca lança erro.
 * dedupeKey evita reenvio do mesmo e-mail (ex.: `${orderId}:reminder:2`).
 */
export async function notifyMlOrder(supabase: any, orderId: string, event: MlOrderEvent, opts: {
  dedupeKey?: string;
  extraVars?: EmailVars;
  eventReason?: string;
  alertDetails?: string;
} = {}) {
  try {
    const ctx = await loadContext(supabase, orderId);
    if (!ctx) return;
    const vars = buildOrderVars(ctx, opts.extraVars);
    const dedupe = opts.dedupeKey ?? `${orderId}:${event}`;

    // 1. Comunicação ao parceiro (módulo Comunicação: e-mail e/ou webhook, com o payload completo).
    //    Sem comunicação cadastrada para o evento, cai no envio antigo para nada se perder.
    const slug = EMAIL_TEMPLATE[event];
    if (slug) {
      let handled = false;
      try {
        const built = await buildOrderData(supabase, ctx.order);
        const extra = { event_reason: opts.eventReason ?? event, ...(opts.extraVars ?? {}) };
        const r = await emitCommunicationEvent(supabase, `ml_order.${event}`, {
          dedupeKey: dedupe,
          recipients: [built.reseller],
          orderId,
          data: { ...built.data, event: extra },
          vars,
          legacyEmailKey: () => dedupe,
        });
        handled = r.handled;

        // Pedido pago: avisa cada fornecedor com produtos no pedido
        if (event === 'paid') {
          await emitSupplierOrderEvent(supabase, 'supplier.order_paid', ctx.order, built, `${orderId}:supplier_paid`);
        }
      } catch (e) {
        console.warn('[mlOrderNotify] Falha no módulo Comunicação, usando envio direto:', e);
      }
      if (!handled) {
        await enqueueEmail(supabase, { slug, to: ctx.email, vars, orderId, dedupeKey: dedupe });
        for (const to of await collaboratorEmails(supabase, ctx.resellerId)) {
          await enqueueEmail(supabase, {
            slug, to, vars, orderId, dedupeKey: `${dedupe}:colaborador:${to}`, accountName: ctx.nome,
          });
        }
      }
    }

    // 2. Evento de webhook (CRM / grupo do parceiro)
    const webhookEvent = WEBHOOK_EVENT[event];
    if (webhookEvent) {
      try {
        await supabase.functions.invoke('dispatch-webhook', {
          body: {
            event_type: webhookEvent,
            order_id: orderId,
            event_reason: opts.eventReason ?? event,
            payload: { order_id: orderId, event_reason: opts.eventReason ?? event, notification: vars },
          },
        });
      } catch (e) {
        console.warn(`[mlOrderNotify] Falha ao disparar ${webhookEvent}:`, e);
      }
    }

    // 3. Notificação in-app
    const inApp: Partial<Record<MlOrderEvent, { title: string; message: string; type: string }>> = {
      payment_required: {
        title: '⚡ Nova venda ML: pague o pedido!',
        message: `Pedido #${vars.numero_pedido} (ML #${vars.numero_pedido_ml}) — pague R$ ${vars.valor_pagar} para liberar o envio.`,
        type: 'payment_pending',
      },
      payment_reminder: {
        title: '⏰ Pedido aguardando pagamento',
        message: `Pedido #${vars.numero_pedido} aguarda pagamento há ${vars.horas_aguardando}h (R$ ${vars.valor_pagar}).`,
        type: 'payment_pending',
      },
      pix_regenerated: {
        title: '🔁 Novo PIX gerado',
        message: `O PIX do pedido #${vars.numero_pedido} venceu. Geramos um novo de R$ ${vars.valor_pagar}.`,
        type: 'payment_pending',
      },
      paid: {
        title: '✅ Pedido pago!',
        message: `Pedido #${vars.numero_pedido} pago (${vars.forma_pagamento}). Status: ${vars.etapa}.`,
        type: 'order_paid',
      },
      canceled: {
        title: '❌ Pedido cancelado no ML',
        message: `Pedido #${vars.numero_pedido} foi cancelado no Mercado Livre.${opts.extraVars?.valor_estornado ? ` R$ ${opts.extraVars.valor_estornado} estornados na carteira.` : ''}`,
        type: 'order_canceled',
      },
      credit: {
        title: '💰 Crédito na carteira',
        message: `R$ ${opts.extraVars?.valor_creditado ?? '0,00'} creditados referente ao pedido #${vars.numero_pedido}.`,
        type: 'wallet_credit',
      },
    };
    const n = inApp[event];
    if (n) {
      await supabase.from('notifications').insert({
        user_id: ctx.resellerId,
        title: n.title,
        message: n.message,
        type: n.type,
        action_url: event === 'credit' ? '/reseller/financeiro' : '/reseller/pedidos',
        action_label: 'Ver Pedido',
      });
    }

    // 4. Pendência: alerta interno
    if (event === 'pending_review') {
      await enqueueAdminAlert(supabase, {
        titulo: opts.extraVars?.titulo ? String(opts.extraVars.titulo) : 'Pedido em pendência',
        orderId,
        numeroPedido: ctx.order.order_number,
        numeroPedidoMl: ctx.order.ml_order_id,
        nomeParceiro: ctx.nome,
        detalhes: opts.alertDetails ?? ctx.order.pendencia_motivo ?? '-',
        dedupeKey: dedupe,
      });
    }
  } catch (err) {
    console.error(`[mlOrderNotify] Erro ao notificar ${event} do pedido ${orderId}:`, err);
  }
}

/** Coloca o pedido em pendência (sem cobrar/liberar) e alerta o admin. */
export async function flagOrderPendencia(supabase: any, orderId: string, motivo: string, detalhes?: unknown, titulo?: string) {
  await supabase.from('orders').update({
    status: 'pendencia',
    pendencia_motivo: motivo,
    pendencia_detalhes: detalhes ?? null,
    pendencia_em: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('id', orderId);

  await supabase.from('order_status_history').insert({
    order_id: orderId,
    status: 'pendencia',
    notes: `Pendência: ${motivo}`,
  });

  await notifyMlOrder(supabase, orderId, 'pending_review', {
    dedupeKey: `${orderId}:pendencia:${motivo}`,
    extraVars: { titulo: titulo ?? 'Pedido em pendência' },
    alertDetails: `${motivo}${detalhes ? `\n\n${JSON.stringify(detalhes, null, 2)}` : ''}`,
  });
}

/**
 * Pedido "por fora": o parceiro comprou pelo checkout (método etiqueta) usando a etiqueta
 * desta venda do ML, em vez de pagar o pedido importado automaticamente.
 * Só conta pedido manual PAGO — um manual não pago expira sozinho e não deve travar a cobrança.
 */
export async function findPaidManualDuplicate(
  supabase: any,
  order: { id: string; tracking_code?: string | null; tracking_number?: string | null },
) {
  const codes = [...new Set(
    [order.tracking_code, order.tracking_number]
      .map((c) => (typeof c === 'string' ? c.trim() : ''))
      .filter((c) => /^[A-Za-z0-9-]{6,40}$/.test(c)),
  )];
  if (codes.length === 0) return null;

  const filters = codes.flatMap((c) => [`tracking_code.ilike.${c}`, `tracking_number.ilike.${c}`]);
  const { data, error } = await supabase
    .from('orders')
    .select('id, order_number, status, payment_status, total_amount, created_at')
    .is('ml_order_id', null)
    .neq('id', order.id)
    .eq('payment_status', 'paid')
    .neq('status', 'cancelado')
    .or(filters.join(','))
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) {
    console.warn('[mlOrderNotify] Falha ao procurar pedido manual duplicado:', error);
    return null;
  }
  return data?.[0] ?? null;
}

/** Se a venda ML já foi paga por fora, coloca em pendência (sem cobrar) e avisa o admin. */
export async function flagIfPaidManualDuplicate(
  supabase: any,
  order: { id: string; tracking_code?: string | null; tracking_number?: string | null },
): Promise<boolean> {
  const manual = await findPaidManualDuplicate(supabase, order);
  if (!manual) return false;
  await flagOrderPendencia(supabase, order.id, 'possivel_duplicidade', {
    pedido_manual_id: manual.id,
    pedido_manual_numero: manual.order_number,
    pedido_manual_status: manual.status,
    pedido_manual_valor: manual.total_amount,
    rastreio: order.tracking_code || order.tracking_number,
    orientacao: 'O parceiro pagou esta venda por um pedido manual com a mesma etiqueta. Se confirmado, use "Cancelar venda duplicada": o pedido ML é cancelado e o débito da carteira é estornado.',
  }, 'Venda ML já paga por fora (pedido manual duplicado)');
  return true;
}
