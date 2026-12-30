import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Loader2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { useActiveWorkspace, useWorkspaces } from '@/hooks/useWorkspaces';
import {
  clearWorkspace,
  getActiveWorkspace,
  isSwitchingWorkspace,
  isWorkspaceStorageKey,
  pendingInvite,
  returnToOwnAccount,
} from '@/lib/workspace';

/** Faixa fixa com a conta em uso; também mantém as abas e o acesso em dia. */
export const WorkspaceBanner = () => {
  const { user, loading } = useAuth();
  const active = useActiveWorkspace();
  const { data } = useWorkspaces();
  const { toast } = useToast();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [leaving, setLeaving] = useState(false);

  // Outra aba trocou de conta: a sessão é compartilhada, então esta precisa recarregar
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (isWorkspaceStorageKey(e.key)) window.location.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Entrou com outro login sem passar pelo "voltar": descarta a sessão guardada
  useEffect(() => {
    if (user && getActiveWorkspace() && !active && !isSwitchingWorkspace()) clearWorkspace();
  }, [user, active]);

  // Acesso revogado enquanto o app estava fechado: a sessão do sócio não abre mais
  useEffect(() => {
    if (!loading && !user && getActiveWorkspace()) returnToOwnAccount().catch(console.error);
  }, [loading, user]);

  // O titular removeu este colaborador
  const removed = !!active && !!data && !data.workspaces.some((w) => w.owner_id === active.ownerId);
  useEffect(() => {
    if (removed) returnToOwnAccount().catch(console.error);
  }, [removed]);

  // Convite aberto antes do login: retoma depois de entrar, inclusive com Google.
  // Em /auth espera o redirecionamento próprio da tela, que passaria por cima deste.
  useEffect(() => {
    const token = pendingInvite.get();
    if (!loading && user && token && pathname !== '/convite' && pathname !== '/auth') {
      navigate(`/convite?token=${encodeURIComponent(token)}`, { replace: true });
    }
  }, [loading, user, pathname, navigate]);

  if (!active) return null;

  const leave = async () => {
    setLeaving(true);
    try {
      await returnToOwnAccount();
    } catch (error) {
      setLeaving(false);
      toast({ variant: 'destructive', title: 'Erro ao voltar', description: (error as Error).message });
    }
  };

  return (
    <div className="border-b border-primary/20 bg-primary px-4 py-2 text-primary-foreground">
      {/* À direita: a sidebar é fixa e cobre o lado esquerdo da faixa */}
      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <Users className="h-4 w-4 shrink-0" />
          <span className="truncate">
            Você está na conta de <strong>{active.name}</strong>
          </span>
        </p>
        <Button size="sm" variant="secondary" onClick={leave} disabled={leaving}>
          {leaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowLeft className="h-4 w-4" />}
          Voltar para minha conta
        </Button>
      </div>
    </div>
  );
};
