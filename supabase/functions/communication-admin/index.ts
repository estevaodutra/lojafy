// communication-admin — ações do Super Admin no módulo Comunicação.
//   { action: 'catalog' }                                   -> origens disponíveis (eventos e agendamentos)
//   { action: 'preview', communication_id }                 -> payload JSON montado com dados reais recentes
//   { action: 'test', communication_id, channel, to? }      -> envia o payload de exemplo pelo canal (email|webhook)
//   { action: 'run_now', communication_id }                 -> executa uma comunicação agendada agora
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { isGmailConfigured, sendGmail } from '../_shared/gmail.ts';
import { renderTemplate, getEmailSettings } from '../_shared/email.ts';
import {
  COMM_EVENTS, COMM_SCHEDULES, buildOrderData, buildPayload, collectScheduledItems, postWebhook,
  runScheduledCommunication, siteUrl, type CommRecipient, type CommunicationRow,
} from '../_shared/communications.ts';
import { loadContext, buildOrderVars } from '../_shared/mlOrderNotify.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');

/** Monta o payload de exemplo de uma comunicação com o dado real mais recente. */
async function samplePayload(comm: CommunicationRow) {
  if (comm.origin_type === 'schedule') {
    const items = await collectScheduledItems(supabase, comm.origin_key);
    const first = items[0];
    if (!first) {
      return {
        payload: buildPayload(comm, {
          origin: 'test',
          recipient: { type: comm.audience, id: null, name: 'Sem destinatário no momento', emails: [], phone: null },
          data: { orders: [] },
          vars: {},
        }),
        note: 'Hoje nenhum destinatário se encaixa nesta origem — o envio agendado não mandaria nada.',
        recipients: 0,
      };
    }
    return { payload: buildPayload(comm, { origin: 'test', ...first }), recipients: items.length };
  }

  // Eventos de pedido: usa a venda ML mais recente (com fornecedor, quando o público é fornecedor)
  let q = supabase.from('orders').select('id').not('ml_order_id', 'is', null).order('created_at', { ascending: false }).limit(1);
  if (comm.audience === 'supplier') {
    const { data: withSupplier } = await supabase
      .from('order_items').select('order_id, orders!inner(ml_order_id, created_at)')
      .not('supplier_organization_id', 'is', null).not('orders.ml_order_id', 'is', null)
      .order('created_at', { ascending: false }).limit(1);
    if (withSupplier?.[0]?.order_id) q = supabase.from('orders').select('id').eq('id', withSupplier[0].order_id).limit(1);
  }
  const { data: rows } = await q;
  const orderId = rows?.[0]?.id;
  const ctx = orderId ? await loadContext(supabase, orderId) : null;
  if (!ctx) {
    return {
      payload: buildPayload(comm, {
        origin: 'test',
        recipient: { type: comm.audience, id: null, name: 'Exemplo', emails: [], phone: null },
        data: {}, vars: {},
      }),
      note: 'Nenhuma venda do Mercado Livre encontrada para montar o exemplo.',
    };
  }

  const built = await buildOrderData(supabase, ctx.order);
  const vars = buildOrderVars(ctx);

  if (comm.origin_key === 'admin.alert') {
    const settings = await getEmailSettings(supabase);
    const recipient: CommRecipient = {
      type: 'admin', id: null, name: 'Equipe Lojafy',
      emails: settings.admin_alert_emails ?? [], phone: null,
    };
    return {
      payload: buildPayload(comm, {
        origin: 'test',
        recipient,
        data: { ...built.data, alert: { titulo: 'Exemplo de alerta', detalhes: 'Detalhes do alerta aparecem aqui.' } },
        vars: {
          titulo: 'Exemplo de alerta', detalhes: 'Detalhes do alerta aparecem aqui.',
          numero_pedido: ctx.order.order_number, numero_pedido_ml: ctx.order.ml_order_id ?? '-',
          nome_parceiro: ctx.nome, link_admin: `${siteUrl()}/super-admin/pedidos`, link_pagamento: vars.link_pagamento,
        },
      }),
    };
  }

  if (comm.audience === 'supplier') {
    const org = built.supplierOrgs[0];
    const items = (built.data.items as any[]).filter((i) => !org || i.supplier_organization_id === org.id);
    const recipient: CommRecipient = {
      type: 'supplier', id: org?.id ?? null, name: org?.trade_name || org?.legal_name || 'Fornecedor',
      emails: org?.email ? [org.email] : [], phone: org?.phone ?? null,
    };
    return {
      payload: buildPayload(comm, {
        origin: 'test',
        recipient,
        data: { ...built.data, supplier: recipient, items },
        vars: {
          nome_fornecedor: recipient.name, nome_parceiro: built.reseller.name,
          numero_pedido: ctx.order.order_number, numero_pedido_ml: ctx.order.ml_order_id ?? '-',
          produtos: items.map((i) => `${i.quantity}x ${i.name}`).join(', ') || '-',
          quantidade_itens: items.reduce((s, i) => s + Number(i.quantity ?? 0), 0),
          etapa: (built.data.order as any).status_label, link_painel: `${siteUrl()}/supplier/pedidos`,
        },
      }),
    };
  }

  return {
    payload: buildPayload(comm, {
      origin: 'test',
      recipient: built.reseller,
      data: { ...built.data, event: { event_reason: comm.origin_key.split('.').pop() } },
      vars,
    }),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  const auth = req.headers.get('authorization') ?? '';
  const { data: userData } = auth.startsWith('Bearer ')
    ? await supabase.auth.getUser(auth.slice(7))
    : { data: null as any };
  const userId = userData?.user?.id;
  if (!userId) return json({ success: false, error: 'Não autenticado' }, 401);
  const { data: prof } = await supabase.from('profiles').select('role').eq('user_id', userId).maybeSingle();
  if (prof?.role !== 'super_admin') return json({ success: false, error: 'Acesso restrito ao Super Admin' }, 403);

  const body = await req.json().catch(() => ({}));

  if (body.action === 'catalog') {
    return json({ success: true, events: COMM_EVENTS, schedules: COMM_SCHEDULES, gmail_configured: isGmailConfigured() });
  }

  const { data: comm } = body.communication_id
    ? await supabase.from('communications').select('*').eq('id', body.communication_id).maybeSingle()
    : { data: null };
  if (!comm) return json({ success: false, error: 'Comunicação não encontrada' }, 404);

  try {
    if (body.action === 'preview') {
      const sample = await samplePayload(comm);
      return json({ success: true, ...sample });
    }

    if (body.action === 'test') {
      const { payload } = await samplePayload(comm);
      (payload as any)._test = true;

      if (body.channel === 'webhook') {
        const hook = comm.channels?.webhook ?? {};
        const url = String(body.url ?? hook.url ?? '').trim();
        if (!/^https?:\/\//.test(url)) return json({ success: false, error: 'Informe a URL do webhook' }, 400);
        const r = await postWebhook(url, body.secret ?? hook.secret, payload);
        await supabase.from('communication_dispatches').insert({
          communication_id: comm.id, communication_slug: comm.slug, origin: 'test', origin_key: comm.origin_key,
          dedupe_key: `test:${crypto.randomUUID()}`, recipient: (payload as any).recipient, payload,
          webhook_status: r.ok ? 'sent' : 'failed', webhook_attempts: 1,
          webhook_response_code: r.status, webhook_response: r.body, webhook_error: r.error,
        });
        return json({ success: r.ok, status: r.status, response: r.body, error: r.error });
      }

      // E-mail
      const to = String(body.to ?? '').trim();
      if (!to.includes('@')) return json({ success: false, error: 'Informe um e-mail válido' }, 400);
      if (!isGmailConfigured()) return json({ success: false, error: 'Gmail não configurado nas Edge Functions' }, 400);
      const slug = body.template_slug ?? comm.channels?.email?.template_slug;
      const { data: tpl } = await supabase.from('email_templates').select('subject, html').eq('slug', slug).maybeSingle();
      const subject = body.subject ?? tpl?.subject;
      const html = body.html ?? tpl?.html;
      if (!subject || !html) return json({ success: false, error: 'Template de e-mail não encontrado' }, 400);
      const settings = await getEmailSettings(supabase);
      const vars = (payload as any).vars ?? {};
      const sent = await sendGmail({
        to,
        subject: `[TESTE] ${renderTemplate(subject, vars, { html: false })}`,
        html: renderTemplate(html, vars, { html: true }),
        fromName: settings.sender_name,
        replyTo: settings.reply_to,
      });
      return json({ success: true, message_id: sent.id });
    }

    if (body.action === 'run_now') {
      if (comm.origin_type !== 'schedule') return json({ success: false, error: 'Só comunicações agendadas podem ser executadas manualmente' }, 400);
      const r = await runScheduledCommunication(supabase, comm, { origin: 'manual', runKey: `manual:${Date.now()}` });
      return json({ success: true, ...r });
    }
  } catch (err) {
    console.error('[communication-admin] Erro:', err);
    return json({ success: false, error: String((err as Error)?.message ?? err) }, 500);
  }

  return json({ success: false, error: 'Ação desconhecida' }, 400);
});
