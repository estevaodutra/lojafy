import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { toast } from 'sonner';
import { ArrowLeft, Mail, RefreshCw, Save, Send, CheckCircle2, AlertTriangle, RotateCcw } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

// Tabelas novas ainda não presentes em src/integrations/supabase/types.ts (regenerar tipos)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

interface EmailTemplate {
  slug: string;
  name: string;
  description: string | null;
  audience: string;
  subject: string;
  html: string;
  variables: string[];
  enabled: boolean;
  updated_at: string;
}

interface EmailSettings {
  enabled: boolean;
  sender_name: string;
  reply_to: string | null;
  admin_alert_emails: string[];
}

interface OutboxRow {
  id: string;
  template_slug: string | null;
  to_email: string;
  subject: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

interface MlEventRow {
  id: string;
  topic: string | null;
  resource: string | null;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  next_retry_at: string | null;
}

const AUDIENCE_LABEL: Record<string, string> = {
  reseller: 'Parceiro',
  supplier: 'Fornecedor',
  customer: 'Cliente',
  admin: 'Interno',
};

const STATUS_BADGE: Record<string, string> = {
  sent: 'bg-emerald-100 text-emerald-800',
  processed: 'bg-emerald-100 text-emerald-800',
  pending: 'bg-slate-100 text-slate-700',
  received: 'bg-slate-100 text-slate-700',
  sending: 'bg-blue-100 text-blue-800',
  processing: 'bg-blue-100 text-blue-800',
  retry: 'bg-amber-100 text-amber-800',
  ignored: 'bg-zinc-100 text-zinc-600',
  skipped: 'bg-zinc-100 text-zinc-600',
  failed: 'bg-red-100 text-red-800',
};

function renderPreview(template: string, vars: Record<string, string>) {
  return template
    .replace(/\{\{\{\s*([a-zA-Z0-9_]+)\s*\}\}\}/g, (_, k) => vars[k] ?? `{{{${k}}}}`)
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`);
}

const formatDate = (iso: string | null) =>
  iso ? format(new Date(iso), "dd/MM/yy HH:mm", { locale: ptBR }) : '-';

export default function EmailTemplates() {
  const navigate = useNavigate();
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [draft, setDraft] = useState<EmailTemplate | null>(null);
  const [settings, setSettings] = useState<EmailSettings | null>(null);
  const [alertEmailsText, setAlertEmailsText] = useState('');
  const [outbox, setOutbox] = useState<OutboxRow[]>([]);
  const [mlEvents, setMlEvents] = useState<MlEventRow[]>([]);
  const [gmailStatus, setGmailStatus] = useState<{ configured: boolean; sender: string | null } | null>(null);
  const [sampleVars, setSampleVars] = useState<Record<string, string>>({});
  const [testTo, setTestTo] = useState('');
  const [saving, setSaving] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const htmlRef = useRef<HTMLTextAreaElement>(null);

  const loadTemplates = async () => {
    const { data, error } = await db.from('email_templates').select('*').order('slug');
    if (error) {
      toast.error('Erro ao carregar templates: ' + error.message);
      return;
    }
    setTemplates(data ?? []);
    if (!selectedSlug && data?.length) setSelectedSlug(data[0].slug);
  };

  const loadSettings = async () => {
    const { data } = await db.from('email_settings').select('*').eq('id', 1).maybeSingle();
    if (data) {
      setSettings(data);
      setAlertEmailsText((data.admin_alert_emails ?? []).join(', '));
    }
  };

  const loadOutbox = async () => {
    const { data } = await db
      .from('email_outbox')
      .select('id, template_slug, to_email, subject, status, attempts, last_error, created_at, sent_at')
      .order('created_at', { ascending: false })
      .limit(100);
    setOutbox(data ?? []);
  };

  const loadMlEvents = async () => {
    const { data } = await db
      .from('ml_webhook_events')
      .select('id, topic, resource, status, attempts, last_error, created_at, next_retry_at')
      .in('status', ['failed', 'retry', 'processing', 'received'])
      .order('created_at', { ascending: false })
      .limit(100);
    setMlEvents(data ?? []);
  };

  const loadStatus = async () => {
    const { data } = await supabase.functions.invoke('email-admin', { body: { action: 'status' } });
    if (data?.success) {
      setGmailStatus({ configured: !!data.gmail_configured, sender: data.sender_email });
      setSampleVars(data.sample_vars ?? {});
    }
  };

  useEffect(() => {
    loadTemplates();
    loadSettings();
    loadOutbox();
    loadMlEvents();
    loadStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const tpl = templates.find((t) => t.slug === selectedSlug) ?? null;
    setDraft(tpl ? { ...tpl } : null);
  }, [selectedSlug, templates]);

  const previewHtml = useMemo(() => (draft ? renderPreview(draft.html, sampleVars) : ''), [draft, sampleVars]);
  const previewSubject = useMemo(() => (draft ? renderPreview(draft.subject, sampleVars) : ''), [draft, sampleVars]);

  const insertVariable = (v: string) => {
    if (!draft) return;
    const token = `{{${v}}}`;
    const el = htmlRef.current;
    if (!el) {
      setDraft({ ...draft, html: draft.html + token });
      return;
    }
    const start = el.selectionStart ?? draft.html.length;
    const end = el.selectionEnd ?? draft.html.length;
    const html = draft.html.slice(0, start) + token + draft.html.slice(end);
    setDraft({ ...draft, html });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const saveTemplate = async () => {
    if (!draft) return;
    setSaving(true);
    const { data: auth } = await supabase.auth.getUser();
    const { error } = await db
      .from('email_templates')
      .update({
        name: draft.name,
        subject: draft.subject,
        html: draft.html,
        enabled: draft.enabled,
        updated_at: new Date().toISOString(),
        updated_by: auth?.user?.id ?? null,
      })
      .eq('slug', draft.slug);
    setSaving(false);
    if (error) {
      toast.error('Erro ao salvar: ' + error.message);
      return;
    }
    toast.success('Template salvo');
    loadTemplates();
  };

  const sendTest = async () => {
    if (!draft || !testTo.includes('@')) {
      toast.error('Informe um e-mail válido para o teste');
      return;
    }
    setSendingTest(true);
    const { data, error } = await supabase.functions.invoke('email-admin', {
      body: { action: 'send_test', slug: draft.slug, to: testTo, subject: draft.subject, html: draft.html },
    });
    setSendingTest(false);
    if (error || !data?.success) {
      toast.error('Falha no envio de teste: ' + (data?.error || error?.message));
      return;
    }
    toast.success(`E-mail de teste enviado para ${testTo}`);
  };

  const saveSettings = async () => {
    if (!settings) return;
    const emails = alertEmailsText
      .split(/[,;\s]+/)
      .map((e) => e.trim())
      .filter((e) => e.includes('@'));
    const { data: auth } = await supabase.auth.getUser();
    const { error } = await db
      .from('email_settings')
      .update({
        enabled: settings.enabled,
        sender_name: settings.sender_name,
        reply_to: settings.reply_to || null,
        admin_alert_emails: emails,
        updated_at: new Date().toISOString(),
        updated_by: auth?.user?.id ?? null,
      })
      .eq('id', 1);
    if (error) {
      toast.error('Erro ao salvar configurações: ' + error.message);
      return;
    }
    toast.success('Configurações salvas');
    loadSettings();
  };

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
    const { data, error } = await supabase.functions.invoke('ml-order-webhook', {
      body: { action: 'process_event', event_id: id },
    });
    if (error) {
      toast.error('Falha ao reprocessar: ' + error.message);
      return;
    }
    toast.success(data?.success === false ? `Reprocessado com erro: ${data?.error}` : 'Evento reprocessado');
    loadMlEvents();
  };

  return (
    <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-6">
      <div className="flex items-start justify-between gap-4 border-b pb-5">
        <div className="flex items-start gap-3">
          <Button variant="ghost" size="icon" onClick={() => navigate('/super-admin/recursos')}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
              <Mail className="h-6 w-6" /> E-mails transacionais
            </h1>
            <p className="text-muted-foreground text-sm mt-1">
              Templates enviados automaticamente pela esteira de pedidos (venda ML, lembretes, pagamento, cancelamento) e alertas internos.
            </p>
          </div>
        </div>
        {gmailStatus && (
          gmailStatus.configured ? (
            <Badge className="bg-emerald-100 text-emerald-800 gap-1">
              <CheckCircle2 className="h-3.5 w-3.5" /> Gmail conectado {gmailStatus.sender ? `(${gmailStatus.sender})` : ''}
            </Badge>
          ) : (
            <Badge className="bg-red-100 text-red-800 gap-1">
              <AlertTriangle className="h-3.5 w-3.5" /> Gmail não configurado nas Edge Functions
            </Badge>
          )
        )}
      </div>

      <Tabs defaultValue="templates">
        <TabsList>
          <TabsTrigger value="templates">Templates</TabsTrigger>
          <TabsTrigger value="settings">Configurações</TabsTrigger>
          <TabsTrigger value="outbox">Histórico de envios</TabsTrigger>
          <TabsTrigger value="ml-events">Eventos ML com falha</TabsTrigger>
        </TabsList>

        <TabsContent value="templates" className="mt-4">
          <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-4">
            <Card>
              <CardContent className="p-2 space-y-1">
                {templates.map((t) => (
                  <button
                    key={t.slug}
                    onClick={() => setSelectedSlug(t.slug)}
                    className={`w-full text-left rounded-md px-3 py-2 text-sm transition-colors ${
                      t.slug === selectedSlug ? 'bg-primary/10 text-primary' : 'hover:bg-muted'
                    }`}
                  >
                    <div className="font-medium flex items-center justify-between gap-2">
                      <span className="truncate">{t.name}</span>
                      {!t.enabled && <Badge variant="outline" className="text-[10px]">off</Badge>}
                    </div>
                    <div className="text-xs text-muted-foreground">{AUDIENCE_LABEL[t.audience] ?? t.audience}</div>
                  </button>
                ))}
              </CardContent>
            </Card>

            {draft && (
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <Card>
                  <CardHeader className="pb-3">
                    <div className="flex items-center justify-between gap-3">
                      <CardTitle className="text-base">{draft.name}</CardTitle>
                      <div className="flex items-center gap-2 text-sm">
                        <Label htmlFor="tpl-enabled">Ativo</Label>
                        <Switch
                          id="tpl-enabled"
                          checked={draft.enabled}
                          onCheckedChange={(v) => setDraft({ ...draft, enabled: v })}
                        />
                      </div>
                    </div>
                    {draft.description && <CardDescription>{draft.description}</CardDescription>}
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="space-y-1.5">
                      <Label>Assunto</Label>
                      <Input value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} />
                    </div>
                    <div className="space-y-1.5">
                      <Label>Variáveis (clique para inserir)</Label>
                      <div className="flex flex-wrap gap-1.5">
                        {draft.variables.map((v) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => insertVariable(v)}
                            className="rounded border bg-muted/50 px-2 py-0.5 font-mono text-xs hover:bg-muted"
                          >
                            {`{{${v}}}`}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label>HTML</Label>
                      <Textarea
                        ref={htmlRef}
                        value={draft.html}
                        onChange={(e) => setDraft({ ...draft, html: e.target.value })}
                        className="font-mono text-xs min-h-[360px]"
                        spellCheck={false}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button onClick={saveTemplate} disabled={saving} className="gap-1.5">
                        <Save className="h-4 w-4" /> {saving ? 'Salvando...' : 'Salvar'}
                      </Button>
                      <Input
                        placeholder="email@teste.com"
                        value={testTo}
                        onChange={(e) => setTestTo(e.target.value)}
                        className="w-56"
                      />
                      <Button variant="outline" onClick={sendTest} disabled={sendingTest} className="gap-1.5">
                        <Send className="h-4 w-4" /> {sendingTest ? 'Enviando...' : 'Enviar teste'}
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base">Pré-visualização</CardTitle>
                    <CardDescription className="truncate">Assunto: {previewSubject}</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <iframe
                      title="Pré-visualização do e-mail"
                      srcDoc={previewHtml}
                      sandbox=""
                      className="w-full h-[620px] rounded-md border bg-white"
                    />
                  </CardContent>
                </Card>
              </div>
            )}
          </div>
        </TabsContent>

        <TabsContent value="settings" className="mt-4">
          {settings && (
            <Card className="max-w-2xl">
              <CardContent className="p-6 space-y-5">
                <div className="flex items-center justify-between">
                  <div>
                    <Label>Envio de e-mails ativo</Label>
                    <p className="text-xs text-muted-foreground">Desligado: nenhum e-mail transacional é enfileirado.</p>
                  </div>
                  <Switch checked={settings.enabled} onCheckedChange={(v) => setSettings({ ...settings, enabled: v })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Nome do remetente</Label>
                  <Input value={settings.sender_name} onChange={(e) => setSettings({ ...settings, sender_name: e.target.value })} />
                  <p className="text-xs text-muted-foreground">
                    O endereço de envio é a conta Gmail configurada nas Edge Functions{gmailStatus?.sender ? ` (${gmailStatus.sender})` : ''}.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label>Responder para (opcional)</Label>
                  <Input
                    value={settings.reply_to ?? ''}
                    onChange={(e) => setSettings({ ...settings, reply_to: e.target.value })}
                    placeholder="suporte@lojafy.app"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>E-mails que recebem alertas internos</Label>
                  <Textarea
                    value={alertEmailsText}
                    onChange={(e) => setAlertEmailsText(e.target.value)}
                    placeholder="operacao@lojafy.app, financeiro@lojafy.app"
                    className="min-h-[80px]"
                  />
                  <p className="text-xs text-muted-foreground">
                    Pendências, falhas de PIX, pagamentos convertidos em crédito, cancelamentos após envio e eventos do ML que falharam.
                  </p>
                </div>
                <Button onClick={saveSettings} className="gap-1.5">
                  <Save className="h-4 w-4" /> Salvar configurações
                </Button>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="outbox" className="mt-4">
          <Card>
            <CardContent className="p-0">
              <div className="flex justify-end p-3">
                <Button variant="outline" size="sm" onClick={loadOutbox} className="gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5" /> Atualizar
                </Button>
              </div>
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
                      <TableCell className="text-xs text-red-700 max-w-[260px] truncate" title={m.last_error ?? ''}>
                        {m.last_error ?? ''}
                      </TableCell>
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
                      <TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-8">
                        Nenhum e-mail enviado ainda.
                      </TableCell>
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
                <p className="text-sm text-muted-foreground">
                  Notificações do Mercado Livre que falharam ou aguardam nova tentativa automática.
                </p>
                <Button variant="outline" size="sm" onClick={loadMlEvents} className="gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5" /> Atualizar
                </Button>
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
                      <TableCell className="text-xs text-red-700 max-w-[300px] truncate" title={ev.last_error ?? ''}>
                        {ev.last_error ?? ''}
                      </TableCell>
                      <TableCell>
                        <Button variant="ghost" size="sm" onClick={() => reprocessEvent(ev.id)} className="gap-1">
                          <RotateCcw className="h-3.5 w-3.5" /> Reprocessar
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {mlEvents.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-8">
                        Nenhum evento com falha. 🎉
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
