import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { useActiveWorkspace } from '@/hooks/useWorkspaces';
import { collaboratorsApi, enterWorkspace, pendingInvite, returnToOwnAccount } from '@/lib/workspace';

interface Invite {
  owner_id: string;
  owner_name: string;
}

const AcceptInvite = () => {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const { user, profile, loading } = useAuth();
  const active = useActiveWorkspace();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  const invite = useQuery({
    queryKey: ['collaborator-invite', token, user?.id],
    queryFn: () => collaboratorsApi<Invite>({ action: 'preview', token }),
    enabled: !!user && !active,
    retry: false,
  });

  // O convite só deixa de ser retomado quando a pessoa aceita ou dispensa
  const dismiss = () => {
    pendingInvite.clear();
    navigate('/');
  };

  const goToLogin = () => {
    pendingInvite.set(token);
    navigate('/auth');
  };

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await task();
    } catch (error) {
      setBusy(false);
      toast({ variant: 'destructive', title: 'Não deu certo', description: (error as Error).message });
    }
  };

  const accept = () =>
    run(async () => {
      const { owner_id } = await collaboratorsApi<Invite>({ action: 'accept', token });
      pendingInvite.clear();
      await enterWorkspace(owner_id, profile?.role === 'reseller' ? '/reseller/dashboard' : '/minha-conta');
    });

  const backHome = () =>
    run(async () => {
      pendingInvite.set(token);
      await returnToOwnAccount();
    });

  const switchLogin = () =>
    run(async () => {
      await supabase.auth.signOut({ scope: 'local' });
      setBusy(false);
    });

  let content: { title: string; description: string; actions: React.ReactNode } | null = null;
  if (!token) {
    content = {
      title: 'Convite inválido',
      description: 'O link está incompleto. Peça um novo ao titular da conta.',
      actions: <Button onClick={dismiss}>Ir para o início</Button>,
    };
  } else if (!loading && !user) {
    content = {
      title: 'Você recebeu um convite',
      description: 'Entre ou crie sua conta com o e-mail que recebeu o convite.',
      actions: <Button onClick={goToLogin}>Entrar ou criar conta</Button>,
    };
  } else if (active) {
    content = {
      title: 'Volte para a sua conta',
      description: `Você está na conta de ${active.name}. Para aceitar o convite, volte para a sua.`,
      actions: <Button onClick={backHome} disabled={busy}>Voltar para minha conta</Button>,
    };
  } else if (invite.isError) {
    content = {
      title: 'Não foi possível abrir o convite',
      description: (invite.error as Error).message,
      actions: (
        <>
          <Button onClick={dismiss}>Ir para o início</Button>
          <Button variant="outline" onClick={switchLogin} disabled={busy}>Entrar com outro e-mail</Button>
        </>
      ),
    };
  } else if (invite.data) {
    content = {
      title: `Acessar a conta de ${invite.data.owner_name}`,
      description: 'Você terá acesso completo: pedidos, produtos, carteira e integrações. Sua conta atual continua igual e você alterna entre as duas quando quiser.',
      actions: (
        <>
          <Button onClick={accept} disabled={busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Aceitar e entrar
          </Button>
          <Button variant="outline" onClick={dismiss} disabled={busy}>Agora não</Button>
        </>
      ),
    };
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      {content ? (
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{content.title}</CardTitle>
            <CardDescription>{content.description}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">{content.actions}</CardContent>
        </Card>
      ) : (
        <Loader2 className="h-8 w-8 animate-spin" aria-label="Carregando convite" />
      )}
    </div>
  );
};

export default AcceptInvite;
