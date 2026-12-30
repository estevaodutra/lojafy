-- =============================================================================
-- Colaboradores: sócios que operam a mesma conta de parceiro.
-- O colaborador tem o próprio login e entra na conta do titular com uma sessão
-- emitida pela Edge Function account-collaborators (mesmas permissões do titular).
-- As tabelas não têm policy: só a Edge Function (service_role) acessa.
-- Idempotente: o deploy reaplica este arquivo a cada publicação.
-- =============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS public.account_collaborators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  member_id UUID REFERENCES auth.users(id) ON DELETE CASCADE, -- NULL = convite pendente
  email TEXT NOT NULL CHECK (email = lower(email)),
  invite_token UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  invite_expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '7 days',
  accepted_at TIMESTAMPTZ,
  last_access_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, email),
  UNIQUE (owner_id, member_id),
  CHECK (member_id IS DISTINCT FROM owner_id)
);
CREATE INDEX IF NOT EXISTS idx_account_collaborators_member ON public.account_collaborators (member_id);

-- Sessões abertas por colaboradores: permite encerrar na remoção e serve de histórico.
CREATE TABLE IF NOT EXISTS public.workspace_sessions (
  session_id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workspace_sessions_owner_member
  ON public.workspace_sessions (owner_id, member_id);

ALTER TABLE public.account_collaborators ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_collaborators, public.workspace_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.account_collaborators, public.workspace_sessions TO service_role;

-- Remove o colaborador e encerra as sessões que ele abriu na conta do titular.
CREATE OR REPLACE FUNCTION public.remove_account_collaborator(p_owner_id UUID, p_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_member UUID;
BEGIN
  DELETE FROM public.account_collaborators
   WHERE id = p_id AND owner_id = p_owner_id
  RETURNING member_id INTO v_member;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  DELETE FROM auth.sessions s
   USING public.workspace_sessions w
   WHERE w.owner_id = p_owner_id
     AND w.member_id = v_member
     AND s.id = w.session_id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.remove_account_collaborator(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remove_account_collaborator(UUID, UUID) TO service_role;

-- A remoção depende de apagar auth.sessions: falhar aqui é melhor do que não revogar o acesso.
DO $$
BEGIN
  IF NOT has_table_privilege(current_user, 'auth.sessions', 'DELETE')
     OR NOT (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'O usuário % não pode encerrar sessões em auth.sessions', current_user;
  END IF;
END $$;

INSERT INTO public.email_templates (slug, name, description, audience, subject, variables, html) VALUES (
  'collaborator_invite',
  'Convite de colaborador',
  'Enviado quando um parceiro convida um sócio para acessar a conta dele.',
  'reseller',
  '{{nome_titular}} convidou você para acessar a conta na Lojafy',
  ARRAY['nome_titular','email_convidado','link_convite'],
  $html$<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="background:#111827;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0">
    <h1 style="margin:0;font-size:20px">Convite para colaborar</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:24px;border-radius:0 0 12px 12px">
    <p><strong>{{nome_titular}}</strong> convidou você para acessar a conta dele(a) na Lojafy, com acesso completo.</p>
    <p>Entre ou crie sua conta com o e-mail <strong>{{email_convidado}}</strong> para aceitar.</p>
    <p style="text-align:center;margin:24px 0">
      <a href="{{link_convite}}" style="background:#1E2D8F;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:bold">Aceitar convite</a>
    </p>
    <p style="font-size:13px;color:#6b7280">O convite vale por 7 dias. Se você não conhece essa pessoa, ignore este e-mail.</p>
  </div>
</div>$html$
) ON CONFLICT (slug) DO NOTHING;

COMMIT;
