import { AlertTriangle, CheckCircle2, Link2, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import { useShopeeIntegration } from '@/hooks/useShopeeIntegration';

const formatDate = (iso: string) => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

export function ShopeeConnectionCard() {
  const { toast } = useToast();
  const { integration, configured, isLoading, connect, sync, disconnect } = useShopeeIntegration();
  const connected = !!integration?.is_active;
  // Sem as chaves do app não há como autorizar lojas
  const awaitingApproval = configured === false && !connected;
  const busy = isLoading || connect.isPending || sync.isPending || disconnect.isPending;

  const onError = (title: string) => (error: Error) =>
    toast({ title, description: error.message, variant: 'destructive' });

  const handleSync = () => sync.mutate(undefined, {
    onSuccess: ({ summary }) => {
      const created = (summary.created ?? 0) + (summary.created_pending_review ?? 0);
      toast({
        title: summary.errors ? 'Sincronização com falhas' : 'Vendas sincronizadas',
        description: `${created} venda(s) nova(s).${summary.errors ? ` ${summary.errors} pedido(s) com erro serão tentados de novo.` : ''}`,
        variant: summary.errors ? 'destructive' : 'default',
      });
    },
    onError: onError('Não foi possível sincronizar'),
  });

  return (
    <Card className="max-w-sm border-orange-500/50">
      <CardHeader>
        <div className="flex items-center justify-between">
          <img src="/shopee-logo.png" alt="Logo da Shopee" className="h-14 w-14 rounded-lg object-contain" />
          {awaitingApproval ? (
            <Badge variant="outline" className="border-amber-600 text-amber-600">Em homologação</Badge>
          ) : !isLoading && (
            <Badge className={connected ? 'bg-green-500 hover:bg-green-600' : 'bg-orange-500 hover:bg-orange-600'}>
              {connected && <CheckCircle2 className="mr-1 h-3 w-3" />}
              {connected ? 'Conectado' : integration ? 'Reconectar' : 'Disponível'}
            </Badge>
          )}
        </div>
        <CardTitle className="mt-4">Shopee</CardTitle>
        <CardDescription>
          {connected
            ? `Loja ${integration.shop_name || `#${integration.shop_id}`} conectada${integration.environment === 'sandbox' ? ' (ambiente de testes)' : ''}`
            : 'Receba as vendas da sua loja Shopee direto nos seus pedidos'}
        </CardDescription>
      </CardHeader>

      {integration && (
        <CardContent className="space-y-2 text-xs text-muted-foreground">
          {connected && (
            <p>Última sincronização: {integration.last_synced_at ? formatDate(integration.last_synced_at) : 'ainda não realizada'}</p>
          )}
          {connected && integration.authorization_expires_at && (
            <p>Autorização válida até {formatDate(integration.authorization_expires_at)}</p>
          )}
          {integration.last_error && (
            <p className="flex gap-1.5 text-destructive">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="break-words min-w-0">{integration.last_error}</span>
            </p>
          )}
        </CardContent>
      )}

      <CardFooter className="flex flex-col gap-2">
        {connected && (
          <Button className="w-full" onClick={handleSync} disabled={busy}>
            <RefreshCw className={`mr-2 h-4 w-4 ${sync.isPending ? 'animate-spin' : ''}`} />
            {sync.isPending ? 'Sincronizando...' : 'Sincronizar vendas'}
          </Button>
        )}
        <Button
          className="w-full"
          variant={connected ? 'outline' : 'default'}
          disabled={busy || awaitingApproval}
          onClick={() => connect.mutate(undefined, { onError: onError('Não foi possível conectar') })}
        >
          {!awaitingApproval && <Link2 className="mr-2 h-4 w-4" />}
          {awaitingApproval ? 'Aguardando aprovação da Shopee' : integration ? 'Reconectar' : 'Integrar'}
        </Button>
        {connected && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button className="w-full" variant="ghost" disabled={busy}>Desconectar</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Desconectar a loja da Shopee?</AlertDialogTitle>
                <AlertDialogDescription>
                  Novas vendas deixarão de chegar na Lojafy. Os pedidos já importados continuam aqui.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancelar</AlertDialogCancel>
                <AlertDialogAction onClick={() => disconnect.mutate(undefined, { onError: onError('Não foi possível desconectar') })}>
                  Desconectar
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </CardFooter>
    </Card>
  );
}
