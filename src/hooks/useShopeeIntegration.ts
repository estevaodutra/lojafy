import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';

export interface ShopeeIntegration {
  shop_id: number;
  shop_name: string | null;
  environment: 'sandbox' | 'production';
  authorization_expires_at: string | null;
  is_active: boolean;
  last_error: string | null;
  last_synced_at: string | null;
}

/** Chama a Edge Function shopee-connect e transforma falhas em exceção com mensagem legível. */
export async function callShopee<T = Record<string, unknown>>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.functions.invoke('shopee-connect', { body: { action, ...params } });
  if (error) throw new Error('Não foi possível falar com o servidor. Tente novamente.');
  if (!data?.success) throw new Error(data?.error || 'Não foi possível concluir a ação.');
  return data as T;
}

export function useShopeeIntegration() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const queryKey = ['shopee-integration', user?.id];
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['shopee-integration'] });
    queryClient.invalidateQueries({ queryKey: ['reseller-orders'] });
  };

  const { data: integration = null, isLoading } = useQuery({
    queryKey,
    enabled: !!user?.id,
    queryFn: async (): Promise<ShopeeIntegration | null> => {
      // As colunas de token não são legíveis pelo navegador: não usar select('*')
      const { data, error } = await (supabase as any)
        .from('shopee_integrations')
        .select('shop_id, shop_name, environment, authorization_expires_at, is_active, last_error, last_synced_at')
        .eq('user_id', user!.id)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  // undefined = não deu para saber: o card segue normal e o erro aparece ao clicar
  const { data: configured, isLoading: isLoadingStatus } = useQuery({
    queryKey: ['shopee-status', user?.id],
    enabled: !!user?.id,
    queryFn: async () => (await callShopee<{ configured: boolean }>('status')).configured,
  });

  const connect = useMutation({
    mutationFn: async () => {
      const { url } = await callShopee<{ url: string }>('auth_url');
      window.location.assign(url);
    },
  });
  const sync = useMutation({
    mutationFn: () => callShopee<{ summary: Record<string, number> }>('sync'),
    onSettled: refresh,
  });
  const disconnect = useMutation({ mutationFn: () => callShopee('disconnect'), onSettled: refresh });

  return { integration, configured, isLoading: isLoading || isLoadingStatus, connect, sync, disconnect };
}
