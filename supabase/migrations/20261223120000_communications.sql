-- =============================================================================
-- Comunicação: origem (evento ou agendamento) → payload JSON → transmissão
-- (e-mail pela fila email_outbox e/ou webhook para n8n / WhatsApp / CRM).
-- Idempotente: reaplicada a cada deploy.
-- =============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS public.communications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  audience TEXT NOT NULL CHECK (audience IN ('reseller', 'supplier', 'customer', 'admin')),
  origin_type TEXT NOT NULL CHECK (origin_type IN ('event', 'schedule')),
  origin_key TEXT NOT NULL,
  -- Agendamento (origin_type = 'schedule'): horário de Brasília e dias da semana (0 = domingo)
  schedule_time TEXT NOT NULL DEFAULT '09:00' CHECK (schedule_time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  schedule_days INTEGER[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6],
  last_run_on DATE,
  -- { "email": { "enabled", "template_slug", "recipients": "audience|fixed|both", "fixed": [] },
  --   "webhook": { "enabled", "url", "secret" } }
  channels JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT false,
  is_system BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);
CREATE INDEX IF NOT EXISTS idx_communications_origin ON public.communications (origin_type, origin_key);

CREATE TABLE IF NOT EXISTS public.communication_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  communication_id UUID NOT NULL REFERENCES public.communications(id) ON DELETE CASCADE,
  communication_slug TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('event', 'schedule', 'test', 'manual')),
  origin_key TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  recipient JSONB,
  payload JSONB NOT NULL,
  email_status TEXT NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'queued', 'sent', 'skipped', 'failed')),
  email_detail TEXT,
  webhook_status TEXT NOT NULL DEFAULT 'none' CHECK (webhook_status IN ('none', 'pending', 'sending', 'sent', 'failed')),
  webhook_attempts INTEGER NOT NULL DEFAULT 0,
  webhook_next_attempt_at TIMESTAMPTZ,
  webhook_response_code INTEGER,
  webhook_response TEXT,
  webhook_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (communication_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_comm_dispatches_created ON public.communication_dispatches (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comm_dispatches_webhook_pending
  ON public.communication_dispatches (webhook_next_attempt_at) WHERE webhook_status IN ('pending', 'sending');

ALTER TABLE public.communications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.communication_dispatches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Super admin manages communications" ON public.communications;
CREATE POLICY "Super admin manages communications" ON public.communications
  FOR ALL TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

DROP POLICY IF EXISTS "Super admin views communication dispatches" ON public.communication_dispatches;
CREATE POLICY "Super admin views communication dispatches" ON public.communication_dispatches
  FOR SELECT TO authenticated USING (public.is_super_admin());

-- Reserva atômica de webhooks a transmitir (FOR UPDATE SKIP LOCKED)
CREATE OR REPLACE FUNCTION public.claim_communication_webhooks(p_limit INTEGER DEFAULT 20)
RETURNS SETOF public.communication_dispatches
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.communication_dispatches
  SET webhook_status = 'pending', updated_at = now()
  WHERE webhook_status = 'sending' AND updated_at < now() - interval '10 minutes';

  RETURN QUERY
  UPDATE public.communication_dispatches d
  SET webhook_status = 'sending', webhook_attempts = d.webhook_attempts + 1, updated_at = now()
  WHERE d.id IN (
    SELECT id FROM public.communication_dispatches
    WHERE webhook_status = 'pending' AND COALESCE(webhook_next_attempt_at, now()) <= now()
    ORDER BY webhook_next_attempt_at NULLS FIRST
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  RETURNING d.*;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_communication_webhooks(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_communication_webhooks(INTEGER) TO service_role;

-- -----------------------------------------------------------------------------
-- Templates de e-mail das comunicações novas (não sobrescreve edições)
-- -----------------------------------------------------------------------------
INSERT INTO public.email_templates (slug, name, description, audience, subject, variables, html, enabled) VALUES
(
  'supplier_order_paid',
  'Fornecedor — pedido pago para separar',
  'Enviado ao fornecedor quando um pedido com produtos dele é pago.',
  'supplier',
  '📦 Pedido #{{numero_pedido}} pago — separe os produtos',
  ARRAY['nome_fornecedor','numero_pedido','numero_pedido_ml','produtos','quantidade_itens','nome_parceiro','etapa','link_painel'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#111827;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Novo pedido pago para separar 📦</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, {{nome_fornecedor}}!</p>
    <p>O pedido <strong>#{{numero_pedido}}</strong> foi pago e tem produtos seus:</p>
    <p style="background:#f3f4f6;padding:12px 16px;border-radius:8px">{{produtos}}</p>
    <p>Etapa atual: <strong>{{etapa}}</strong></p>
    <p style="margin:24px 0"><a href="{{link_painel}}" style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Abrir meus pedidos</a></p>
  </div>
</div>$html$,
  true
),
(
  'reseller_pending_orders_digest',
  'Revendedor — resumo de vendas ML aguardando pagamento',
  'Resumo agendado com as vendas do Mercado Livre que o revendedor ainda não pagou.',
  'reseller',
  '⏰ Você tem {{quantidade_pedidos}} venda(s) do Mercado Livre aguardando pagamento',
  ARRAY['nome_parceiro','quantidade_pedidos','valor_total','lista_pedidos','lista_pedidos_html','link_pedido'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#111827;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Vendas aguardando pagamento</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, {{nome_parceiro}}!</p>
    <p>Você tem <strong>{{quantidade_pedidos}}</strong> venda(s) do Mercado Livre esperando pagamento (total R$ {{valor_total}}). Elas só são enviadas depois de pagas:</p>
    {{{lista_pedidos_html}}}
    <p style="margin:24px 0"><a href="{{link_pedido}}" style="background:#16a34a;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Ver meus pedidos</a></p>
  </div>
</div>$html$,
  true
),
(
  'supplier_orders_to_receive',
  'Fornecedor — resumo de pedidos pagos a receber',
  'Resumo agendado com os pedidos pagos que o fornecedor ainda não confirmou o recebimento.',
  'supplier',
  '📦 {{quantidade_pedidos}} pedido(s) pago(s) aguardando sua confirmação',
  ARRAY['nome_fornecedor','quantidade_pedidos','lista_pedidos','lista_pedidos_html','link_painel'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#111827;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Pedidos aguardando confirmação</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, {{nome_fornecedor}}!</p>
    <p>Estes <strong>{{quantidade_pedidos}}</strong> pedido(s) já foram pagos e aguardam o "Recebi o pedido":</p>
    {{{lista_pedidos_html}}}
    <p style="margin:24px 0"><a href="{{link_painel}}" style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Abrir meus pedidos</a></p>
  </div>
</div>$html$,
  true
),
(
  'admin_daily_summary',
  'Administração — resumo diário da operação',
  'Resumo agendado com os números da esteira de pedidos.',
  'admin',
  '📊 Resumo da operação Lojafy — {{data}}',
  ARRAY['data','vendas_ml_24h','pagos_24h','aguardando_pagamento','valor_aguardando','em_pendencia','aguardando_etiqueta','aguardando_recebimento','link_admin'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#111827;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Resumo da operação — {{data}}</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <tr><td style="padding:6px 0">Vendas ML nas últimas 24h</td><td style="text-align:right"><strong>{{vendas_ml_24h}}</strong></td></tr>
      <tr><td style="padding:6px 0">Pedidos pagos nas últimas 24h</td><td style="text-align:right"><strong>{{pagos_24h}}</strong></td></tr>
      <tr><td style="padding:6px 0">Aguardando pagamento</td><td style="text-align:right"><strong>{{aguardando_pagamento}}</strong> (R$ {{valor_aguardando}})</td></tr>
      <tr><td style="padding:6px 0">Em pendência</td><td style="text-align:right"><strong>{{em_pendencia}}</strong></td></tr>
      <tr><td style="padding:6px 0">Aguardando emissão da etiqueta</td><td style="text-align:right"><strong>{{aguardando_etiqueta}}</strong></td></tr>
      <tr><td style="padding:6px 0">Aguardando recebimento da expedição</td><td style="text-align:right"><strong>{{aguardando_recebimento}}</strong></td></tr>
    </table>
    <p style="margin:24px 0"><a href="{{link_admin}}" style="background:#111827;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Abrir pedidos</a></p>
  </div>
</div>$html$,
  true
)
ON CONFLICT (slug) DO NOTHING;

-- -----------------------------------------------------------------------------
-- Comunicações iniciais. As de sistema reproduzem os envios que já existiam
-- (ativas); as novas entram desligadas até serem revisadas no Super Admin.
-- -----------------------------------------------------------------------------
INSERT INTO public.communications (slug, name, description, audience, origin_type, origin_key, schedule_time, channels, enabled, is_system) VALUES
('ml_order_payment_required', 'Venda ML chegou — pagar pedido', 'Venda do Mercado Livre importada; o saldo da carteira não cobriu o custo e foi gerado PIX.', 'reseller', 'event', 'ml_order.payment_required', '09:00',
  '{"email":{"enabled":true,"template_slug":"ml_order_payment_required","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('ml_order_payment_reminder', 'Lembrete de pagamento', 'Venda ML ainda não paga (2h, 12h e 20h após a chegada).', 'reseller', 'event', 'ml_order.payment_reminder', '09:00',
  '{"email":{"enabled":true,"template_slug":"ml_order_payment_reminder","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('ml_order_pix_regenerated', 'Novo PIX gerado', 'O PIX da venda ML venceu e um novo foi gerado.', 'reseller', 'event', 'ml_order.pix_regenerated', '09:00',
  '{"email":{"enabled":true,"template_slug":"ml_order_pix_regenerated","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('ml_order_paid', 'Pedido pago', 'Venda ML paga (PIX ou carteira).', 'reseller', 'event', 'ml_order.paid', '09:00',
  '{"email":{"enabled":true,"template_slug":"ml_order_paid","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('ml_order_canceled', 'Pedido cancelado', 'Venda cancelada no Mercado Livre.', 'reseller', 'event', 'ml_order.canceled', '09:00',
  '{"email":{"enabled":true,"template_slug":"ml_order_canceled","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('ml_payment_credit', 'Pagamento virou crédito', 'Pagamento recebido de pedido já cancelado/pago foi convertido em crédito na carteira.', 'reseller', 'event', 'ml_order.credit', '09:00',
  '{"email":{"enabled":true,"template_slug":"ml_payment_credit","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('admin_order_alert', 'Alerta interno — pedido exige ação', 'Pendências, falhas de PIX, pagamentos sem verificação e demais exceções da esteira.', 'admin', 'event', 'admin.alert', '09:00',
  '{"email":{"enabled":true,"template_slug":"admin_order_alert","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', true, true),
('supplier_order_paid', 'Pedido pago para separar', 'Pedido com produtos do fornecedor foi pago.', 'supplier', 'event', 'supplier.order_paid', '09:00',
  '{"email":{"enabled":true,"template_slug":"supplier_order_paid","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', false, false),
('reseller_pending_orders_digest', 'Resumo diário — vendas aguardando pagamento', 'Todo dia, lista as vendas ML que o revendedor ainda não pagou.', 'reseller', 'schedule', 'reseller.pending_ml_orders', '09:00',
  '{"email":{"enabled":true,"template_slug":"reseller_pending_orders_digest","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', false, false),
('supplier_orders_to_receive', 'Resumo diário — pedidos pagos a receber', 'Todo dia, lista os pedidos pagos que o fornecedor ainda não confirmou.', 'supplier', 'schedule', 'supplier.orders_to_receive', '09:00',
  '{"email":{"enabled":true,"template_slug":"supplier_orders_to_receive","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', false, false),
('admin_daily_summary', 'Resumo diário da operação', 'Todo dia, os números da esteira de pedidos.', 'admin', 'schedule', 'admin.daily_summary', '08:00',
  '{"email":{"enabled":true,"template_slug":"admin_daily_summary","recipients":"audience","fixed":[]},"webhook":{"enabled":false,"url":"","secret":""}}', false, false)
ON CONFLICT (slug) DO NOTHING;

-- -----------------------------------------------------------------------------
-- Cron: agendamentos + transmissão de webhooks (a cada 2 min)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'communication-processor-2min';
    PERFORM cron.schedule(
      'communication-processor-2min',
      '*/2 * * * *',
      $cron$ SELECT public.trigger_internal_function('communication-processor', '{}'::jsonb); $cron$
    );
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_cron not available or schedule failed: %', SQLERRM;
END;
$$;

COMMIT;
