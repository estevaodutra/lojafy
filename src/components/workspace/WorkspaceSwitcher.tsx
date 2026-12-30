import { useState } from 'react';
import { ArrowLeftRight, Check, Loader2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { useActiveWorkspace, useWorkspaces } from '@/hooks/useWorkspaces';
import { enterWorkspace, returnToOwnAccount } from '@/lib/workspace';

/** Alterna entre a própria conta e as contas em que a pessoa é colaboradora. */
export const WorkspaceSwitcher = ({ collapsed }: { collapsed: boolean }) => {
  const { user, profile } = useAuth();
  const { data } = useWorkspaces();
  const active = useActiveWorkspace();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  if (!data?.workspaces.length) return null;

  const accounts = [
    { id: data.home.id, name: data.home.name, detail: 'Minha conta' },
    ...data.workspaces.map((w) => ({ id: w.owner_id, name: w.name, detail: 'Conta de sócio' })),
  ];
  const current = accounts.find((a) => a.id === user?.id);

  const select = async (id: string) => {
    if (busy || id === user?.id) return;
    setBusy(true);
    try {
      if (id === data.home.id) await returnToOwnAccount();
      else await enterWorkspace(id, profile?.role === 'reseller' ? '/reseller/dashboard' : '/minha-conta');
    } catch (error) {
      setBusy(false);
      toast({ variant: 'destructive', title: 'Erro ao trocar de conta', description: (error as Error).message });
    }
  };

  const Icon = busy ? Loader2 : ArrowLeftRight;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          disabled={busy}
          aria-label="Trocar de conta"
          title={collapsed ? 'Trocar de conta' : undefined}
          className="flex w-full items-center gap-3 rounded-[8px] border border-sidebar-border p-2 text-left transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          <Icon className={`h-4 w-4 shrink-0 ${collapsed ? 'mx-auto' : ''} ${busy ? 'animate-spin' : ''}`} />
          {!collapsed && (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-semibold">{active?.name ?? current?.name}</span>
              <span className="block text-[11px] text-muted-foreground">
                {busy ? 'Trocando de conta...' : 'Trocar de conta'}
              </span>
            </span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={collapsed ? 'right' : 'top'} align="start" className="z-50 w-60">
        <DropdownMenuLabel className="text-xs">Suas contas</DropdownMenuLabel>
        {accounts.map((account) => (
          <DropdownMenuItem key={account.id} onClick={() => select(account.id)} className="cursor-pointer gap-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{account.name}</span>
              <span className="block text-xs text-muted-foreground">{account.detail}</span>
            </span>
            {account.id === user?.id && <Check className="h-4 w-4 shrink-0" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
