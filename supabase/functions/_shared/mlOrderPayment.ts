// Confirmação de pagamento de pedidos Mercado Livre — caminho único usado por
// webhook-mercadopago, webhook-n8n-payment e check-pending-payments.
//
// Regras:
//  - Status diferente de aprovado NUNCA cancela pedido ML (a venda continua no ML;
//    o cron de manutenção gera um novo PIX quando o atual vence).
//  - Aprovado em pedido pendente -> pago (o trigger define a etapa pela etiqueta).
//  - Aprovado em pedido já pago com outro pagamento -> crédito na carteira + alerta.
//  - Aprovado em pedido cancelado -> crédito na carteira + alerta.
//  - Valor pago menor que o PIX vigente -> pendência (não libera o pedido).
import { notifyMlOrder, flagOrderPendencia } from './mlOrderNotify.ts';
import { enqueueAdminAlert } from './email.ts';

const APPROVED = new Set(['approved', 'accredited', 'paid']);
const round2 = (v: number) => Math.round(v * 100) / 100;

export interface MlPaymentInput {
  status: string;
  paymentId?: string | number | null;
  amount?: number | null;
  source: 'mercadopago' | 'n8n' | 'polling';
}

async function creditWallet(supabase: any, order: any, amount: number, reason: string, paymentId: string) {
  const resellerId = order.reseller_id || order.user_id;
  const descricao = `${reason} — PIX ${paymentId} — Pedido #${order.order_number}`;
  const { data, error } = await supabase.rpc('ml_wallet_credit_for_order', {
    p_user_id: resellerId,
    p_order_id: order.id,
    p_amount: amount,
    p_referencia_tipo: 'credito_pagamento_pedido',
    p_descricao: descricao,
  });
  if (error) throw error;
  if (data?.already) return;

  const valor = amount.toFixed(2).replace('.', ',');
  await notifyMlOrder(supabase, order.id, 'credit', {
    dedupeKey: `${order.id}:credit:${paymentId}`,
    extraVars: { valor_creditado: valor, motivo: reason },
  });
  await enqueueAdminAlert(supabase, {
    titulo: `Pagamento convertido em crédito (${reason})`,
    orderId: order.id,
    numeroPedido: order.order_number,
    numeroPedidoMl: order.ml_order_id,
    detalhes: `PIX ${paymentId} de R$ ${valor} recebido. Valor creditado na carteira do parceiro.`,
    dedupeKey: `${order.id}:credit-alert:${paymentId}`,
  });
}

export async function handleMlOrderPayment(supabase: any, orderId: string, input: MlPaymentInput) {
  const status = String(input.status || '').toLowerCase();
  const paymentId = input.paymentId != null ? String(input.paymentId) : '';
  const amount = Number(input.amount ?? 0);

  const { data: order } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
  if (!order) return { handled: false, message: 'order_not_found' };

  if (!APPROVED.has(status)) {
    if (order.payment_status !== 'paid' && ['rejected', 'cancelled', 'refunded', 'charged_back'].includes(status)) {
      await supabase.from('order_status_history').insert({
        order_id: order.id,
        status: order.status,
        notes: `PIX ${paymentId || '-'} retornou "${status}" (${input.source}). Pedido mantido em aberto — novo PIX será gerado automaticamente.`,
      });
    }
    return { handled: true, message: `ml_payment_${status}_ignored` };
  }

  // Já pago: outro pagamento aprovado = duplicidade -> crédito
  if (order.payment_status === 'paid') {
    if (paymentId && order.payment_id && paymentId !== String(order.payment_id) && amount > 0) {
      await creditWallet(supabase, order, amount, 'Pagamento em duplicidade', paymentId);
      return { handled: true, message: 'duplicate_payment_credited' };
    }
    return { handled: true, message: 'already_paid' };
  }

  // Cancelado (ex.: venda cancelada no ML) -> crédito
  if (['cancelado', 'cancelled'].includes(order.status)) {
    const value = amount > 0 ? amount : Number(order.pix_amount ?? 0);
    if (value > 0 && paymentId) {
      await creditWallet(supabase, order, value, 'Pagamento após cancelamento', paymentId);
    }
    return { handled: true, message: 'paid_after_cancel_credited' };
  }

  // Valor menor que o cobrado
  const expected = Number(order.pix_amount ?? 0);
  if (expected > 0 && amount > 0 && amount + 0.01 < expected) {
    await flagOrderPendencia(supabase, order.id, 'valor_pago_menor', {
      payment_id: paymentId, valor_pago: amount, valor_esperado: expected, origem: input.source,
    }, 'Pagamento com valor menor que o cobrado');
    return { handled: true, message: 'amount_mismatch_pendencia' };
  }

  // Confirma (atômico: só quem ganhar a corrida segue)
  const { data: updated, error } = await supabase
    .from('orders')
    .update({
      payment_status: 'paid',
      payment_method: 'pix',
      payment_id: paymentId || order.payment_id,
      status: 'pago', // trigger ajusta para ag_liberacao_etiqueta se ainda não houver etiqueta
      pago_em: new Date().toISOString(),
      pendencia_motivo: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', order.id)
    .neq('payment_status', 'paid')
    .select('id, status')
    .maybeSingle();

  if (error) throw error;
  if (!updated) return { handled: true, message: 'already_paid_concurrently' };

  // Débito da carteira embutido no PIX: o trigger de quitação credita o saldo negativo
  // existente. Se a dívida já tinha sido quitada por outro pedido, devolve a parte paga a mais.
  const includedDebt = round2(
    Number(order.pix_amount ?? 0) - Math.max(Number(order.fulfillment_amount ?? 0) - Number(order.wallet_deducted ?? 0), 0),
  );
  if (includedDebt > 0.009) {
    const { data: settled } = await supabase
      .from('wallet_transactions')
      .select('valor')
      .eq('referencia_tipo', 'quitacao_debito_pedido')
      .eq('referencia_id', order.id)
      .eq('status', 'completed');
    const settledTotal = (settled || []).reduce((acc: number, t: any) => acc + Number(t.valor || 0), 0);
    const excess = round2(includedDebt - settledTotal);
    if (excess > 0.009) {
      await creditWallet(supabase, order, excess, 'Débito da carteira já quitado em outro pedido', paymentId || 'pix');
    }
  }

  await supabase.from('order_status_history').insert({
    order_id: order.id,
    status: updated.status,
    notes: `Pagamento PIX confirmado (${input.source})${paymentId ? ` — ID ${paymentId}` : ''}${amount ? ` — R$ ${amount.toFixed(2)}` : ''}`,
  });

  try {
    await supabase.functions.invoke('dispatch-webhook', {
      body: { event_type: 'order.paid', payload: { order_id: order.id } },
    });
  } catch (e) {
    console.error('[mlOrderPayment] Falha ao disparar order.paid:', e);
  }

  await notifyMlOrder(supabase, order.id, 'paid', { dedupeKey: `${order.id}:paid` });

  return { handled: true, message: 'ml_order_paid', status: updated.status };
}
