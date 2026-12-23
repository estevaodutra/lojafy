-- =============================================================================
-- Esteira fechada de pedidos Mercado Livre + E-mail transacional interno
-- Date: 2026-12-22
--
-- 1. Segredo interno para crons (sem anon key)
-- 2. Log de eventos do Mercado Livre (reprocessamento / dead-letter)
-- 3. Colunas de controle financeiro e de cobrança em orders
-- 4. Status "aguardando etiqueta" x "aguardando recebimento da expedição"
-- 5. Débito/crédito atômico e idempotente na carteira por pedido
-- 6. Rede de segurança: pedido pago sem fulfillment
-- 7. Templates, configurações e fila de e-mail
-- 8. Etapa "Pendência" na pipeline
-- 9. Crons (manutenção de pedidos ML + fila de e-mail)
-- =============================================================================

-- Tudo ou nada: se qualquer comando falhar, nada é aplicado (deploy reaplica com segurança).
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- -----------------------------------------------------------------------------
-- 1. Segredos internos (somente postgres/service_role — RLS sem policies)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.internal_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.internal_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.internal_secrets FROM anon, authenticated;

INSERT INTO public.internal_secrets (name, value)
VALUES ('cron_secret', encode(extensions.gen_random_bytes(32), 'hex'))
ON CONFLICT (name) DO NOTHING;

-- Marco de início da esteira: a rede de segurança só atua em pedidos posteriores
INSERT INTO public.internal_secrets (name, value)
VALUES ('ml_pipeline_started_at', now()::text)
ON CONFLICT (name) DO NOTHING;

-- JWT público (anon) exigido pelo gateway das Edge Functions self-hosted.
-- A autorização real é feita pelo header x-cron-secret.
INSERT INTO public.internal_secrets (name, value)
VALUES ('gateway_jwt', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzg1NDU5NzI2LCJleHAiOjE5NDMxMzk3MjZ9.pcQQhBGEAgKG8sUtKiz00OBp09yA7NW0yPCqjiq-_sE')
ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value;

-- -----------------------------------------------------------------------------
-- 2. Log de eventos recebidos do Mercado Livre
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ml_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic TEXT,
  resource TEXT,
  ml_user_id TEXT,
  payload JSONB,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processing', 'processed', 'ignored', 'retry', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  result JSONB,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  next_retry_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ml_webhook_events_retry
  ON public.ml_webhook_events (status, next_retry_at)
  WHERE status IN ('retry', 'received', 'processing');
CREATE INDEX IF NOT EXISTS idx_ml_webhook_events_created ON public.ml_webhook_events (created_at DESC);

ALTER TABLE public.ml_webhook_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins can view ml webhook events" ON public.ml_webhook_events;
CREATE POLICY "Admins can view ml webhook events" ON public.ml_webhook_events
  FOR SELECT TO authenticated USING (public.is_super_admin());

-- -----------------------------------------------------------------------------
-- 3. Colunas de controle em orders
-- -----------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS fulfillment_amount NUMERIC(10,2),      -- custo Lojafy cobrado do parceiro
  ADD COLUMN IF NOT EXISTS wallet_deducted NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pix_amount NUMERIC(10,2),              -- valor do PIX vigente
  ADD COLUMN IF NOT EXISTS payment_reminder_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_payment_reminder_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pix_regenerated_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pendencia_motivo TEXT,
  ADD COLUMN IF NOT EXISTS pendencia_detalhes JSONB,
  ADD COLUMN IF NOT EXISTS pendencia_em TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_ml_unpaid
  ON public.orders (payment_status, created_at)
  WHERE ml_order_id IS NOT NULL AND payment_status <> 'paid';

-- -----------------------------------------------------------------------------
-- 4. Status pós-pagamento de pedidos ML guiado pela etiqueta
--    pago sem etiqueta  -> ag_liberacao_etiqueta  ("Aguardando emissão da etiqueta")
--    pago com etiqueta  -> pago                   ("Aguardando recebimento da expedição")
--    fornecedor confirma -> recebido
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ml_order_has_label(p_order public.orders)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(p_order.has_shipping_file, false) OR p_order.ml_label_url IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.handle_ml_order_paid_status()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.ml_order_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Transição para pago: define a etapa pela disponibilidade da etiqueta
  IF NEW.payment_status = 'paid'
     AND (TG_OP = 'INSERT' OR OLD.payment_status IS DISTINCT FROM 'paid')
     AND COALESCE(NEW.status, '') IN ('', 'pendente', 'pending', 'pago', 'recebido', 'Pedido Pago',
                                      'Pedido Recebido', 'ag_liberacao_etiqueta', 'Ag Liberação de Etiqueta') THEN
    NEW.status := CASE WHEN public.ml_order_has_label(NEW) THEN 'pago' ELSE 'ag_liberacao_etiqueta' END;
    NEW.pago_em := COALESCE(NEW.pago_em, now());
  END IF;

  -- Etiqueta chegou depois do pagamento: libera para a expedição
  IF TG_OP = 'UPDATE'
     AND NEW.payment_status = 'paid'
     AND NEW.status IN ('ag_liberacao_etiqueta', 'Ag Liberação de Etiqueta')
     AND public.ml_order_has_label(NEW) THEN
    NEW.status := 'pago';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ml_order_paid_status_trigger ON public.orders;
CREATE TRIGGER ml_order_paid_status_trigger
  BEFORE INSERT OR UPDATE OF payment_status, status, has_shipping_file, ml_label_url ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_ml_order_paid_status();

-- Histórico automático das transições de status feitas pelo trigger acima
CREATE OR REPLACE FUNCTION public.log_ml_order_status_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Liberação da etiqueta após o pagamento (as demais transições já são registradas pelo código)
  IF NEW.ml_order_id IS NOT NULL
     AND NEW.status = 'pago'
     AND OLD.status IN ('ag_liberacao_etiqueta', 'Ag Liberação de Etiqueta') THEN
    INSERT INTO public.order_status_history (order_id, status, notes)
    VALUES (NEW.id, 'pago', 'Etiqueta liberada pelo Mercado Livre — aguardando recebimento da expedição');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ml_order_status_history_trigger ON public.orders;
CREATE TRIGGER ml_order_status_history_trigger
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.log_ml_order_status_change();

-- Rollup a partir dos fulfillments ciente da etiqueta e sem regredir "recebido"
CREATE OR REPLACE FUNCTION public.recompute_order_status(p_order_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_current TEXT;
  v_new TEXT;
  v_total INTEGER;
  v_cancelled INTEGER;
  v_delivered INTEGER;
  v_min_rank INTEGER;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  v_current := v_order.status;

  IF v_current IS NULL
     OR v_current NOT IN ('pago', 'ag_liberacao_etiqueta', 'recebido', 'embalado', 'enviado', 'finalizado', 'cancelado') THEN
    RETURN;
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE status = 'cancelled'),
    count(*) FILTER (WHERE status IN ('delivered', 'returned'))
  INTO v_total, v_cancelled, v_delivered
  FROM public.supplier_fulfillments
  WHERE order_id = p_order_id;

  IF v_total = 0 THEN
    RETURN;
  END IF;

  IF v_cancelled = v_total THEN
    v_new := 'cancelado';
  ELSIF v_delivered + v_cancelled = v_total THEN
    v_new := 'finalizado';
  ELSE
    SELECT min(CASE status
      WHEN 'awaiting_picking' THEN 1
      WHEN 'picking' THEN 2
      WHEN 'picked' THEN 3
      WHEN 'packing' THEN 4
      WHEN 'packed' THEN 5
      WHEN 'label_ready' THEN 6
      WHEN 'shipped' THEN 7
      WHEN 'in_transit' THEN 8
      WHEN 'delivered' THEN 9
    END)
    INTO v_min_rank
    FROM public.supplier_fulfillments
    WHERE order_id = p_order_id
      AND status NOT IN ('cancelled', 'occurrence', 'returned');

    IF v_min_rank IS NULL THEN
      RETURN;
    END IF;

    v_new := CASE
      WHEN v_min_rank <= 1 THEN
        CASE WHEN v_order.ml_order_id IS NOT NULL AND NOT public.ml_order_has_label(v_order)
             THEN 'ag_liberacao_etiqueta' ELSE 'pago' END
      WHEN v_min_rank <= 3 THEN 'recebido'
      WHEN v_min_rank <= 6 THEN 'embalado'
      ELSE 'enviado'
    END;

    -- Confirmação manual do fornecedor ("Recebi o pedido") não regride
    IF v_current = 'recebido' AND v_new IN ('pago', 'ag_liberacao_etiqueta') THEN
      v_new := v_current;
    END IF;
  END IF;

  IF v_new IS DISTINCT FROM v_current AND pg_trigger_depth() < 4 THEN
    UPDATE public.orders SET status = v_new, updated_at = now() WHERE id = p_order_id;
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Carteira: débito/crédito atômico e idempotente por pedido (uso interno)
-- -----------------------------------------------------------------------------

-- Debita até p_max_amount do saldo positivo. Idempotente por pedido.
CREATE OR REPLACE FUNCTION public.ml_wallet_debit_for_order(
  p_user_id UUID,
  p_order_id UUID,
  p_max_amount NUMERIC,
  p_descricao TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet public.wallets%ROWTYPE;
  v_existing NUMERIC;
  v_debit NUMERIC;
  v_novo NUMERIC;
BEGIN
  -- Serializa operações de carteira do mesmo pedido (evita débito duplicado em corrida)
  PERFORM pg_advisory_xact_lock(hashtext('ml_wallet_order:' || p_order_id::text));

  SELECT valor INTO v_existing
  FROM public.wallet_transactions
  WHERE referencia_tipo = 'order' AND referencia_id = p_order_id
    AND tipo = 'pagamento_pedido' AND status = 'completed'
  LIMIT 1;

  IF v_existing IS NOT NULL THEN
    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id;
    RETURN jsonb_build_object('deducted', v_existing, 'balance', COALESCE(v_wallet.saldo, 0), 'already', true);
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.wallets (user_id, saldo) VALUES (p_user_id, 0) RETURNING * INTO v_wallet;
  END IF;

  v_debit := LEAST(GREATEST(v_wallet.saldo, 0), GREATEST(p_max_amount, 0));
  v_debit := round(v_debit, 2);

  IF v_debit <= 0 THEN
    RETURN jsonb_build_object('deducted', 0, 'balance', v_wallet.saldo, 'already', false);
  END IF;

  v_novo := v_wallet.saldo - v_debit;
  UPDATE public.wallets SET saldo = v_novo, updated_at = now() WHERE id = v_wallet.id;

  INSERT INTO public.wallet_transactions (
    wallet_id, tipo, valor, taxa, valor_pago, saldo_anterior, saldo_posterior,
    descricao, referencia_tipo, referencia_id, status
  ) VALUES (
    v_wallet.id, 'pagamento_pedido', v_debit, 0, v_debit, v_wallet.saldo, v_novo,
    p_descricao, 'order', p_order_id, 'completed'
  );

  RETURN jsonb_build_object('deducted', v_debit, 'balance', v_novo, 'already', false);
END;
$$;

-- Crédito idempotente por (referencia_tipo, referencia_id, chave)
CREATE OR REPLACE FUNCTION public.ml_wallet_credit_for_order(
  p_user_id UUID,
  p_order_id UUID,
  p_amount NUMERIC,
  p_referencia_tipo TEXT,
  p_descricao TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_res JSON;
BEGIN
  IF COALESCE(p_amount, 0) <= 0 THEN
    RETURN jsonb_build_object('credited', 0, 'already', false);
  END IF;

  -- Serializa créditos do mesmo pedido (evita estorno/crédito duplicado em corrida)
  PERFORM pg_advisory_xact_lock(hashtext('ml_wallet_order:' || p_order_id::text));

  IF EXISTS (
    SELECT 1 FROM public.wallet_transactions
    WHERE referencia_tipo = p_referencia_tipo AND referencia_id = p_order_id
      AND descricao = p_descricao AND status = 'completed'
  ) THEN
    RETURN jsonb_build_object('credited', 0, 'already', true);
  END IF;

  v_res := public.creditar_carteira(
    p_user_id, round(p_amount, 2), 0, p_descricao, p_referencia_tipo, p_order_id, 'estorno'
  );
  RETURN jsonb_build_object('credited', round(p_amount, 2), 'already', false, 'result', v_res);
END;
$$;

REVOKE ALL ON FUNCTION public.ml_wallet_debit_for_order(UUID, UUID, NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ml_wallet_credit_for_order(UUID, UUID, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ml_wallet_debit_for_order(UUID, UUID, NUMERIC, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.ml_wallet_credit_for_order(UUID, UUID, NUMERIC, TEXT, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- 6. Rede de segurança: pedidos pagos recentes sem fulfillment
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_paid_orders_have_fulfillments(p_days INTEGER DEFAULT 7)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_total INTEGER := 0;
  v_started TIMESTAMPTZ;
BEGIN
  SELECT value::timestamptz INTO v_started FROM public.internal_secrets WHERE name = 'ml_pipeline_started_at';

  FOR v_order IN
    SELECT o.id
    FROM public.orders o
    WHERE o.payment_status = 'paid'
      AND o.created_at > now() - make_interval(days => p_days)
      AND o.created_at >= COALESCE(v_started, now())
      AND o.status IN ('pago', 'ag_liberacao_etiqueta', 'recebido')
      AND COALESCE(o.is_archived, false) = false
      AND EXISTS (SELECT 1 FROM public.order_items oi WHERE oi.order_id = o.id)
      AND NOT EXISTS (SELECT 1 FROM public.supplier_fulfillments f WHERE f.order_id = o.id)
  LOOP
    v_total := v_total + public.create_fulfillments_for_order(v_order.id);
  END LOOP;
  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_paid_orders_have_fulfillments(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_paid_orders_have_fulfillments(INTEGER) TO service_role;

-- -----------------------------------------------------------------------------
-- 7. E-mail transacional
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.email_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled BOOLEAN NOT NULL DEFAULT true,
  sender_name TEXT NOT NULL DEFAULT 'Lojafy',
  reply_to TEXT,
  admin_alert_emails TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);
INSERT INTO public.email_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.email_templates (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  audience TEXT NOT NULL DEFAULT 'reseller' CHECK (audience IN ('reseller', 'supplier', 'customer', 'admin')),
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  variables TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);

CREATE TABLE IF NOT EXISTS public.email_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_slug TEXT,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  dedupe_key TEXT UNIQUE,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  provider_message_id TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_pending
  ON public.email_outbox (next_attempt_at) WHERE status IN ('pending', 'sending');
CREATE INDEX IF NOT EXISTS idx_email_outbox_created ON public.email_outbox (created_at DESC);

ALTER TABLE public.email_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_outbox ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Super admin manages email settings" ON public.email_settings;
CREATE POLICY "Super admin manages email settings" ON public.email_settings
  FOR ALL TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

DROP POLICY IF EXISTS "Super admin manages email templates" ON public.email_templates;
CREATE POLICY "Super admin manages email templates" ON public.email_templates
  FOR ALL TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

DROP POLICY IF EXISTS "Super admin views email outbox" ON public.email_outbox;
CREATE POLICY "Super admin views email outbox" ON public.email_outbox
  FOR SELECT TO authenticated USING (public.is_super_admin());

-- Reserva atômica de lote da fila (FOR UPDATE SKIP LOCKED)
CREATE OR REPLACE FUNCTION public.claim_email_outbox(p_limit INTEGER DEFAULT 20)
RETURNS SETOF public.email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Destrava envios presos (processo morreu no meio)
  UPDATE public.email_outbox
  SET status = 'pending', updated_at = now()
  WHERE status = 'sending' AND updated_at < now() - interval '10 minutes';

  RETURN QUERY
  UPDATE public.email_outbox e
  SET status = 'sending', attempts = e.attempts + 1, updated_at = now()
  WHERE e.id IN (
    SELECT id FROM public.email_outbox
    WHERE status = 'pending' AND next_attempt_at <= now()
    ORDER BY next_attempt_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  RETURNING e.*;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_email_outbox(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_email_outbox(INTEGER) TO service_role;

-- Templates iniciais (editáveis no Super Admin; não sobrescreve edições)
INSERT INTO public.email_templates (slug, name, description, audience, subject, variables, html) VALUES
(
  'ml_order_payment_required',
  'Venda ML — pagamento do pedido',
  'Enviado quando uma venda do Mercado Livre chega e o saldo da carteira não cobre o custo. Contém o PIX e o link de pagamento.',
  'reseller',
  '🛒 Nova venda no Mercado Livre! Pague o pedido #{{numero_pedido}} para liberar o envio',
  ARRAY['nome_parceiro','numero_pedido','numero_pedido_ml','produtos','valor_venda','valor_pagar','valor_abatido_carteira','link_pagamento','pix_copia_cola','qr_code_url','expira_em'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#111827;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Você vendeu no Mercado Livre! 🎉</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, <strong>{{nome_parceiro}}</strong>!</p>
    <p>A venda <strong>ML #{{numero_pedido_ml}}</strong> chegou e já virou o pedido <strong>#{{numero_pedido}}</strong> na Lojafy.</p>
    <p><strong>Produtos:</strong> {{produtos}}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:6px 0">Valor da venda no ML</td><td style="text-align:right">R$ {{valor_venda}}</td></tr>
      <tr><td style="padding:6px 0">Abatido da carteira</td><td style="text-align:right">R$ {{valor_abatido_carteira}}</td></tr>
      <tr><td style="padding:6px 0;font-weight:bold">Valor a pagar</td><td style="text-align:right;font-weight:bold;font-size:18px">R$ {{valor_pagar}}</td></tr>
    </table>
    <p style="text-align:center;margin:24px 0">
      <a href="{{link_pagamento}}" style="background:#16a34a;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:bold">Pagar pedido agora</a>
    </p>
    <p style="text-align:center"><img src="{{qr_code_url}}" alt="QR Code PIX" width="220" height="220"/></p>
    <p style="font-size:13px">PIX copia e cola:</p>
    <p style="font-size:12px;background:#f3f4f6;padding:12px;border-radius:8px;word-break:break-all">{{pix_copia_cola}}</p>
    <p style="font-size:13px;color:#6b7280">O PIX vence em {{expira_em}}. Se vencer, geramos um novo automaticamente e te avisamos. O envio ao comprador só é liberado após o pagamento.</p>
  </div>
</div>$html$
),
(
  'ml_order_payment_reminder',
  'Venda ML — lembrete de pagamento',
  'Lembrete enviado em 2h, 12h e 20h enquanto o pedido do Mercado Livre não é pago.',
  'reseller',
  '⏰ Lembrete: o pedido #{{numero_pedido}} ainda aguarda pagamento',
  ARRAY['nome_parceiro','numero_pedido','numero_pedido_ml','valor_pagar','link_pagamento','pix_copia_cola','qr_code_url','expira_em','horas_aguardando'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#b45309;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Seu comprador está esperando ⏰</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, <strong>{{nome_parceiro}}</strong>!</p>
    <p>O pedido <strong>#{{numero_pedido}}</strong> (ML #{{numero_pedido_ml}}) está aguardando pagamento há {{horas_aguardando}}h. Pague para não perder o prazo de despacho do Mercado Livre.</p>
    <p style="font-size:18px;text-align:center"><strong>R$ {{valor_pagar}}</strong></p>
    <p style="text-align:center;margin:24px 0">
      <a href="{{link_pagamento}}" style="background:#16a34a;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:bold">Pagar pedido agora</a>
    </p>
    <p style="font-size:12px;background:#f3f4f6;padding:12px;border-radius:8px;word-break:break-all">{{pix_copia_cola}}</p>
    <p style="font-size:13px;color:#6b7280">PIX válido até {{expira_em}}.</p>
  </div>
</div>$html$
),
(
  'ml_order_pix_regenerated',
  'Venda ML — novo PIX gerado',
  'Enviado quando o PIX venceu sem pagamento e o sistema gerou um novo automaticamente.',
  'reseller',
  '🔁 Geramos um novo PIX para o pedido #{{numero_pedido}}',
  ARRAY['nome_parceiro','numero_pedido','numero_pedido_ml','valor_pagar','link_pagamento','pix_copia_cola','qr_code_url','expira_em'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#b91c1c;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">O PIX anterior venceu — aqui está um novo</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, <strong>{{nome_parceiro}}</strong>!</p>
    <p>O pedido <strong>#{{numero_pedido}}</strong> (ML #{{numero_pedido_ml}}) ainda não foi pago e o PIX anterior venceu. Geramos um novo para você:</p>
    <p style="font-size:18px;text-align:center"><strong>R$ {{valor_pagar}}</strong></p>
    <p style="text-align:center;margin:24px 0">
      <a href="{{link_pagamento}}" style="background:#16a34a;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:bold">Pagar pedido agora</a>
    </p>
    <p style="text-align:center"><img src="{{qr_code_url}}" alt="QR Code PIX" width="220" height="220"/></p>
    <p style="font-size:12px;background:#f3f4f6;padding:12px;border-radius:8px;word-break:break-all">{{pix_copia_cola}}</p>
    <p style="font-size:13px;color:#6b7280">Válido até {{expira_em}}. Atenção ao prazo de despacho do Mercado Livre.</p>
  </div>
</div>$html$
),
(
  'ml_order_paid',
  'Venda ML — pagamento confirmado',
  'Enviado quando o pedido é pago (PIX ou carteira). Informa a etapa atual do pedido.',
  'reseller',
  '✅ Pedido #{{numero_pedido}} pago — {{etapa}}',
  ARRAY['nome_parceiro','numero_pedido','numero_pedido_ml','produtos','valor_pago','forma_pagamento','etapa','link_pedido'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#15803d;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Pagamento confirmado ✅</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, <strong>{{nome_parceiro}}</strong>!</p>
    <p>Recebemos o pagamento de <strong>R$ {{valor_pago}}</strong> ({{forma_pagamento}}) do pedido <strong>#{{numero_pedido}}</strong> (ML #{{numero_pedido_ml}}).</p>
    <p><strong>Produtos:</strong> {{produtos}}</p>
    <p>Status atual: <strong>{{etapa}}</strong>.</p>
    <p style="text-align:center;margin:24px 0">
      <a href="{{link_pedido}}" style="background:#111827;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">Acompanhar pedido</a>
    </p>
  </div>
</div>$html$
),
(
  'ml_order_canceled',
  'Venda ML — pedido cancelado',
  'Enviado quando a venda é cancelada no Mercado Livre. Informa se houve estorno para a carteira.',
  'reseller',
  '❌ Pedido #{{numero_pedido}} cancelado no Mercado Livre',
  ARRAY['nome_parceiro','numero_pedido','numero_pedido_ml','valor_estornado','motivo'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#374151;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Pedido cancelado</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p>Olá, <strong>{{nome_parceiro}}</strong>!</p>
    <p>A venda ML #{{numero_pedido_ml}} foi cancelada no Mercado Livre e o pedido <strong>#{{numero_pedido}}</strong> foi cancelado na Lojafy.</p>
    <p>Motivo: {{motivo}}</p>
    <p>Valor estornado para sua carteira: <strong>R$ {{valor_estornado}}</strong></p>
    <p style="font-size:13px;color:#6b7280">Se havia um PIX em aberto para este pedido, não pague.</p>
  </div>
</div>$html$
),
(
  'ml_payment_credit',
  'Pagamento convertido em crédito',
  'Enviado quando um pagamento chega para um pedido já pago ou cancelado e o valor vira crédito na carteira.',
  'reseller',
  '💰 R$ {{valor_creditado}} creditados na sua carteira',
  ARRAY['nome_parceiro','numero_pedido','valor_creditado','motivo'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="border:1px solid #e5e7eb;padding:24px;border-radius:12px">
    <p>Olá, <strong>{{nome_parceiro}}</strong>!</p>
    <p>Recebemos um pagamento referente ao pedido <strong>#{{numero_pedido}}</strong> ({{motivo}}).</p>
    <p>O valor de <strong>R$ {{valor_creditado}}</strong> foi creditado na sua carteira Lojafy e será usado automaticamente nas próximas vendas.</p>
  </div>
</div>$html$
),
(
  'admin_order_alert',
  'Alerta interno — pedido exige ação',
  'Enviado aos e-mails de alerta do admin quando um pedido entra em pendência ou um evento falha.',
  'admin',
  '⚠️ [Lojafy] {{titulo}} — pedido #{{numero_pedido}}',
  ARRAY['titulo','numero_pedido','numero_pedido_ml','nome_parceiro','detalhes','link_admin','link_pagamento'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="border:2px solid #dc2626;padding:24px;border-radius:12px">
    <h2 style="margin-top:0;color:#dc2626">{{titulo}}</h2>
    <p><strong>Pedido:</strong> #{{numero_pedido}} — ML #{{numero_pedido_ml}}</p>
    <p><strong>Parceiro:</strong> {{nome_parceiro}}</p>
    <p><strong>Detalhes:</strong></p>
    <pre style="white-space:pre-wrap;background:#f3f4f6;padding:12px;border-radius:8px;font-size:12px">{{detalhes}}</pre>
    <p><a href="{{link_admin}}">Abrir no painel</a> · <a href="{{link_pagamento}}">Página de pagamento do pedido</a></p>
  </div>
</div>$html$
)
ON CONFLICT (slug) DO NOTHING;

-- Variáveis novas em templates já existentes (não altera assunto/HTML editados no painel)
UPDATE public.email_templates
   SET variables = array_append(variables, 'link_pagamento'), updated_at = now()
 WHERE slug = 'admin_order_alert'
   AND NOT ('link_pagamento' = ANY(variables));

-- -----------------------------------------------------------------------------
-- 8. Etapa "Pendência" na pipeline principal
-- -----------------------------------------------------------------------------
INSERT INTO public.order_pipeline_stages (id, pipeline_id, name, status_key, order_index, icon_name, color_class, is_active)
VALUES (
  'stage-p0', '11111111-1111-1111-1111-111111111111', 'Pendência | Ação do Admin', 'pendencia', 0, 'AlertTriangle',
  'bg-red-100 text-red-800 border-red-300 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800', true
)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name, status_key = EXCLUDED.status_key, is_active = EXCLUDED.is_active;

-- -----------------------------------------------------------------------------
-- 9. Crons autenticados pelo segredo interno
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trigger_internal_function(p_function TEXT, p_body JSONB DEFAULT '{}'::jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_secret TEXT;
  v_jwt TEXT;
BEGIN
  SELECT value INTO v_secret FROM public.internal_secrets WHERE name = 'cron_secret';
  SELECT value INTO v_jwt FROM public.internal_secrets WHERE name = 'gateway_jwt';
  PERFORM net.http_post(
    url := 'https://lojafy-supabase.d2x.site/functions/v1/' || p_function,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(v_jwt, ''),
      'x-cron-secret', v_secret
    ),
    body := p_body
  );
END;
$$;
REVOKE ALL ON FUNCTION public.trigger_internal_function(TEXT, JSONB) FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job
    WHERE jobname IN ('ml-order-maintenance-10min', 'email-outbox-processor-2min');

    PERFORM cron.schedule(
      'ml-order-maintenance-10min',
      '*/10 * * * *',
      $cron$ SELECT public.trigger_internal_function('ml-order-maintenance', '{}'::jsonb); $cron$
    );

    PERFORM cron.schedule(
      'email-outbox-processor-2min',
      '*/2 * * * *',
      $cron$ SELECT public.trigger_internal_function('email-outbox-processor', '{}'::jsonb); $cron$
    );
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_cron not available or schedule failed: %', SQLERRM;
END;
$$;

COMMIT;
