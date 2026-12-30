import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/contexts/AuthContext';
import { getActiveWorkspace, listWorkspaces } from '@/lib/workspace';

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
