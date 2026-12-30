import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Loader2, MessageCircle, RefreshCw, Trash2, UserPlus } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { collaboratorsApi, type Collaborator } from '@/lib/workspace';

const STATUS = { active: 'Ativo', pending: 'Aguardando aceite', expired: 'Convite expirado' } as const;

const Collaborators = () => {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [toRemove, setToRemove] = useState<Collaborator | null>(null);

  const queryKey = ['collaborators', user?.id];
  const { data, isLoading, error, refetch } = useQuery({
    queryKey,
    queryFn: () => collaboratorsApi<{ collaborators: Collaborator[] }>({ action: 'list' }),
    enabled: !!user?.id,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const onError = (err: Error) =>
    toast({ variant: 'destructive', title: 'Não deu certo', description: err.message });

  const invite = useMutation({
    mutationFn: (address: string) =>
      collaboratorsApi<{ email_queued: boolean }>({ action: 'invite', email: address }),
    onSuccess: ({ email_queued }) => {
      setEmail('');
      refresh();
      toast({
        title: 'Convite criado',
        description: email_queued
          ? 'O convite vai por e-mail. Você também pode mandar o link pelo WhatsApp.'
          : 'Copie o link abaixo e mande para o seu sócio.',
      });
    },
    onError,
  });

  const remove = useMutation({
    mutationFn: (id: string) => collaboratorsApi({ action: 'remove', id }),
    onSuccess: () => {
      refresh();
      toast({ title: 'Colaborador removido' });
    },
    onError,
  });

  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      toast({ title: 'Link copiado' });
    } catch {
      toast({ variant: 'destructive', title: 'Não foi possível copiar', description: link });
    }
  };

  const whatsappUrl = (c: Collaborator) =>
    `https://wa.me/?text=${encodeURIComponent(
      `Te convidei para acessar minha conta na Lojafy. Entre com o e-mail ${c.email}: ${c.invite_link}`,
    )}`;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Colaboradores</h1>
        <p className="text-muted-foreground">
          Seu sócio entra com o login dele e processa os pedidos nesta conta. Ele também recebe os e-mails de venda.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Adicionar colaborador</CardTitle>
          <CardDescription>
            Ele terá o mesmo acesso que você, incluindo carteira e saques. Convide só quem é de confiança.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-3 sm:flex-row sm:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              invite.mutate(email);
            }}
          >
            <div className="flex-1 space-y-2">
              <Label htmlFor="collaborator-email">E-mail do colaborador</Label>
              <Input
                id="collaborator-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="socio@email.com"
              />
            </div>
            <Button type="submit" disabled={invite.isPending}>
              {invite.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
              Convidar
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Quem tem acesso</CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <Loader2 className="h-5 w-5 animate-spin" aria-label="Carregando" />
          ) : error ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-destructive">{(error as Error).message}</p>
              <Button size="sm" variant="outline" onClick={() => refetch()}>Tentar de novo</Button>
            </div>
          ) : !data?.collaborators.length ? (
            <p className="text-sm text-muted-foreground">Nenhum colaborador ainda.</p>
          ) : (
            <ul className="divide-y">
              {data.collaborators.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1 basis-52">
                    <p className="truncate font-medium">{c.name ?? c.email}</p>
                    <p className="truncate text-sm text-muted-foreground">
                      {c.name && `${c.email} · `}
                      {c.last_access_at
                        ? `Último acesso em ${new Date(c.last_access_at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`
                        : 'Ainda não acessou'}
                    </p>
                  </div>
                  <Badge variant={c.status === 'active' ? 'default' : 'secondary'}>{STATUS[c.status]}</Badge>
                  <div className="flex gap-1">
                    {c.status === 'pending' && c.invite_link && (
                      <>
                        <Button size="icon" variant="ghost" title="Copiar link" aria-label="Copiar link do convite" onClick={() => copy(c.invite_link!)}>
                          <Copy className="h-4 w-4" />
                        </Button>
                        <Button size="icon" variant="ghost" title="Enviar pelo WhatsApp" aria-label="Enviar convite pelo WhatsApp" asChild>
                          <a href={whatsappUrl(c)} target="_blank" rel="noopener noreferrer">
                            <MessageCircle className="h-4 w-4" />
                          </a>
                        </Button>
                      </>
                    )}
                    {c.status === 'expired' && (
                      <Button size="icon" variant="ghost" title="Gerar novo convite" aria-label="Gerar novo convite" disabled={invite.isPending} onClick={() => invite.mutate(c.email)}>
                        <RefreshCw className="h-4 w-4" />
                      </Button>
                    )}
                    <Button size="icon" variant="ghost" title="Remover" aria-label={`Remover ${c.name ?? c.email}`} onClick={() => setToRemove(c)}>
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={!!toRemove} onOpenChange={(open) => !open && setToRemove(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remover {toRemove?.name ?? toRemove?.email}?</AlertDialogTitle>
            <AlertDialogDescription>
              A pessoa perde o acesso a esta conta. A conta própria dela não muda.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => toRemove && remove.mutate(toRemove.id)}>Remover</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default Collaborators;
