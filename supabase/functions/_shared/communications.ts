// Comunicação: origem → payload JSON → transmissão.
//
//   1. Origem: um evento da plataforma (ex.: venda ML chegou) ou um agendamento (todo dia às 09:00).
//   2. Payload: JSON padronizado com todo o contexto (pedido, itens, revendedor, fornecedores, links)
//      + `vars` (valores planos usados nos templates de e-mail).
//   3. Transmissão: e-mail (fila email_outbox) e/ou webhook (n8n → WhatsApp, CRM, grupos).
//
// Cada envio fica registrado em communication_dispatches (com o payload), deduplicado por
// (comunicação, dedupe_key). Webhooks são entregues pelo communication-processor, com nova tentativa.
import { enqueueEmail, getEmailSettings, type EmailVars } from './email.ts';
import { collaboratorEmails } from './collaborators.ts';
import { internalHeaders } from './internalAuth.ts';

export type Audience = 'reseller' | 'supplier' | 'customer' | 'admin';

export interface CommRecipient {
  type: Audience;
  id: string | null;
  name: string;
  emails: string[];
  phone: string | null;
  [key: string]: unknown;
}

export interface CommunicationRow {
  id: string;
  slug: string;
  name: string;
  audience: Audience;
  origin_type: 'event' | 'schedule';
  origin_key: string;
  schedule_time: string;
  schedule_days: number[];
  last_run_on: string | null;
  channels: {
    email?: { enabled?: boolean; template_slug?: string; recipients?: 'audience' | 'fixed' | 'both'; fixed?: string[] };
    webhook?: { enabled?: boolean; url?: string; secret?: string };
  };
  enabled: boolean;
  is_system: boolean;
}

// -----------------------------------------------------------------------------
// Catálogo de origens
// -----------------------------------------------------------------------------
export const COMM_EVENTS: Array<{ key: string; audience: Audience; label: string; description: string }> = [
  { key: 'ml_order.payment_required', audience: 'reseller', label: 'Venda ML chegou (pagar pedido)', description: 'Venda importada do Mercado Livre e PIX gerado para o valor que a carteira não cobriu.' },
  { key: 'ml_order.payment_reminder', audience: 'reseller', label: 'Lembrete de pagamento', description: 'Venda ML ainda não paga: 2h, 12h e 20h após a chegada.' },
  { key: 'ml_order.pix_regenerated', audience: 'reseller', label: 'Novo PIX gerado', description: 'O PIX venceu (24h) e um novo foi gerado.' },
  { key: 'ml_order.paid', audience: 'reseller', label: 'Pedido pago', description: 'Venda ML paga por PIX ou carteira.' },
  { key: 'ml_order.canceled', audience: 'reseller', label: 'Pedido cancelado', description: 'Venda cancelada no Mercado Livre.' },
  { key: 'ml_order.credit', audience: 'reseller', label: 'Pagamento virou crédito', description: 'Pagamento convertido em crédito na carteira.' },
  { key: 'supplier.order_paid', audience: 'supplier', label: 'Pedido pago para separar', description: 'Venda ML paga com produtos do fornecedor (um envio por fornecedor).' },
  { key: 'admin.alert', audience: 'admin', label: 'Alerta interno da esteira', description: 'Pendências, falhas de PIX, pagamentos sem verificação e demais exceções.' },
];

export const COMM_SCHEDULES: Array<{ key: string; audience: Audience; label: string; description: string }> = [
  { key: 'reseller.pending_ml_orders', audience: 'reseller', label: 'Vendas ML aguardando pagamento', description: 'Um envio por revendedor com vendas ML não pagas (últimos 15 dias).' },
  { key: 'supplier.orders_to_receive', audience: 'supplier', label: 'Pedidos pagos a receber', description: 'Um envio por fornecedor com pedidos pagos ainda sem "Recebi o pedido".' },
  { key: 'admin.daily_summary', audience: 'admin', label: 'Resumo da operação', description: 'Números da esteira de pedidos (um envio para a equipe).' },
];

// -----------------------------------------------------------------------------
// Utilidades
// -----------------------------------------------------------------------------
export const siteUrl = () => (Deno.env.get('PUBLIC_SITE_URL') || 'https://lojafy.app').replace(/\/$/, '');
export const money = (v: unknown) => Number(v ?? 0).toFixed(2).replace('.', ',');

const STATUS_LABEL: Record<string, string> = {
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

/** Data/hora atual em Brasília: { date: 'YYYY-MM-DD', time: 'HH:MM', weekday: 0..6 } */
export function nowInSaoPaulo() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${hour}:${parts.minute}`, weekday: wd };
}

async function userEmail(supabase: any, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  try {
    const { data } = await supabase.auth.admin.getUserById(userId);
    return data?.user?.email ?? null;
  } catch {
    return null;
  }
}

async function supplierOrgsByIds(supabase: any, ids: string[]) {
  if (ids.length === 0) return [];
  const { data } = await supabase
    .from('supplier_organizations')
    .select('id, owner_user_id, trade_name, legal_name, email, phone')
    .in('id', ids);
  return data ?? [];
}

async function supplierRecipient(supabase: any, org: any): Promise<CommRecipient> {
  const emails = [org.email, await userEmail(supabase, org.owner_user_id)]
    .filter((e): e is string => !!e && e.includes('@'));
  return {
    type: 'supplier',
    id: org.id,
    name: org.trade_name || org.legal_name || 'Fornecedor',
    emails: [...new Set(emails.map((e) => e.toLowerCase()))],
    phone: org.phone ?? null,
    owner_user_id: org.owner_user_id,
  };
}

async function adminRecipient(supabase: any): Promise<CommRecipient> {
  const settings = await getEmailSettings(supabase);
  return {
    type: 'admin',
    id: null,
    name: 'Equipe Lojafy',
    emails: (settings.admin_alert_emails ?? []).filter((e: string) => e.includes('@')),
    phone: null,
  };
}

// -----------------------------------------------------------------------------
// Payload de pedido (base de todos os eventos de pedido)
// -----------------------------------------------------------------------------
export async function buildOrderData(supabase: any, order: any) {
  const resellerId = order.reseller_id || order.user_id;
  const [{ data: profile }, { data: items }] = await Promise.all([
    supabase.from('profiles').select('first_name, last_name, phone, business_name').eq('user_id', resellerId).maybeSingle(),
    supabase.from('order_items')
      .select('product_id, quantity, unit_price, total_price, supplier_organization_id, product_snapshot, product:products(name, sku, image_url)')
      .eq('order_id', order.id),
  ]);
  const email = await userEmail(supabase, resellerId);
  const orgIds = [...new Set((items ?? []).map((i: any) => i.supplier_organization_id).filter(Boolean))] as string[];
  const orgs = await supplierOrgsByIds(supabase, orgIds);
  const base = siteUrl();
  const resellerName = `${profile?.first_name ?? ''} ${profile?.last_name ?? ''}`.trim() || 'Parceiro';

  const reseller: CommRecipient = {
    type: 'reseller',
    id: resellerId,
    name: resellerName,
    emails: email ? [email] : [],
    phone: profile?.phone ?? null,
    business_name: profile?.business_name ?? null,
  };

  const itemList = (items ?? []).map((i: any) => ({
    product_id: i.product_id,
    name: i.product_snapshot?.name ?? i.product?.name ?? 'Produto',
    sku: i.product_snapshot?.sku ?? i.product?.sku ?? null,
    image_url: i.product_snapshot?.image_url ?? i.product?.image_url ?? null,
    quantity: i.quantity,
    unit_price: i.unit_price,
    total_price: i.total_price,
    supplier_organization_id: i.supplier_organization_id ?? null,
  }));

  return {
    reseller,
    supplierOrgs: orgs,
    data: {
      order: {
        id: order.id,
        number: order.order_number,
        ml_order_id: order.ml_order_id ?? null,
        ml_shipment_id: order.ml_shipment_id ?? null,
        status: order.status,
        status_label: STATUS_LABEL[order.status] ?? order.status,
        payment_status: order.payment_status,
        total_amount: order.total_amount,
        fulfillment_amount: order.fulfillment_amount ?? null,
        wallet_deducted: order.wallet_deducted ?? 0,
        pix_amount: order.pix_amount ?? 0,
        tracking_code: order.tracking_code ?? order.tracking_number ?? null,
        shipping_address: order.shipping_address ?? null,
        created_at: order.created_at,
        payment_expires_at: order.payment_expires_at ?? null,
      },
      payment: {
        pix_copia_cola: order.pix_qr_code ?? null,
        link_pagamento: `${base}/pagar/${order.id}`,
        expires_at: order.payment_expires_at ?? null,
      },
      reseller,
      items: itemList,
      suppliers: orgs.map((o: any) => ({ id: o.id, name: o.trade_name || o.legal_name, email: o.email, phone: o.phone })),
      links: {
        pagamento: `${base}/pagar/${order.id}`,
        pedidos_revendedor: `${base}/reseller/pedidos`,
        pedidos_fornecedor: `${base}/supplier/pedidos`,
        admin: `${base}/super-admin/pedidos`,
      },
    },
  };
}

// -----------------------------------------------------------------------------
// Execução de uma comunicação para um destinatário
// -----------------------------------------------------------------------------
interface DispatchInput {
  origin: 'event' | 'schedule' | 'test' | 'manual';
  dedupeKey: string;
  recipient: CommRecipient;
  data: Record<string, unknown>;
  vars: EmailVars;
  orderId?: string | null;
  /** Mantém a chave de dedupe de e-mail anterior ao módulo (evita reenvio na transição). */
  legacyEmailKey?: (to: string) => string;
}

export function buildPayload(comm: CommunicationRow, input: Pick<DispatchInput, 'origin' | 'recipient' | 'data' | 'vars'>) {
  return {
    event: comm.origin_key,
    timestamp: new Date().toISOString(),
    communication: { slug: comm.slug, name: comm.name, audience: comm.audience },
    origin: { type: input.origin === 'event' || input.origin === 'schedule' ? comm.origin_type : input.origin, key: comm.origin_key },
    recipient: input.recipient,
    data: input.data,
    vars: input.vars,
  };
}

export async function dispatchCommunication(supabase: any, comm: CommunicationRow, input: DispatchInput) {
  const payload = buildPayload(comm, input);
  const wantsWebhook = !!(comm.channels?.webhook?.enabled && comm.channels.webhook.url);

  const { data: inserted, error } = await supabase
    .from('communication_dispatches')
    .upsert({
      communication_id: comm.id,
      communication_slug: comm.slug,
      origin: input.origin,
      origin_key: comm.origin_key,
      dedupe_key: input.dedupeKey,
      order_id: input.orderId ?? null,
      recipient: input.recipient,
      payload,
      webhook_status: wantsWebhook ? 'pending' : 'none',
      webhook_next_attempt_at: wantsWebhook ? new Date().toISOString() : null,
    }, { onConflict: 'communication_id,dedupe_key', ignoreDuplicates: true })
    .select('id');

  if (error) throw new Error(`communication_dispatches: ${error.message}`);
  const dispatchId = inserted?.[0]?.id;
  if (!dispatchId) return { duplicate: true };

  // E-mail
  const emailCfg = comm.channels?.email;
  if (emailCfg?.enabled && emailCfg.template_slug) {
    const mode = emailCfg.recipients ?? 'audience';
    const list = [
      ...(mode !== 'fixed' ? input.recipient.emails : []),
      ...(mode !== 'audience' ? (emailCfg.fixed ?? []) : []),
    ].map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@'));
    const direct = [...new Set(list)];
    // Sócios da conta recebem cópia. Ficam fora do payload: o webhook continua só com o titular.
    const copies = input.recipient.type === 'reseller' && mode !== 'fixed' && input.origin !== 'test'
      ? (await collaboratorEmails(supabase, input.recipient.id)).filter((e) => !direct.includes(e))
      : [];
    const recipients = [...direct, ...copies];

    let queued = 0;
    const reasons: string[] = [];
    for (const to of recipients) {
      const isCopy = copies.includes(to);
      const baseKey = input.legacyEmailKey ? input.legacyEmailKey(to) : `comm:${comm.slug}:${input.dedupeKey}:${to}`;
      const r = await enqueueEmail(supabase, {
        slug: emailCfg.template_slug,
        to,
        vars: input.vars,
        orderId: input.orderId ?? null,
        // A chave legada é uma só por pedido: sem o sufixo a cópia seria descartada como repetida
        dedupeKey: isCopy ? `${baseKey}:colaborador:${to}` : baseKey,
        accountName: isCopy ? input.recipient.name : undefined,
        flush: false,
      });
      if (r.queued) queued++;
      else if (r.reason) reasons.push(`${to}: ${r.reason}`);
    }
    await supabase.from('communication_dispatches').update({
      email_status: recipients.length === 0 ? 'skipped' : queued > 0 ? 'queued' : 'skipped',
      email_detail: recipients.length === 0
        ? 'Nenhum e-mail de destinatário'
        : `${queued}/${recipients.length} na fila${reasons.length ? ` — ${reasons.join('; ')}` : ''}`,
      updated_at: new Date().toISOString(),
    }).eq('id', dispatchId);
  }

  return { duplicate: false, dispatchId, webhook: wantsWebhook };
}

/** Dispara os processadores sem aguardar (os crons cobrem se falhar). */
export function flushCommunicationQueues(opts: { email?: boolean; webhook?: boolean } = { email: true, webhook: true }) {
  const base = Deno.env.get('SUPABASE_URL');
  if (opts.email !== false) {
    fetch(`${base}/functions/v1/email-outbox-processor`, { method: 'POST', headers: internalHeaders(), body: '{}' }).catch(() => {});
  }
  if (opts.webhook !== false) {
    fetch(`${base}/functions/v1/communication-processor`, { method: 'POST', headers: internalHeaders(), body: '{"only":"webhooks"}' }).catch(() => {});
  }
}

/**
 * Dispara as comunicações ligadas a um evento.
 * Retorna handled=false quando o módulo não tem nenhuma comunicação cadastrada para o evento
 * (ou a tabela ainda não existe) — o chamador então usa o envio antigo, para nada se perder.
 */
export async function emitCommunicationEvent(supabase: any, eventKey: string, input: {
  dedupeKey: string;
  recipients: CommRecipient[];
  data: Record<string, unknown>;
  vars: EmailVars;
  orderId?: string | null;
  legacyEmailKey?: (to: string) => string;
  /** Monta data/vars específicos por destinatário (ex.: itens de cada fornecedor). */
  perRecipient?: (r: CommRecipient) => { data?: Record<string, unknown>; vars?: EmailVars };
}): Promise<{ handled: boolean; dispatched: number }> {
  let comms: CommunicationRow[] = [];
  try {
    const { data, error } = await supabase
      .from('communications')
      .select('*')
      .eq('origin_type', 'event')
      .eq('origin_key', eventKey);
    if (error) throw error;
    comms = data ?? [];
  } catch (err) {
    console.warn(`[communications] Sem acesso ao módulo para ${eventKey}:`, err);
    return { handled: false, dispatched: 0 };
  }
  if (comms.length === 0) return { handled: false, dispatched: 0 };

  let dispatched = 0;
  let anyWebhook = false;
  for (const comm of comms.filter((c) => c.enabled)) {
    for (const recipient of input.recipients) {
      try {
        const extra = input.perRecipient?.(recipient) ?? {};
        const r = await dispatchCommunication(supabase, comm, {
          origin: 'event',
          dedupeKey: input.recipients.length > 1 && recipient.id ? `${input.dedupeKey}:${recipient.id}` : input.dedupeKey,
          recipient,
          data: { ...input.data, ...(extra.data ?? {}) },
          vars: { ...input.vars, ...(extra.vars ?? {}) },
          orderId: input.orderId,
          legacyEmailKey: comm.is_system ? input.legacyEmailKey : undefined,
        });
        if (!r.duplicate) dispatched++;
        if (r.webhook) anyWebhook = true;
      } catch (err) {
        console.error(`[communications] Falha em ${comm.slug}:`, err);
      }
    }
  }
  if (dispatched > 0) flushCommunicationQueues({ email: true, webhook: anyWebhook });
  return { handled: true, dispatched };
}

// -----------------------------------------------------------------------------
// Eventos de fornecedor derivados de um pedido
// -----------------------------------------------------------------------------
export async function emitSupplierOrderEvent(supabase: any, eventKey: string, order: any, built: Awaited<ReturnType<typeof buildOrderData>>, dedupeKey: string) {
  if (built.supplierOrgs.length === 0) return;
  const recipients = await Promise.all(built.supplierOrgs.map((o: any) => supplierRecipient(supabase, o)));
  const items = (built.data.items as any[]);
  await emitCommunicationEvent(supabase, eventKey, {
    dedupeKey,
    recipients,
    orderId: order.id,
    data: built.data,
    vars: {},
    perRecipient: (r) => {
      const mine = items.filter((i) => i.supplier_organization_id === r.id);
      return {
        data: { supplier: r, items: mine },
        vars: {
          nome_fornecedor: r.name,
          nome_parceiro: built.reseller.name,
          numero_pedido: order.order_number,
          numero_pedido_ml: order.ml_order_id ?? '-',
          produtos: mine.map((i) => `${i.quantity}x ${i.name}`).join(', ') || '-',
          quantidade_itens: mine.reduce((s, i) => s + Number(i.quantity ?? 0), 0),
          etapa: STATUS_LABEL[order.status] ?? order.status,
          link_painel: `${siteUrl()}/supplier/pedidos`,
        },
      };
    },
  });
}

// -----------------------------------------------------------------------------
// Origens agendadas: cada fonte devolve um item por destinatário
// -----------------------------------------------------------------------------
type ScheduledItem = { recipient: CommRecipient; data: Record<string, unknown>; vars: EmailVars };

function orderListHtml(rows: Array<{ numero: string; detalhe: string; link?: string }>) {
  const li = rows.map((r) =>
    `<li style="margin:6px 0"><strong>#${r.numero}</strong> — ${r.detalhe}${r.link ? ` · <a href="${r.link}">abrir</a>` : ''}</li>`,
  ).join('');
  return `<ul style="padding-left:18px;margin:12px 0">${li}</ul>`;
}

const escapeHtml = (v: unknown) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function sourcePendingMlOrders(supabase: any): Promise<ScheduledItem[]> {
  const since = new Date(Date.now() - 15 * 86_400_000).toISOString();
  const { data: orders } = await supabase
    .from('orders')
    .select('id, order_number, ml_order_id, user_id, reseller_id, total_amount, fulfillment_amount, pix_amount, created_at, is_archived')
    .not('ml_order_id', 'is', null)
    .in('payment_status', ['pending', 'failed'])
    .eq('status', 'pendente')
    .not('fulfillment_amount', 'is', null)
    .gte('created_at', since)
    .order('created_at', { ascending: true })
    .limit(500);

  const byReseller = new Map<string, any[]>();
  for (const o of (orders ?? []).filter((o: any) => !o.is_archived)) {
    const id = o.reseller_id || o.user_id;
    if (!byReseller.has(id)) byReseller.set(id, []);
    byReseller.get(id)!.push(o);
  }

  const base = siteUrl();
  const items: ScheduledItem[] = [];
  for (const [resellerId, list] of byReseller) {
    const { data: profile } = await supabase.from('profiles').select('first_name, last_name, phone').eq('user_id', resellerId).maybeSingle();
    const email = await userEmail(supabase, resellerId);
    const name = `${profile?.first_name ?? ''} ${profile?.last_name ?? ''}`.trim() || 'Parceiro';
    const amount = (o: any) => Number(o.pix_amount) > 0 ? Number(o.pix_amount) : Number(o.fulfillment_amount ?? 0);
    const total = list.reduce((s, o) => s + amount(o), 0);
    const rows = list.map((o) => ({
      numero: escapeHtml(o.order_number),
      detalhe: `ML #${escapeHtml(o.ml_order_id)} · R$ ${money(amount(o))}`,
      link: `${base}/pagar/${o.id}`,
    }));
    items.push({
      recipient: { type: 'reseller', id: resellerId, name, emails: email ? [email] : [], phone: profile?.phone ?? null },
      data: {
        orders: list.map((o) => ({
          id: o.id, number: o.order_number, ml_order_id: o.ml_order_id, amount_to_pay: amount(o),
          created_at: o.created_at, link_pagamento: `${base}/pagar/${o.id}`,
        })),
        total_to_pay: total,
      },
      vars: {
        nome_parceiro: name,
        quantidade_pedidos: list.length,
        valor_total: money(total),
        lista_pedidos: list.map((o) => `#${o.order_number} (ML #${o.ml_order_id}) R$ ${money(amount(o))} — ${base}/pagar/${o.id}`).join('\n'),
        lista_pedidos_html: orderListHtml(rows),
        link_pedido: `${base}/reseller/pedidos`,
      },
    });
  }
  return items;
}

async function sourceSupplierOrdersToReceive(supabase: any): Promise<ScheduledItem[]> {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const { data: orders } = await supabase
    .from('orders')
    .select('id, order_number, ml_order_id, status, created_at, is_archived, order_items(quantity, supplier_organization_id, product_snapshot)')
    .eq('payment_status', 'paid')
    .in('status', ['pago', 'ag_liberacao_etiqueta'])
    .gte('created_at', since)
    .limit(500);

  const byOrg = new Map<string, Array<{ order: any; items: any[] }>>();
  for (const o of (orders ?? []).filter((o: any) => !o.is_archived)) {
    const groups = new Map<string, any[]>();
    for (const it of o.order_items ?? []) {
      if (!it.supplier_organization_id) continue;
      if (!groups.has(it.supplier_organization_id)) groups.set(it.supplier_organization_id, []);
      groups.get(it.supplier_organization_id)!.push(it);
    }
    for (const [orgId, its] of groups) {
      if (!byOrg.has(orgId)) byOrg.set(orgId, []);
      byOrg.get(orgId)!.push({ order: o, items: its });
    }
  }

  const orgs = await supplierOrgsByIds(supabase, [...byOrg.keys()]);
  const base = siteUrl();
  const items: ScheduledItem[] = [];
  for (const org of orgs) {
    const list = byOrg.get(org.id) ?? [];
    const recipient = await supplierRecipient(supabase, org);
    const desc = (e: { order: any; items: any[] }) =>
      e.items.map((i) => `${i.quantity}x ${i.product_snapshot?.name ?? 'Produto'}`).join(', ');
    items.push({
      recipient,
      data: {
        orders: list.map((e) => ({
          id: e.order.id, number: e.order.order_number, ml_order_id: e.order.ml_order_id,
          status: e.order.status, status_label: STATUS_LABEL[e.order.status] ?? e.order.status,
          created_at: e.order.created_at,
          items: e.items.map((i) => ({ name: i.product_snapshot?.name ?? 'Produto', quantity: i.quantity })),
        })),
      },
      vars: {
        nome_fornecedor: recipient.name,
        quantidade_pedidos: list.length,
        lista_pedidos: list.map((e) => `#${e.order.order_number} — ${desc(e)} (${STATUS_LABEL[e.order.status] ?? e.order.status})`).join('\n'),
        lista_pedidos_html: orderListHtml(list.map((e) => ({
          numero: escapeHtml(e.order.order_number),
          detalhe: `${escapeHtml(desc(e))} · ${escapeHtml(STATUS_LABEL[e.order.status] ?? e.order.status)}`,
        }))),
        link_painel: `${base}/supplier/pedidos`,
      },
    });
  }
  return items;
}

async function sourceAdminDailySummary(supabase: any): Promise<ScheduledItem[]> {
  const since24 = new Date(Date.now() - 86_400_000).toISOString();
  const since15 = new Date(Date.now() - 15 * 86_400_000).toISOString();
  const count = async (q: any) => { const { count } = await q; return count ?? 0; };
  const head = () => supabase.from('orders').select('id', { count: 'exact', head: true });

  const [vendas, pagos, pendencia, etiqueta, recebimento] = await Promise.all([
    count(head().not('ml_order_id', 'is', null).gte('created_at', since24)),
    count(head().eq('payment_status', 'paid').gte('updated_at', since24).in('status', ['pago', 'ag_liberacao_etiqueta', 'recebido'])),
    count(head().eq('status', 'pendencia')),
    count(head().eq('status', 'ag_liberacao_etiqueta')),
    count(head().eq('status', 'pago').eq('payment_status', 'paid')),
  ]);
  const { data: waiting } = await supabase
    .from('orders')
    .select('pix_amount, fulfillment_amount')
    .not('ml_order_id', 'is', null)
    .in('payment_status', ['pending', 'failed'])
    .eq('status', 'pendente')
    .not('fulfillment_amount', 'is', null)
    .gte('created_at', since15)
    .limit(1000);
  const waitingList = waiting ?? [];
  const valor = waitingList.reduce((s: number, o: any) =>
    s + (Number(o.pix_amount) > 0 ? Number(o.pix_amount) : Number(o.fulfillment_amount ?? 0)), 0);

  const { date } = nowInSaoPaulo();
  const [y, m, d] = date.split('-');
  const summary = {
    vendas_ml_24h: vendas, pagos_24h: pagos, aguardando_pagamento: waitingList.length,
    valor_aguardando: valor, em_pendencia: pendencia, aguardando_etiqueta: etiqueta, aguardando_recebimento: recebimento,
  };
  return [{
    recipient: await adminRecipient(supabase),
    data: { date, summary },
    vars: {
      data: `${d}/${m}/${y}`,
      ...summary,
      valor_aguardando: money(valor),
      link_admin: `${siteUrl()}/super-admin/pedidos`,
    },
  }];
}

export async function collectScheduledItems(supabase: any, sourceKey: string): Promise<ScheduledItem[]> {
  switch (sourceKey) {
    case 'reseller.pending_ml_orders': return sourcePendingMlOrders(supabase);
    case 'supplier.orders_to_receive': return sourceSupplierOrdersToReceive(supabase);
    case 'admin.daily_summary': return sourceAdminDailySummary(supabase);
    default: throw new Error(`Origem agendada desconhecida: ${sourceKey}`);
  }
}

/** Roda uma comunicação agendada agora: um envio por destinatário. */
export async function runScheduledCommunication(supabase: any, comm: CommunicationRow, opts: { origin: 'schedule' | 'manual'; runKey: string }) {
  const items = await collectScheduledItems(supabase, comm.origin_key);
  let dispatched = 0;
  let anyWebhook = false;
  for (const item of items) {
    try {
      const r = await dispatchCommunication(supabase, comm, {
        origin: opts.origin,
        dedupeKey: `${opts.runKey}:${item.recipient.id ?? 'equipe'}`,
        recipient: item.recipient,
        data: item.data,
        vars: item.vars,
      });
      if (!r.duplicate) dispatched++;
      if (r.webhook) anyWebhook = true;
    } catch (err) {
      console.error(`[communications] Falha no agendamento ${comm.slug}:`, err);
    }
  }
  if (dispatched > 0) flushCommunicationQueues({ email: true, webhook: anyWebhook });
  return { recipients: items.length, dispatched };
}

// -----------------------------------------------------------------------------
// Transmissão por webhook
// -----------------------------------------------------------------------------
async function hmacHex(secret: string, body: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function postWebhook(url: string, secret: string | undefined, payload: unknown) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Lojafy-Event': String((payload as any)?.event ?? ''),
    'X-Lojafy-Communication': String((payload as any)?.communication?.slug ?? ''),
  };
  if (secret) headers['X-Lojafy-Signature'] = `sha256=${await hmacHex(secret, body)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
    const text = (await res.text().catch(() => '')).slice(0, 1000);
    return { ok: res.ok, status: res.status, body: text, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err: any) {
    return { ok: false, status: 0, body: '', error: err?.name === 'AbortError' ? 'Timeout (15s)' : String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}
