// Troca de conta (workspace) entre sócios.
// Ao entrar na conta de um sócio, a sessão do Supabase passa a ser a do titular;
// por isso pedidos, carteira e integrações caem na conta certa sem tratamento extra.
// A sessão da própria conta fica guardada à parte para o colaborador poder voltar.
import { createClient } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';

const ACTIVE_KEY = 'lojafy-active-workspace';
const HOME_SESSION_KEY = 'lojafy-home-session';
const INVITE_KEY = 'lojafy-pending-invite';

export interface ActiveWorkspace {
  ownerId: string;
  name: string;
  homePath: string;
}

export interface WorkspaceList {
  home: { id: string; name: string };
  workspaces: { owner_id: string; name: string }[];
}

export interface PartnerAccountAlerts {
  owner_id: string;
  name: string;
  pending_orders: { id: string; order_number: string; ml_order_id: string; status: 'pendente' | 'pendencia' }[];
  notifications: {
    id: string;
    title: string;
    message: string;
    type: string;
    action_url: string | null;
    created_at: string;
  }[];
}

export interface Collaborator {
  id: string;
  email: string;
  name: string | null;
  status: 'active' | 'pending' | 'expired';
  last_access_at: string | null;
  invite_link: string | null;
}

const homeClient = createClient(
  import.meta.env.VITE_SUPABASE_URL as string,
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string,
  {
    auth: {
      storage: localStorage,
      storageKey: HOME_SESSION_KEY,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  },
);

let switching = false;
export const isSwitchingWorkspace = () => switching;

export const isWorkspaceStorageKey = (key: string | null) => key === ACTIVE_KEY;

export function getActiveWorkspace(): ActiveWorkspace | null {
  try {
    return JSON.parse(localStorage.getItem(ACTIVE_KEY) || 'null');
  } catch {
    return null;
  }
}

export function clearWorkspace() {
  localStorage.removeItem(ACTIVE_KEY);
  localStorage.removeItem(HOME_SESSION_KEY);
}

export const pendingInvite = {
  get: () => localStorage.getItem(INVITE_KEY),
  set: (token: string) => localStorage.setItem(INVITE_KEY, token),
  clear: () => localStorage.removeItem(INVITE_KEY),
};

/** Chama a Edge Function; sem token, usa a sessão atual. */
export async function collaboratorsApi<T = Record<string, never>>(
  body: Record<string, unknown>,
  token?: string,
): Promise<T> {
  const { data, error } = await supabase.functions.invoke('account-collaborators', {
    body,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  });
  if (error) throw new Error('Não foi possível concluir. Tente novamente.');
  if (!data?.success) throw new Error(data?.error || 'Não foi possível concluir. Tente novamente.');
  return data as T;
}

/** Sessão da própria conta, mesmo estando dentro da conta de um sócio. */
async function getHomeSession() {
  const client = getActiveWorkspace() ? homeClient : supabase;
  const { data, error } = await client.auth.getSession();
  // Sem internet a sessão continua válida: não tratar como login expirado
  if (error?.name === 'AuthRetryableFetchError') throw new Error('Sem conexão. Tente novamente.');
  return data.session;
}

export async function listWorkspaces(): Promise<WorkspaceList> {
  const session = await getHomeSession();
  if (!session) throw new Error('Faça login novamente.');
  return collaboratorsApi<WorkspaceList>({ action: 'workspaces' }, session.access_token);
}

/** Vendas pendentes e notificações não lidas das contas dos sócios. */
export async function listPartnerAlerts(): Promise<PartnerAccountAlerts[]> {
  const session = await getHomeSession();
  if (!session) return [];
  const { accounts } = await collaboratorsApi<{ accounts: PartnerAccountAlerts[] }>(
    { action: 'alerts' },
    session.access_token,
  );
  return accounts;
}

// Vendas de sócios já avisadas; zerado a cada login para o aviso voltar
const SEEN_PARTNER_ORDERS_KEY = 'partner_orders_seen';
export const seenPartnerOrders = {
  get: (): string[] => {
    try {
      return JSON.parse(sessionStorage.getItem(SEEN_PARTNER_ORDERS_KEY) || '[]');
    } catch {
      return [];
    }
  },
  add: (ids: string[]) =>
    sessionStorage.setItem(
      SEEN_PARTNER_ORDERS_KEY,
      JSON.stringify([...new Set([...seenPartnerOrders.get(), ...ids])]),
    ),
  clear: () => sessionStorage.removeItem(SEEN_PARTNER_ORDERS_KEY),
};

/** Encerra no servidor uma sessão emprestada, sem disparar eventos de logout na tela. */
async function revokeSession(accessToken?: string) {
  if (!accessToken) return;
  await supabase.auth.admin.signOut(accessToken, 'local').catch(() => undefined);
}

export async function enterWorkspace(ownerId: string, homePath: string, destination = '/reseller/dashboard') {
  if (switching) return;
  switching = true;
  try {
    const active = getActiveWorkspace();
    const home = await getHomeSession();
    if (!home) throw new Error('Faça login novamente.');

    const target = await collaboratorsApi<{ name: string; access_token: string; refresh_token: string }>(
      { action: 'switch', owner_id: ownerId },
      home.access_token,
    );

    const { data: previous } = await supabase.auth.getSession();
    if (!active) {
      const { error } = await homeClient.auth.setSession(home);
      if (error) throw new Error('Não foi possível guardar a sua sessão. Tente novamente.');
    }
    const { error } = await supabase.auth.setSession(target);
    if (error) throw new Error('Não foi possível entrar na conta. Tente novamente.');

    const next: ActiveWorkspace = { ownerId, name: target.name, homePath: active?.homePath ?? homePath };
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(next));
    if (active) await revokeSession(previous.session?.access_token);
    // Recarrega tudo: nenhum dado em memória da conta anterior pode sobrar
    window.location.href = destination;
  } catch (error) {
    switching = false;
    throw error;
  }
}

export async function returnToOwnAccount() {
  if (switching) return;
  const active = getActiveWorkspace();
  if (!active) return;
  switching = true;
  try {
    const home = await getHomeSession();
    const { data: borrowed } = await supabase.auth.getSession();
    if (home) {
      const { error } = await supabase.auth.setSession(home);
      if (error) throw new Error('Não foi possível voltar para a sua conta. Tente novamente.');
      clearWorkspace();
      await revokeSession(borrowed.session?.access_token);
      window.location.href = active.homePath;
    } else {
      // O login da própria conta expirou: pede para entrar de novo
      clearWorkspace();
      await supabase.auth.signOut({ scope: 'local' });
      window.location.href = '/auth';
    }
  } catch (error) {
    switching = false;
    throw error;
  }
}

/** No logout, encerra também a sessão guardada da própria conta. */
export async function signOutHomeSession() {
  if (!getActiveWorkspace()) return;
  localStorage.removeItem(ACTIVE_KEY);
  await homeClient.auth.signOut({ scope: 'local' }).catch(() => undefined);
  clearWorkspace();
}
