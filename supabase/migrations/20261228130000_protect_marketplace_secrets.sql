-- =============================================================================
-- Fecha a leitura pública de marketplace_credentials (expunha o client_secret).
-- Somente o super admin acessa a tabela; Edge Functions usam service_role.
-- O navegador do parceiro só precisa do client_id, entregue pela função abaixo.
-- =============================================================================
BEGIN;

DROP POLICY IF EXISTS "Anyone can view marketplace credentials" ON public.marketplace_credentials;
ALTER TABLE public.marketplace_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.marketplace_credentials FROM PUBLIC, anon;

CREATE OR REPLACE FUNCTION public.get_marketplace_client_id(p_marketplace TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT client_id FROM public.marketplace_credentials WHERE marketplace = p_marketplace;
$$;
REVOKE ALL ON FUNCTION public.get_marketplace_client_id(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_marketplace_client_id(TEXT) TO authenticated, service_role;

COMMIT;
