import { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { toast } from 'sonner';
import { Braces, RefreshCw, RotateCcw } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { db } from './types';

const STATUS_BADGE: Record<string, string> = {
  sent: 'bg-emerald-100 text-emerald-800',
  processed: 'bg-emerald-100 text-emerald-800',
  queued: 'bg-blue-100 text-blue-800',
  pending: 'bg-slate-100 text-slate-700',
  received: 'bg-slate-100 text-slate-700',
  sending: 'bg-blue-100 text-blue-800',
  processing: 'bg-blue-100 text-blue-800',
  retry: 'bg-amber-100 text-amber-800',
  ignored: 'bg-zinc-100 text-zinc-600',
  skipped: 'bg-zinc-100 text-zinc-600',
  none: 'bg-transparent text-muted-foreground border',
  failed: 'bg-red-100 text-red-800',
};

const ORIGIN_LABEL: Record<string, string> = {
  event: 'evento', schedule: 'agendado', test: 'teste', manual: 'manual',
};

const formatDate = (iso: string | null) => (iso ? format(new Date(iso), 'dd/MM/yy HH:mm', { locale: ptBR }) : '-');

interface DispatchRow {
  id: string;
  communication_slug: string | null;
  origin: string;
  origin_key: string;
  recipient: { name?: string; emails?: string[]; phone?: string | null } | null;
  payload: unknown;
  email_status: string;
  email_detail: string | null;
  webhook_status: string;
  webhook_attempts: number;
  webhook_response_code: number | null;
  webhook_response: string | null;
  webhook_error: string | null;
  created_at: string;
}

interface OutboxRow {
  id: string;
  to_email: string;
  subject: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
}

interface MlEventRow {
  id: string;
  topic: string | null;
  resource: string | null;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
}

export function CommunicationHistory({ names }: { names: Record<string, string> }) {
  const [dispatches, setDispatches] = useState<DispatchRow[]>([]);
  const [outbox, setOutbox] = useState<OutboxRow[]>([]);
  const [mlEvents, setMlEvents] = useState<MlEventRow[]>([]);
  const [viewing, setViewing] = useState<DispatchRow | null>(null);

  const loadDispatches = async () => {
    const { data } = await db.from('communication_dispatches').select('*').order('created_at', { ascending: false }).limit(150);
    setDispatches(data ?? []);
  };
  const loadOutbox = async () => {
    const { data } = await db.from('email_outbox')
      .select('id, to_email, subject, status, attempts, last_error, created_at')
      .order('created_at', { ascending: false }).limit(100);
    setOutbox(data ?? []);
  };
  const loadMlEvents = async () => {
    const { data } = await db.from('ml_webhook_events')
      .select('id, topic, resource, status, attempts, last_error, created_at')
      .in('status', ['failed', 'retry', 'processing', 'received'])
      .order('created_at', { ascending: false }).limit(100);
    setMlEvents(data ?? []);
  };

  useEffect(() => {
    loadDispatches();
    loadOutbox();
    loadMlEvents();
  }, []);

  const retryEmail = async (id: string) => {
    const { data, error } = await supabase.functions.invoke('email-admin', { body: { action: 'retry', id } });
    if (error || !data?.success) {
      toast.error('Falha ao reenviar: ' + (data?.error || error?.message));
      return;
    }
    toast.success('E-mail recolocado na fila');
    loadOutbox();
  };

  const reprocessEvent = async (id: string) => {
    const { data, error } = await supabase.functions.invoke('ml-order-webhook', { body: { action: 'process_event', event_id: id } });
    if (error) {
      toast.error('Falha ao reprocessar: ' + error.message);
      return;
    }
    toast.success(data?.success === false ? `Reprocessado com erro: ${data?.error}` : 'Evento reprocessado');
    loadMlEvents();
  };

  const refreshButton = (fn: () => void) => (
    <Button variant="outline" size="sm" onClick={fn} className="gap-1.5">
      <RefreshCw className="h-3.5 w-3.5" /> Atualizar
    </Button>
  );

  return (
    <>
      <Tabs defaultValue="dispatches">
        <TabsList>
          <TabsTrigger value="dispatches">Comunicações</TabsTrigger>
          <TabsTrigger value="emails">E-mails</TabsTrigger>
          <TabsTrigger value="ml-events">Eventos ML com falha</TabsTrigger>
        </TabsList>

        <TabsContent value="dispatches" className="mt-4">
          <Card>
            <CardContent className="p-0">
              <div className="flex items-center justify-between p-3">
                <p className="text-sm text-muted-foreground">Cada linha é um envio, com o payload transmitido.</p>
                {refreshButton(loadDispatches)}
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Data</TableHead>
                    <TableHead>Comunicação</TableHead>
                    <TableHead>Destinatário</TableHead>
                    <TableHead>Origem</TableHead>
                    <TableHead>E-mail</TableHead>
                    <TableHead>Webhook</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {dispatches.map((d) => (
                    <TableRow key={d.id}>
                      <TableCell className="whitespace-nowrap text-xs">{formatDate(d.created_at)}</TableCell>
                      <TableCell className="text-xs">{names[d.communication_slug ?? ''] ?? d.communication_slug}</TableCell>
                      <TableCell className="text-xs max-w-[220px] truncate" title={(d.recipient?.emails ?? []).join(', ')}>
                        {d.recipient?.name ?? '-'}
                      </TableCell>
                      <TableCell className="text-xs">{ORIGIN_LABEL[d.origin] ?? d.origin}</TableCell>
                      <TableCell>
                        <Badge className={STATUS_BADGE[d.email_status] ?? ''} title={d.email_detail ?? ''}>{d.email_status}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge className={STATUS_BADGE[d.webhook_status] ?? ''} title={d.webhook_error ?? ''}>{d.webhook_status}</Badge>
                        {d.webhook_attempts > 1 && <span className="ml-1 text-xs text-muted-foreground">({d.webhook_attempts}x)</span>}
                      </TableCell>
                      <TableCell>
                        <Button variant="ghost" size="sm" onClick={() => setViewing(d)} className="gap-1">
                          <Braces className="h-3.5 w-3.5" /> Payload
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {dispatches.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-8">Nenhum envio ainda.</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="emails" className="mt-4">
          <Card>
            <CardContent className="p-0">
              <div className="flex justify-end p-3">{refreshButton(loadOutbox)}</div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Data</TableHead>
                    <TableHead>Destinatário</TableHead>
                    <TableHead>Assunto</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Erro</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {outbox.map((m) => (
                    <TableRow key={m.id}>
                      <TableCell className="whitespace-nowrap text-xs">{formatDate(m.created_at)}</TableCell>
                      <TableCell className="text-xs">{m.to_email}</TableCell>
                      <TableCell className="text-xs max-w-[320px] truncate">{m.subject}</TableCell>
                      <TableCell>
                        <Badge className={STATUS_BADGE[m.status] ?? ''}>{m.status}</Badge>
                        {m.attempts > 1 && <span className="ml-1 text-xs text-muted-foreground">({m.attempts}x)</span>}
                      </TableCell>
                      <TableCell className="text-xs text-red-700 max-w-[260px] truncate" title={m.last_error ?? ''}>{m.last_error ?? ''}</TableCell>
                      <TableCell>
                        {['failed', 'skipped'].includes(m.status) && (
                          <Button variant="ghost" size="sm" onClick={() => retryEmail(m.id)} className="gap-1">
                            <RotateCcw className="h-3.5 w-3.5" /> Reenviar
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                  {outbox.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-8">Nenhum e-mail enviado ainda.</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="ml-events" className="mt-4">
          <Card>
            <CardContent className="p-0">
              <div className="flex items-center justify-between p-3">
                <p className="text-sm text-muted-foreground">Notificações do Mercado Livre que falharam ou aguardam nova tentativa automática.</p>
                {refreshButton(loadMlEvents)}
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Recebido</TableHead>
                    <TableHead>Tópico</TableHead>
                    <TableHead>Recurso</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Erro</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {mlEvents.map((ev) => (
                    <TableRow key={ev.id}>
                      <TableCell className="whitespace-nowrap text-xs">{formatDate(ev.created_at)}</TableCell>
                      <TableCell className="text-xs">{ev.topic}</TableCell>
                      <TableCell className="text-xs font-mono">{ev.resource}</TableCell>
                      <TableCell>
                        <Badge className={STATUS_BADGE[ev.status] ?? ''}>{ev.status}</Badge>
                        <span className="ml-1 text-xs text-muted-foreground">({ev.attempts}x)</span>
                      </TableCell>
                      <TableCell className="text-xs text-red-700 max-w-[300px] truncate" title={ev.last_error ?? ''}>{ev.last_error ?? ''}</TableCell>
                      <TableCell>
                        <Button variant="ghost" size="sm" onClick={() => reprocessEvent(ev.id)} className="gap-1">
                          <RotateCcw className="h-3.5 w-3.5" /> Reprocessar
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {mlEvents.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-8">Nenhum evento com falha. 🎉</TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={!!viewing} onOpenChange={(o) => !o && setViewing(null)}>
        <DialogContent className="w-[95vw] max-w-4xl max-h-[90vh] overflow-y-auto overflow-x-hidden">
          <DialogHeader>
            <DialogTitle>Payload transmitido</DialogTitle>
          </DialogHeader>
          {viewing && (
            <div className="space-y-3">
              {viewing.email_detail && <p className="text-xs text-muted-foreground">E-mail: {viewing.email_detail}</p>}
              {viewing.webhook_status !== 'none' && (
                <p className="text-xs text-muted-foreground">
                  Webhook: {viewing.webhook_status} · HTTP {viewing.webhook_response_code ?? '-'}
                  {viewing.webhook_error ? ` · ${viewing.webhook_error}` : ''}
                </p>
              )}
              <pre className="rounded-lg border bg-muted/40 p-4 text-xs leading-relaxed whitespace-pre-wrap break-all overflow-y-auto max-h-[60vh]">
                {JSON.stringify(viewing.payload, null, 2)}
              </pre>
              {viewing.webhook_response && (
                <>
                  <p className="text-xs font-medium">Resposta do webhook</p>
                  <pre className="rounded-lg border bg-muted/40 p-3 text-xs whitespace-pre-wrap break-all max-h-40 overflow-auto">{viewing.webhook_response}</pre>
                </>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
