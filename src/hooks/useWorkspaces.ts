import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { enterWorkspace, getActiveWorkspace, listPartnerAlerts, listWorkspaces } from '@/lib/workspace';

/** Conta de sócio em uso no momento, ou null quando a pessoa está na própria conta. */
export const useActiveWorkspace = () => {
  const { user } = useAuth();
  const active = getActiveWorkspace();
  return user && active?.ownerId === user.id ? active : null;
};

export const useWorkspaces = () => {
  const { user, impersonationData } = useAuth();
  return useQuery({
    queryKey: ['workspaces', user?.id],
    queryFn: listWorkspaces,
    enabled: !!user?.id && !impersonationData,
  });
};

/** Avisos das contas dos sócios. Dentro da conta de um sócio, os avisos já são os dela. */
export const usePartnerAlerts = () => {
  const { user } = useAuth();
  const active = useActiveWorkspace();
  const { data } = useWorkspaces();
  return useQuery({
    queryKey: ['partner-alerts', user?.id],
    queryFn: listPartnerAlerts,
    enabled: !!user && !active && !!data?.workspaces.length,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
};

export const useEnterWorkspace = () => {
  const { profile } = useAuth();
  const { toast } = useToast();
  const [entering, setEntering] = useState(false);

  const enter = async (ownerId: string, destination?: string) => {
    setEntering(true);
    try {
      await enterWorkspace(ownerId, profile?.role === 'reseller' ? '/reseller/dashboard' : '/minha-conta', destination);
    } catch (error) {
      setEntering(false);
      toast({ variant: 'destructive', title: 'Erro ao trocar de conta', description: (error as Error).message });
    }
  };
  return { enter, entering };
};
