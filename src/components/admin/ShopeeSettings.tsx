import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Loader2, Save } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';
import { callShopee } from '@/hooks/useShopeeIntegration';

interface ShopeeConfig {
  environment: 'sandbox' | 'production';
  partner_id: number | null;
  app_url: string;
  has_partner_key: boolean;
  has_push_partner_key: boolean;
  push_url: string;
  redirect_domain: string;
}

function CopyField({ label, value, hint }: { label: string; value: string; hint: string }) {
  const { toast } = useToast();
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <div className="flex gap-2">
        <Input readOnly value={value} className="font-mono text-xs" />
        <Button type="button" variant="outline" size="icon" aria-label={`Copiar ${label}`}
          onClick={() => navigator.clipboard.writeText(value).then(() => toast({ title: 'Copiado!' }))}>
          <Copy className="h-4 w-4" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function ConnectedShops() {
  const { data: shops = [], isLoading } = useQuery({
    queryKey: ['admin-shopee-integrations'],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from('shopee_integrations')
        .select('user_id, shop_id, shop_name, environment, is_active, last_error, last_synced_at')
        .order('last_synced_at', { ascending: false, nullsFirst: false });
      if (error) throw error;
      if (!data?.length) return [];
      const { data: profiles } = await supabase.from('profiles')
        .select('user_id, first_name, last_name').in('user_id', data.map((s: any) => s.user_id));
      const names = new Map((profiles ?? []).map((p) => [p.user_id, `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim()]));
      return data.map((s: any) => ({ ...s, reseller: names.get(s.user_id) || '—' }));
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Lojas conectadas</CardTitle>
        <CardDescription>Parceiros que autorizaram a Lojafy na Shopee.</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? <Loader2 className="h-5 w-5 animate-spin" /> : shops.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma loja conectada ainda.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Parceiro</TableHead><TableHead>Loja</TableHead><TableHead>Situação</TableHead>
                <TableHead>Última sincronização</TableHead><TableHead>Último erro</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shops.map((s: any) => (
                <TableRow key={s.shop_id}>
                  <TableCell>{s.reseller}</TableCell>
                  <TableCell>{s.shop_name || '—'} <span className="font-mono text-xs text-muted-foreground">#{s.shop_id}</span></TableCell>
                  <TableCell>
                    <Badge variant={s.is_active ? 'default' : 'destructive'}>{s.is_active ? 'Conectada' : 'Desconectada'}</Badge>
                    {s.environment === 'sandbox' && <Badge variant="outline" className="ml-1">Teste</Badge>}
                  </TableCell>
                  <TableCell>{s.last_synced_at ? new Date(s.last_synced_at).toLocaleString('pt-BR') : '—'}</TableCell>
                  <TableCell className="max-w-xs break-words text-xs text-destructive">{s.last_error}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

export function ShopeeSettings() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ environment: 'sandbox', partner_id: '', partner_key: '', push_partner_key: '', app_url: '' });
  const set = (field: keyof typeof form) => (value: string) => setForm((f) => ({ ...f, [field]: value }));

  const { data: config, isLoading, error } = useQuery({
    queryKey: ['shopee-app-config'],
    queryFn: async () => (await callShopee<{ config: ShopeeConfig }>('get_config')).config,
  });

  useEffect(() => {
    if (!config) return;
    setForm({
      environment: config.environment,
      partner_id: config.partner_id ? String(config.partner_id) : '',
      partner_key: '',
      push_partner_key: '',
      app_url: config.app_url,
    });
  }, [config]);

  const save = useMutation({
    mutationFn: () => callShopee<{ config: ShopeeConfig }>('save_config', form),
    onSuccess: ({ config: saved }) => {
      queryClient.setQueryData(['shopee-app-config'], saved);
      toast({ title: 'Configuração da Shopee salva' });
    },
    onError: (e: Error) => toast({ title: 'Não foi possível salvar', description: e.message, variant: 'destructive' }),
  });

  if (isLoading) return <Loader2 className="h-6 w-6 animate-spin" />;
  if (error || !config) return <p className="text-sm text-destructive">Não foi possível carregar a configuração: {error?.message}</p>;

  const saved = (has: boolean) => (has ? 'Salva — deixe em branco para manter' : 'Ainda não informada');

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Credenciais do app</CardTitle>
            <CardDescription>Copie do console da Shopee Open Platform. Teste e produção têm chaves diferentes.</CardDescription>
          </CardHeader>
          <CardContent>
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
              <div className="space-y-1.5">
                <Label>Ambiente</Label>
                <Select value={form.environment} onValueChange={set('environment')}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sandbox">Teste (Sandbox)</SelectItem>
                    <SelectItem value="production">Produção (Brasil)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="shopee-partner-id">Partner ID</Label>
                <Input id="shopee-partner-id" inputMode="numeric" required value={form.partner_id} onChange={(e) => set('partner_id')(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="shopee-partner-key">Partner Key</Label>
                <Input id="shopee-partner-key" type="password" autoComplete="off" value={form.partner_key}
                  placeholder={saved(config.has_partner_key)} onChange={(e) => set('partner_key')(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="shopee-push-key">Push Partner Key</Label>
                <Input id="shopee-push-key" type="password" autoComplete="off" value={form.push_partner_key}
                  placeholder={saved(config.has_push_partner_key)} onChange={(e) => set('push_partner_key')(e.target.value)} />
                <p className="text-xs text-muted-foreground">Gerada em Push Mechanism → Set Push. É diferente da Partner Key.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="shopee-app-url">URL do site</Label>
                <Input id="shopee-app-url" type="url" required value={form.app_url} onChange={(e) => set('app_url')(e.target.value)} />
              </div>
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}Salvar
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Cadastre no console da Shopee</CardTitle>
            <CardDescription>Os valores precisam ser idênticos, senão a autorização ou os avisos são recusados.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <CopyField label="Redirect URL Domain" value={config.redirect_domain} hint="No cadastro do app, nos campos de teste e de produção." />
            <CopyField label="Push URL (Callback)" value={config.push_url} hint="Em Push Mechanism → Set Push. Ative order_status_push, order_trackingno_push e shop_authorization_canceled_push." />
          </CardContent>
        </Card>
      </div>
      <ConnectedShops />
    </div>
  );
}
