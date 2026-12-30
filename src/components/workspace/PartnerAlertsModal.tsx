import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Loader2, ShoppingBag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useEnterWorkspace, usePartnerAlerts } from '@/hooks/useWorkspaces';
import { seenPartnerOrders } from '@/lib/workspace';

const HIDDEN_ROUTE_PREFIXES = ['/loja/', '/pagar/', '/pagamento/', '/p/', '/auth', '/convite'];

/** Avisa, ainda na própria conta, que há venda para processar na conta do sócio. */
export const PartnerAlertsModal = ({ enabled }: { enabled: boolean }) => {
  const { pathname } = useLocation();
  const { data } = usePartnerAlerts();
  const { enter, entering } = useEnterWorkspace();
  const [, setDismissed] = useState(0);

  const accounts = (data ?? []).filter((a) => a.pending_orders.length > 0);
  const seen = new Set(seenPartnerOrders.get());
  const hasNew = accounts.some((a) => a.pending_orders.some((o) => !seen.has(o.id)));
  const hiddenRoute = HIDDEN_ROUTE_PREFIXES.some((p) => pathname.startsWith(p));
  if (!enabled || hiddenRoute || (!hasNew && !entering)) return null;

  const markSeen = () => seenPartnerOrders.add(accounts.flatMap((a) => a.pending_orders.map((o) => o.id)));
  const close = () => {
    if (entering) return;
    markSeen();
    setDismissed((n) => n + 1);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Venda pendente na conta do seu sócio</DialogTitle>
          <DialogDescription>
            Entre na conta em que a venda aconteceu para processar. Não crie outro pedido na sua.
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-3">
          {accounts.map((account) => (
            <li key={account.owner_id} className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
              <ShoppingBag className="h-5 w-5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1 basis-40">
                <p className="truncate font-medium">{account.name}</p>
                <p className="text-sm text-muted-foreground">
                  {account.pending_orders.length === 1
                    ? `Pedido #${account.pending_orders[0].order_number}`
                    : `${account.pending_orders.length} vendas do Mercado Livre`}
                </p>
              </div>
              <Button
                size="sm"
                disabled={entering}
                onClick={() => {
                  markSeen();
                  void enter(account.owner_id);
                }}
              >
                {entering && <Loader2 className="h-4 w-4 animate-spin" />}
                Entrar na conta
              </Button>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={entering}>Depois</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
