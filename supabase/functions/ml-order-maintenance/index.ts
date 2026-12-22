// ml-order-maintenance — cron a cada 10 min (pg_cron: ml-order-maintenance-10min)
//
// 1. Reprocessa notificações do Mercado Livre que falharam (ml_webhook_events)
// 2. Pedidos ML aguardando pagamento:
//    a. consulta o PIX no Mercado Pago (fallback se o webhook se perdeu)
//    b. lembretes ao parceiro em 2h, 12h e 20h de cada ciclo de 24h
//    c. PIX vencido ou ausente -> gera novo, avisa o parceiro e alerta o admin
// 3. Rede de segurança: pedido pago sem fulfillment do fornecedor
// 4. Dispara o envio da fila de e-mails
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { isInternalRequest, internalHeaders } from '../_shared/internalAuth.ts';
import { handleMlOrderPayment } from '../_shared/mlOrderPayment.ts';
import { notifyMlOrder, flagIfPaidManualDuplicate } from '../_shared/mlOrderNotify.ts';
import { enqueueAdminAlert, flushOutbox } from '../_shared/email.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
};

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const supabase = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
const MP_TOKEN = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN') ?? '';

const REMINDER_HOURS = [2, 12, 20];
const UNPAID_LOOKBACK_DAYS = 15;

async function callMlWebhook(body: Record<string, unknown>) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/ml-order-webhook`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify(body),
  });
  return await res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }));
}

async function retryFailedEvents() {
  const stuckBefore = new Date(Date.now() - 15 * 60_000).toISOString();
  const { data: events } = await supabase
    .from('ml_webhook_events')
    .select('id')
    .or(`and(status.eq.retry,next_retry_at.lte.${new Date().toISOString()}),and(status.in.(received,processing),created_at.lt.${stuckBefore})`)
    .order('created_at', { ascending: true })
    .limit(20);

  let retried = 0;
  for (const ev of events || []) {
    await callMlWebhook({ action: 'process_event', event_id: ev.id });
    retried++;
  }
  return retried;
}

async function pollMercadoPago(order: any): Promise<boolean> {
  if (!MP_TOKEN || !/^\d+$/.test(String(order.payment_id ?? ''))) return false;
  try {
    const res = await fetch(`https://api.mercadopago.com/v1/payments/${order.payment_id}`, {
      headers: { 'Authorization': `Bearer ${MP_TOKEN}` },
    });
    if (!res.ok) return false;
    const mp = await res.json();
    if (mp.status !== 'approved') return false;
    await handleMlOrderPayment(supabase, order.id, {
      status: mp.status,
      paymentId: String(mp.id),
      amount: Number(mp.transaction_amount ?? 0),
      source: 'polling',
    });
    return true;
  } catch (e) {
    console.warn(`[ml-order-maintenance] Falha ao consultar MP do pedido ${order.order_number}:`, e);
    return false;
  }
}

async function processUnpaidOrders() {
  const since = new Date(Date.now() - UNPAID_LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data: orders } = await supabase
    .from('orders')
    .select('id, order_number, ml_order_id, reseller_id, status, payment_status, payment_id, pix_qr_code, payment_expires_at, pix_amount, pix_regenerated_count, payment_reminder_count, fulfillment_amount, tracking_code, tracking_number, created_at')
    .not('ml_order_id', 'is', null)
    .in('payment_status', ['pending', 'failed'])
    .eq('status', 'pendente')
    .gte('created_at', since)
    .or('is_archived.is.null,is_archived.eq.false')
    .order('created_at', { ascending: false }) // mais recentes primeiro (prazo de despacho)
    .limit(100);

  const summary = { checked: 0, paid_by_polling: 0, paid_by_fora: 0, reminders: 0, pix_regenerated: 0 };

  for (const order of orders || []) {
    summary.checked++;

    // a. Pagamento confirmado no MP mas webhook perdido
    if (await pollMercadoPago(order)) {
      summary.paid_by_polling++;
      continue;
    }

    // Venda já paga "por fora" (pedido manual com a mesma etiqueta): para de cobrar e vai para pendência.
    // Vale também para pedidos anteriores à esteira — é exatamente o caso dos duplicados antigos.
    if (await flagIfPaidManualDuplicate(supabase, order)) {
      summary.paid_by_fora++;
      continue;
    }

    // Pedidos anteriores à esteira (sem fulfillment_amount): apenas a consulta acima.
    // Evita disparar PIX/lembretes em massa para pedidos antigos já tratados manualmente.
    if (order.fulfillment_amount == null) continue;

    const expired = !order.payment_expires_at || new Date(order.payment_expires_at).getTime() <= Date.now();

    // c. PIX vencido/ausente -> novo PIX
    if (!order.pix_qr_code || expired) {
      const result = await callMlWebhook({ action: 'regenerate_pix_internal', order_id: order.id, force: true });
      if (result?.success) {
        summary.pix_regenerated++;
        const count = Number(order.pix_regenerated_count ?? 0) + 1;
        await enqueueAdminAlert(supabase, {
          titulo: `Pedido sem pagamento há ${Math.round((Date.now() - new Date(order.created_at).getTime()) / 3_600_000)}h — novo PIX gerado`,
          orderId: order.id,
          numeroPedido: order.order_number,
          numeroPedidoMl: order.ml_order_id,
          detalhes: `O parceiro não pagou o PIX dentro do prazo. Novo PIX gerado automaticamente (${count}ª regeneração). Verifique o prazo de despacho no Mercado Livre.`,
          dedupeKey: `${order.id}:unpaid-alert:${count}`,
        });
      }
      continue;
    }

    // b. Lembretes 2h / 12h / 20h dentro de cada ciclo de 24h
    const hours = (Date.now() - new Date(order.created_at).getTime()) / 3_600_000;
    const cycle = Math.floor(hours / 24);
    const hoursInCycle = hours - cycle * 24;
    const due = REMINDER_HOURS.filter((h) => hoursInCycle >= h);
    if (due.length === 0) continue;
    const idx = due.length; // último lembrete devido neste ciclo

    const dedupeKey = `${order.id}:reminder:${cycle}:${idx}`;
    const { count: alreadySent } = await supabase
      .from('email_outbox')
      .select('id', { count: 'exact', head: true })
      .eq('dedupe_key', dedupeKey);
    const { data: marker } = await supabase
      .from('order_status_history')
      .select('id')
      .eq('order_id', order.id)
      .eq('notes', `Lembrete de pagamento ${cycle}:${idx} enviado`)
      .limit(1);
    if (alreadySent || (marker && marker.length > 0)) continue;

    await notifyMlOrder(supabase, order.id, 'payment_reminder', { dedupeKey, eventReason: `reminder_${REMINDER_HOURS[idx - 1]}h` });
    await supabase.from('orders').update({
      payment_reminder_count: Number(order.payment_reminder_count ?? 0) + 1,
      last_payment_reminder_at: new Date().toISOString(),
    }).eq('id', order.id);
    await supabase.from('order_status_history').insert({
      order_id: order.id,
      status: order.status,
      notes: `Lembrete de pagamento ${cycle}:${idx} enviado`,
    });
    summary.reminders++;
  }

  return summary;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  if (!(await isInternalRequest(req, supabase))) {
    return new Response(JSON.stringify({ error: 'Não autorizado' }), {
      status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const startedAt = Date.now();
  const report: Record<string, unknown> = {};

  try {
    report.events_retried = await retryFailedEvents();
  } catch (e) {
    report.events_error = String(e);
  }

  try {
    report.unpaid = await processUnpaidOrders();
  } catch (e) {
    report.unpaid_error = String(e);
  }

  try {
    const { data } = await supabase.rpc('ensure_paid_orders_have_fulfillments', { p_days: 7 });
    report.fulfillments_created = data ?? 0;
    if (Number(data ?? 0) > 0) {
      await enqueueAdminAlert(supabase, {
        titulo: 'Fulfillments criados pela rede de segurança',
        detalhes: `${data} fulfillment(s) foram criados para pedidos pagos que não tinham chegado ao fornecedor. Verifique os pedidos recentes.`,
        dedupeKey: `safety-net:${new Date().toISOString().slice(0, 13)}`,
      });
    }
  } catch (e) {
    report.fulfillments_error = String(e);
  }

  // Limpeza: eventos do ML já resolvidos com mais de 30 dias
  try {
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await supabase.from('ml_webhook_events').delete().in('status', ['processed', 'ignored']).lt('created_at', cutoff);
  } catch (e) {
    report.cleanup_error = String(e);
  }

  flushOutbox();
  report.duration_ms = Date.now() - startedAt;
  console.log('[ml-order-maintenance]', JSON.stringify(report));

  return new Response(JSON.stringify({ success: true, ...report }), {
    status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
});
