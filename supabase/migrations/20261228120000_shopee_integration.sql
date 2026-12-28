-- =============================================================================
-- Integração Shopee (Open Platform API v2)
-- Date: 2026-12-28
--
-- 1. Credenciais do app (somente service_role)
-- 2. Lojas conectadas (tokens invisíveis para o navegador)
-- 3. Autorizações em andamento (state de uso único)
-- 4. Log de pushes recebidos (reprocessamento)
-- 5. Colunas da Shopee em orders
-- 6. Funções existentes que precisam reconhecer pedidos Shopee
-- 7. Cron de renovação de tokens e sincronização
--
-- Reaplicável: o deploy roda este arquivo a cada publicação.
-- =============================================================================
BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Credenciais do app — RLS ligada e sem policies: só Edge Functions leem
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shopee_app_config (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  environment TEXT NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox', 'production')),
  partner_id BIGINT,
  partner_key TEXT,
  push_partner_key TEXT,   -- "Live Push Partner Key" (diferente da partner_key)
  app_url TEXT NOT NULL DEFAULT 'https://lojafy.app',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);
INSERT INTO public.shopee_app_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.shopee_app_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shopee_app_config FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.shopee_app_config TO service_role;

-- -----------------------------------------------------------------------------
-- 2. Lojas conectadas
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shopee_integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  shop_id BIGINT NOT NULL UNIQUE,
  shop_name TEXT,
  region TEXT,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  access_token TEXT,
  refresh_token TEXT,
  expires_at TIMESTAMPTZ,
  authorization_expires_at TIMESTAMPTZ,
  refresh_lock_until TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_error TEXT,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),  -- vendas anteriores não são importadas
  last_refreshed_at TIMESTAMPTZ,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.shopee_integrations ENABLE ROW LEVEL SECURITY;
-- Permissão por coluna: access_token e refresh_token nunca chegam ao navegador
REVOKE ALL ON public.shopee_integrations FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, user_id, shop_id, shop_name, region, environment, expires_at, authorization_expires_at,
              is_active, last_error, connected_at, last_refreshed_at, last_synced_at)
  ON public.shopee_integrations TO authenticated;
GRANT ALL ON public.shopee_integrations TO service_role;
DROP POLICY IF EXISTS "Users view own shopee integration" ON public.shopee_integrations;
CREATE POLICY "Users view own shopee integration" ON public.shopee_integrations
  FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.is_super_admin());

-- O refresh_token é de uso único: só uma execução por vez pode renová-lo
CREATE OR REPLACE FUNCTION public.shopee_claim_refresh(p_integration_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.shopee_integrations
  SET refresh_lock_until = now() + interval '45 seconds'
  WHERE id = p_integration_id AND (refresh_lock_until IS NULL OR refresh_lock_until < now());
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.shopee_claim_refresh(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopee_claim_refresh(UUID) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Autorizações em andamento
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shopee_oauth_states (
  state TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.shopee_oauth_states ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shopee_oauth_states FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.shopee_oauth_states TO service_role;

-- -----------------------------------------------------------------------------
-- 4. Pushes recebidos
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shopee_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code INTEGER,
  shop_id BIGINT,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored', 'retry', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shopee_webhook_events_retry
  ON public.shopee_webhook_events (status, next_retry_at) WHERE status IN ('received', 'retry');
ALTER TABLE public.shopee_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shopee_webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.shopee_webhook_events TO service_role;

-- -----------------------------------------------------------------------------
-- 5. orders: a presença de shopee_order_id identifica a venda importada.
--    (marketplace = 'shopee' também aparece em pedidos manuais com etiqueta Shopee.)
-- -----------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS shopee_order_id TEXT,
  ADD COLUMN IF NOT EXISTS shopee_status TEXT,
  ADD COLUMN IF NOT EXISTS shopee_items_claimed_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS unq_orders_shopee_order_id
  ON public.orders (shopee_order_id) WHERE shopee_order_id IS NOT NULL;

-- Impede que duas execuções simultâneas regravem os itens do mesmo pedido
CREATE OR REPLACE FUNCTION public.shopee_claim_order_items(p_order_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.orders
  SET shopee_items_claimed_at = now()
  WHERE id = p_order_id
    AND shopee_order_id IS NOT NULL
    AND payment_status <> 'paid'
    AND (shopee_items_claimed_at IS NULL OR shopee_items_claimed_at < now() - interval '2 minutes');
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.shopee_claim_order_items(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopee_claim_order_items(UUID) TO service_role;

-- -----------------------------------------------------------------------------
-- 6. Funções existentes, agora cientes de pedidos Shopee
-- -----------------------------------------------------------------------------

-- 6.1 Carteira: a venda é paga ao parceiro pela Shopee, então o total NÃO pode virar
--     crédito do super admin nem gerar comissão (mesma regra do Mercado Livre).
CREATE OR REPLACE FUNCTION public.handle_order_wallet_movements()
RETURNS TRIGGER AS $$
DECLARE
  v_super_admin_id UUID;
  v_split_fornecedor_pct DECIMAL;
  v_split_revendedor_pct DECIMAL;
  item_rec RECORD;
  v_valor_fornecedor DECIMAL;
  v_valor_revendedor DECIMAL;
  v_reseller_id UUID;
  v_tx_id UUID;
  v_res JSON;
  v_target_user_id UUID;
  v_current_saldo DECIMAL;
BEGIN
  -- 0. Quitação automática de débito pendente na carteira quando o parceiro paga um pedido via PIX
  IF NEW.payment_status = 'paid' AND (OLD.payment_status IS DISTINCT FROM 'paid' OR OLD.payment_status IS NULL) THEN
    IF COALESCE(NEW.payment_method, '') <> 'wallet' THEN
      v_target_user_id := COALESCE(NEW.reseller_id, NEW.user_id);
      IF v_target_user_id IS NOT NULL THEN
        SELECT saldo INTO v_current_saldo
        FROM public.wallets
        WHERE user_id = v_target_user_id;

        IF v_current_saldo IS NOT NULL AND v_current_saldo < 0 THEN
          IF NOT EXISTS (
            SELECT 1 FROM public.wallet_transactions
            WHERE referencia_tipo = 'quitacao_debito_pedido'
              AND referencia_id = NEW.id
              AND status = 'completed'
          ) THEN
            PERFORM public.creditar_carteira(
              v_target_user_id,
              ABS(v_current_saldo),
              0,
              'Quitação de débito pendente no pagamento do Pedido #' || NEW.order_number,
              'quitacao_debito_pedido',
              NEW.id,
              'ajuste_credito'
            );
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  -- REGRA DE PROTEÇÃO:
  -- Pedidos de marketplaces externos (Mercado Livre, Shopee, etc.) NÃO passam pela movimentação
  -- automática da loja própria.
  IF NEW.shopee_order_id IS NOT NULL OR NEW.ml_order_id IS NOT NULL OR NEW.payment_id LIKE 'ml_%' OR COALESCE(NEW.notes, '') LIKE '%Mercado Livre%' THEN
    RETURN NEW;
  END IF;

  -- 1. Identificar o Super Admin
  SELECT user_id INTO v_super_admin_id
  FROM public.profiles
  WHERE role = 'super_admin'
  LIMIT 1;

  IF v_super_admin_id IS NULL THEN
    SELECT user_id INTO v_super_admin_id
    FROM public.profiles
    WHERE role = 'admin'
    LIMIT 1;
  END IF;

  IF v_super_admin_id IS NULL THEN
    v_super_admin_id := NEW.user_id;
  END IF;

  -- 2. Cenário: Pedido Pago (apenas loja própria da Lojafy)
  IF NEW.payment_status = 'paid' AND (OLD.payment_status IS DISTINCT FROM 'paid' OR OLD.payment_status IS NULL) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.wallet_transactions
      WHERE referencia_tipo = 'pagamento_pedido' AND referencia_id = NEW.id AND tipo = 'recarga' AND status = 'completed'
    ) THEN
      PERFORM public.creditar_carteira(
        v_super_admin_id,
        NEW.total_amount,
        0,
        'Recebimento de Pedido #' || NEW.order_number,
        'pagamento_pedido',
        NEW.id,
        'recarga'
      );
    END IF;
  END IF;

  -- 3. Cenário: Pedido Enviado ('enviado') (apenas loja própria da Lojafy)
  IF NEW.status = 'enviado' AND (OLD.status IS DISTINCT FROM 'enviado' OR OLD.status IS NULL) AND NEW.payment_status = 'paid' THEN
    SELECT COALESCE(split_fornecedor_percentual, 0), COALESCE(split_revendedor_percentual, 0)
    INTO v_split_fornecedor_pct, v_split_revendedor_pct
    FROM public.platform_settings
    LIMIT 1;

    v_reseller_id := NEW.reseller_id;

    FOR item_rec IN (
      SELECT oi.id, oi.unit_price, oi.quantity,
             COALESCE(oi.supplier_unit_cost, (oi.product_snapshot->>'cost_price')::numeric, p.cost_price) AS cost_price,
             COALESCE(oi.supplier_id, p.supplier_id) AS supplier_id,
             oi.supplier_net_amount,
             oi.reseller_margin_amount
      FROM public.order_items oi
      LEFT JOIN public.products p ON oi.product_id = p.id
      WHERE oi.order_id = NEW.id
    ) LOOP
      -- A. Split do Fornecedor
      IF item_rec.supplier_id IS NOT NULL THEN
        IF item_rec.supplier_net_amount IS NOT NULL THEN
          v_valor_fornecedor := item_rec.supplier_net_amount;
        ELSIF v_split_fornecedor_pct > 0 THEN
          v_valor_fornecedor := item_rec.unit_price * item_rec.quantity * (v_split_fornecedor_pct / 100.0);
        ELSE
          v_valor_fornecedor := COALESCE(item_rec.cost_price, 0) * item_rec.quantity;
        END IF;

        IF v_valor_fornecedor > 0 AND NOT EXISTS (
          SELECT 1 FROM public.order_payment_splits
          WHERE order_id = NEW.id AND recipient_user_id = item_rec.supplier_id AND recipient_role = 'supplier' AND status = 'credited'
        ) THEN
          PERFORM public.debitar_carteira(
            v_super_admin_id,
            v_valor_fornecedor,
            'Repasse Fornecedor - Pedido #' || NEW.order_number,
            'venda_pedido',
            NEW.id
          );

          v_res := public.creditar_carteira(
            item_rec.supplier_id,
            v_valor_fornecedor,
            0,
            'Venda de produto - Pedido #' || NEW.order_number,
            'venda_pedido',
            NEW.id,
            'pagamento_pedido'
          );
          v_tx_id := (v_res->>'transaction_id')::UUID;

          INSERT INTO public.order_payment_splits (
            order_id, recipient_user_id, recipient_role, valor, status, wallet_transaction_id, processed_at
          ) VALUES (
            NEW.id, item_rec.supplier_id, 'supplier', v_valor_fornecedor, 'credited', v_tx_id, NOW()
          );
        END IF;
      END IF;

      -- B. Split do Revendedor
      IF v_reseller_id IS NOT NULL THEN
        IF item_rec.reseller_margin_amount IS NOT NULL THEN
          v_valor_revendedor := item_rec.reseller_margin_amount;
        ELSIF v_split_revendedor_pct > 0 THEN
          v_valor_revendedor := item_rec.unit_price * item_rec.quantity * (v_split_revendedor_pct / 100.0);
        ELSE
          v_valor_revendedor := (item_rec.unit_price - COALESCE(item_rec.cost_price, 0)) * item_rec.quantity;
        END IF;

        IF v_valor_revendedor > 0 AND NOT EXISTS (
          SELECT 1 FROM public.order_payment_splits
          WHERE order_id = NEW.id AND recipient_user_id = v_reseller_id AND recipient_role = 'reseller' AND status = 'credited'
        ) THEN
          PERFORM public.debitar_carteira(
            v_super_admin_id,
            v_valor_revendedor,
            'Comissão Revendedor - Pedido #' || NEW.order_number,
            'venda_pedido',
            NEW.id
          );

          v_res := public.creditar_carteira(
            v_reseller_id,
            v_valor_revendedor,
            0,
            'Comissão de venda - Pedido #' || NEW.order_number,
            'venda_pedido',
            NEW.id,
            'cashback'
          );
          v_tx_id := (v_res->>'transaction_id')::UUID;

          INSERT INTO public.order_payment_splits (
            order_id, recipient_user_id, recipient_role, valor, status, wallet_transaction_id, processed_at
          ) VALUES (
            NEW.id, v_reseller_id, 'reseller', v_valor_revendedor, 'credited', v_tx_id, NOW()
          );
        END IF;
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 6.2 Pago sem etiqueta -> aguardando etiqueta; com etiqueta -> expedição
CREATE OR REPLACE FUNCTION public.handle_ml_order_paid_status()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.ml_order_id IS NULL AND NEW.shopee_order_id IS NULL THEN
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

CREATE OR REPLACE FUNCTION public.log_ml_order_status_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Liberação da etiqueta após o pagamento (as demais transições já são registradas pelo código)
  IF (NEW.ml_order_id IS NOT NULL OR NEW.shopee_order_id IS NOT NULL)
     AND NEW.status = 'pago'
     AND OLD.status IN ('ag_liberacao_etiqueta', 'Ag Liberação de Etiqueta') THEN
    INSERT INTO public.order_status_history (order_id, status, notes)
    VALUES (NEW.id, 'pago', CASE WHEN NEW.shopee_order_id IS NOT NULL
      THEN 'Etiqueta da Shopee anexada — aguardando recebimento da expedição'
      ELSE 'Etiqueta liberada pelo Mercado Livre — aguardando recebimento da expedição' END);
  END IF;
  RETURN NEW;
END;
$$;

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
        CASE WHEN (v_order.ml_order_id IS NOT NULL OR v_order.shopee_order_id IS NOT NULL) AND NOT public.ml_order_has_label(v_order)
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
-- 7. Cron: renova tokens (validade ~4h), reprocessa pushes e busca vendas perdidas
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'shopee-sync-15min';
    PERFORM cron.schedule(
      'shopee-sync-15min',
      '*/15 * * * *',
      $cron$ SELECT public.trigger_internal_function('shopee-sync', '{}'::jsonb); $cron$
    );
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_cron not available or schedule failed: %', SQLERRM;
END;
$$;

COMMIT;
