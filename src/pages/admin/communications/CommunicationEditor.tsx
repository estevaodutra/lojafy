import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ArrowLeft, Braces, Clock, Copy, Mail, Play, RefreshCw, Save, Send, Webhook, Zap } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import {
  db, describeDays, nowInSaoPaulo, SECTIONS, WEEKDAYS,
  type Catalog, type Communication, type EmailTemplate,
} from './types';

interface Props {
  communication: Communication | null;
  catalog: Catalog | null;
  onClose: () => void;
  onSaved: () => void;
}

const AUDIENCE_LABEL: Record<string, string> = Object.fromEntries(SECTIONS.map((x) => [x.audience, x.title]));

function renderPreview(template: string, vars: Record<string, unknown>) {
  return template
    .replace(/\{\{\{\s*([a-zA-Z0-9_]+)\s*\}\}\}/g, (_, k) => (k in vars ? String(vars[k] ?? '') : `{{{${k}}}}`))
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) => (k in vars ? String(vars[k] ?? '') : `{{${k}}}`));
}

export function CommunicationEditor({ communication, catalog, onClose, onSaved }: Props) {
  const [draft, setDraft] = useState<Communication | null>(null);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [tplDraft, setTplDraft] = useState<EmailTemplate | null>(null);
  const [fixedText, setFixedText] = useState('');
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [payloadNote, setPayloadNote] = useState<string | null>(null);
  const [loadingPayload, setLoadingPayload] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testTo, setTestTo] = useState('');
  const [testing, setTesting] = useState<'email' | 'webhook' | 'run' | null>(null);
  const [webhookResult, setWebhookResult] = useState<string | null>(null);
  const [tab, setTab] = useState('origem');
  const htmlRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!communication) return;
    setDraft(JSON.parse(JSON.stringify(communication)));
    setFixedText((communication.channels?.email?.fixed ?? []).join(', '));
    db.from('email_templates').select('*').order('name').then(({ data }: { data: EmailTemplate[] | null }) => {
      setTemplates(data ?? []);
    });
  }, [communication]);

  // Trocar de comunicação (não recarregar a mesma após salvar) volta para a etapa 1
  const commId = communication?.id;
  useEffect(() => {
    setPayload(null);
    setPayloadNote(null);
    setWebhookResult(null);
    setTab('origem');
  }, [commId]);

  const templateSlug = draft?.channels?.email?.template_slug;
  useEffect(() => {
    const t = templates.find((x) => x.slug === templateSlug);
    setTplDraft(t ? { ...t } : null);
  }, [templateSlug, templates]);

  const origins = useMemo(() => {
    if (!catalog || !draft) return [];
    const list = draft.origin_type === 'event' ? catalog.events : catalog.schedules;
    return list.filter((o) => o.audience === draft.audience);
  }, [catalog, draft]);

  const originInfo = origins.find((o) => o.key === draft?.origin_key);
  const vars = useMemo(() => (payload?.vars ?? {}) as Record<string, unknown>, [payload]);
  const varNames = useMemo(() => {
    const fromPayload = Object.keys(vars);
    return [...new Set([...(tplDraft?.variables ?? []), ...fromPayload])];
  }, [vars, tplDraft]);

  if (!draft) return null;

  const setEmail = (patch: Partial<NonNullable<Communication['channels']['email']>>) =>
    setDraft({ ...draft, channels: { ...draft.channels, email: { ...draft.channels.email, ...patch } } });
  const setWebhook = (patch: Partial<NonNullable<Communication['channels']['webhook']>>) =>
    setDraft({ ...draft, channels: { ...draft.channels, webhook: { ...draft.channels.webhook, ...patch } } });

  const loadPayload = async () => {
    if (communication && (draft.origin_key !== communication.origin_key || draft.origin_type !== communication.origin_type)) {
      toast.info('Salve a nova origem para montar o payload dela.');
      return;
    }
    setLoadingPayload(true);
    const { data, error } = await supabase.functions.invoke('communication-admin', {
      body: { action: 'preview', communication_id: draft.id },
    });
    setLoadingPayload(false);
    if (error || !data?.success) {
      toast.error('Não foi possível montar o payload: ' + (data?.error || error?.message));
      return;
    }
    setPayload(data.payload);
    setPayloadNote(data.note ?? (data.recipients != null ? `Hoje esta origem geraria ${data.recipients} envio(s).` : null));
  };

  const insertVariable = (v: string) => {
    if (!tplDraft) return;
    const token = `{{${v}}}`;
    const el = htmlRef.current;
    const start = el?.selectionStart ?? tplDraft.html.length;
    const end = el?.selectionEnd ?? tplDraft.html.length;
    setTplDraft({ ...tplDraft, html: tplDraft.html.slice(0, start) + token + tplDraft.html.slice(end) });
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const save = async () => {
    setSaving(true);
    const { data: auth } = await supabase.auth.getUser();
    const fixed = fixedText.split(/[,;\s]+/).map((e) => e.trim()).filter((e) => e.includes('@'));

    // Agendamento cujo horário de hoje já passou: começa amanhã (não dispara na hora de salvar)
    let lastRunOn = draft.last_run_on;
    const changedSchedule = draft.origin_type === 'schedule' && (
      !communication?.enabled && draft.enabled
      || communication?.schedule_time !== draft.schedule_time
    );
    if (changedSchedule) {
      const now = nowInSaoPaulo();
      lastRunOn = now.time >= draft.schedule_time ? now.date : null;
    }

    const { error } = await db.from('communications').update({
      name: draft.name,
      description: draft.description,
      origin_type: draft.origin_type,
      origin_key: draft.origin_key,
      schedule_time: draft.schedule_time,
      schedule_days: draft.schedule_days,
      last_run_on: lastRunOn,
      channels: { ...draft.channels, email: { ...draft.channels.email, fixed } },
      enabled: draft.enabled,
      updated_at: new Date().toISOString(),
      updated_by: auth?.user?.id ?? null,
    }).eq('id', draft.id);

    let tplError = null;
    if (!error && tplDraft) {
      const original = templates.find((t) => t.slug === tplDraft.slug);
      if (original && (original.subject !== tplDraft.subject || original.html !== tplDraft.html)) {
        const res = await db.from('email_templates').update({
          subject: tplDraft.subject,
          html: tplDraft.html,
          variables: varNames,
          updated_at: new Date().toISOString(),
          updated_by: auth?.user?.id ?? null,
        }).eq('slug', tplDraft.slug);
        tplError = res.error;
      }
    }
    setSaving(false);
    if (error || tplError) {
      toast.error('Erro ao salvar: ' + (error ?? tplError).message);
      return;
    }
    toast.success('Comunicação salva');
    onSaved();
  };

  const testEmail = async () => {
    if (!testTo.includes('@')) {
      toast.error('Informe um e-mail para o teste');
      return;
    }
    setTesting('email');
    const { data, error } = await supabase.functions.invoke('communication-admin', {
      body: {
        action: 'test', channel: 'email', communication_id: draft.id, to: testTo,
        template_slug: tplDraft?.slug, subject: tplDraft?.subject, html: tplDraft?.html,
      },
    });
    setTesting(null);
    if (error || !data?.success) {
      toast.error('Falha no teste: ' + (data?.error || error?.message));
      return;
    }
    toast.success(`E-mail de teste enviado para ${testTo}`);
  };

  const testWebhook = async () => {
    setTesting('webhook');
    setWebhookResult(null);
    const { data, error } = await supabase.functions.invoke('communication-admin', {
      body: {
        action: 'test', channel: 'webhook', communication_id: draft.id,
        url: draft.channels.webhook?.url, secret: draft.channels.webhook?.secret,
      },
    });
    setTesting(null);
    if (error) {
      toast.error('Falha no teste: ' + error.message);
      return;
    }
    setWebhookResult(`HTTP ${data?.status ?? '-'}${data?.error ? ` — ${data.error}` : ''}${data?.response ? `\n${data.response}` : ''}`);
    if (data?.success) toast.success('Webhook respondeu com sucesso');
    else toast.error('Webhook não respondeu 2xx');
  };

  const runNow = async () => {
    if (!confirm('Executar agora? Envia de verdade para todos os destinatários desta origem.')) return;
    setTesting('run');
    const { data, error } = await supabase.functions.invoke('communication-admin', {
      body: { action: 'run_now', communication_id: draft.id },
    });
    setTesting(null);
    if (error || !data?.success) {
      toast.error('Falha: ' + (data?.error || error?.message));
      return;
    }
    toast.success(`${data.dispatched} envio(s) disparado(s)`);
  };

  const copyPayload = () => {
    navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    toast.success('Payload copiado');
  };

  const email = draft.channels.email ?? {};
  const webhook = draft.channels.webhook ?? {};

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b pb-5">
        <div className="min-w-0">
          <button type="button" onClick={onClose} className="mb-2 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-3.5 w-3.5" /> Todas as comunicações
          </button>
          <h1 className="flex flex-wrap items-center gap-2 text-2xl font-bold tracking-tight">
            {draft.name}
            {draft.is_system && <Badge variant="outline" className="text-[10px] font-normal">sistema</Badge>}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">Origem → payload JSON → transmissão. Salve para aplicar.</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
            <Switch checked={draft.enabled} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} />
            {draft.enabled ? 'Ativa' : 'Desligada'}
          </label>
          <Button onClick={save} disabled={saving} className="gap-1.5">
            <Save className="h-4 w-4" /> {saving ? 'Salvando...' : 'Salvar'}
          </Button>
        </div>
      </div>
      {!draft.enabled && (
        <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">Desligada: a origem acontece, mas nada é transmitido.</p>
      )}

        <Tabs className="min-w-0" value={tab} onValueChange={(v) => { setTab(v); if (v === 'payload' && !payload) loadPayload(); }}>
          <TabsList className="grid grid-cols-3 w-full">
            <TabsTrigger value="origem">1. Origem</TabsTrigger>
            <TabsTrigger value="payload">2. Payload</TabsTrigger>
            <TabsTrigger value="transmissao">3. Transmissão</TabsTrigger>
          </TabsList>

          {/* 1. Origem */}
          <TabsContent value="origem" className="pt-2">
            <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <div className="space-y-5">
                <section className="rounded-lg border p-5 space-y-4">
                  <h2 className="text-sm font-semibold">Identificação</h2>
                  <div className="space-y-1.5">
                    <Label>Nome</Label>
                    <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Descrição</Label>
                    <Textarea
                      value={draft.description ?? ''}
                      onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                      className="min-h-[96px]"
                    />
                  </div>
                </section>

                <section className="rounded-lg border p-5 space-y-3">
                  <h2 className="text-sm font-semibold">Resumo</h2>
                  <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2.5 text-sm">
                    <dt className="text-muted-foreground">Público</dt>
                    <dd>{AUDIENCE_LABEL[draft.audience] ?? draft.audience}</dd>
                    <dt className="text-muted-foreground">Origem</dt>
                    <dd className="flex items-center gap-1.5">
                      {draft.origin_type === 'event' ? <Zap className="h-3.5 w-3.5" /> : <Clock className="h-3.5 w-3.5" />}
                      {originInfo?.label ?? draft.origin_key}
                      {draft.origin_type === 'schedule' && ` · ${describeDays(draft.schedule_days)} às ${draft.schedule_time}`}
                    </dd>
                    <dt className="text-muted-foreground">E-mail</dt>
                    <dd className="flex items-center gap-1.5">
                      <span className={`h-2 w-2 rounded-full ${email.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/30'}`} />
                      {email.enabled ? (templates.find((t) => t.slug === email.template_slug)?.name ?? 'Sem template') : 'Desligado'}
                    </dd>
                    <dt className="text-muted-foreground">Webhook</dt>
                    <dd className="flex items-center gap-1.5 min-w-0">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${webhook.enabled && webhook.url ? 'bg-emerald-500' : 'bg-muted-foreground/30'}`} />
                      <span className="truncate">{webhook.enabled ? (webhook.url || 'Sem URL') : 'Desligado'}</span>
                    </dd>
                  </dl>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button variant="outline" size="sm" onClick={() => { setTab('payload'); if (!payload) loadPayload(); }} className="gap-1.5">
                      <Braces className="h-3.5 w-3.5" /> Ver payload
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setTab('transmissao')} className="gap-1.5">
                      <Send className="h-3.5 w-3.5" /> Configurar transmissão
                    </Button>
                  </div>
                </section>
              </div>

              <section className="rounded-lg border p-5 space-y-4">
                <h2 className="text-sm font-semibold">De onde vem</h2>
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>Tipo de origem</Label>
                    <Select
                      value={draft.origin_type}
                      disabled={draft.is_system}
                      onValueChange={(v: 'event' | 'schedule') => setDraft({ ...draft, origin_type: v, origin_key: '' })}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="event">Evento — quando algo acontece</SelectItem>
                        <SelectItem value="schedule">Agendamento — recorrente</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{draft.origin_type === 'event' ? 'Evento' : 'Fonte dos dados'}</Label>
                    <Select
                      value={draft.origin_key}
                      disabled={draft.is_system}
                      onValueChange={(v) => { setDraft({ ...draft, origin_key: v }); setPayload(null); }}
                    >
                      <SelectTrigger><SelectValue placeholder="Escolha" /></SelectTrigger>
                      <SelectContent>
                        {origins.map((o) => <SelectItem key={o.key} value={o.key}>{o.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                {originInfo && (
                  <div className="rounded-lg bg-muted/40 p-4 text-sm flex items-start gap-2.5">
                    {draft.origin_type === 'event' ? <Zap className="h-4 w-4 mt-0.5 shrink-0" /> : <Clock className="h-4 w-4 mt-0.5 shrink-0" />}
                    <div className="space-y-1 min-w-0">
                      <p>{originInfo.description}</p>
                      <code className="text-xs text-muted-foreground break-all">{originInfo.key}</code>
                    </div>
                  </div>
                )}
                {draft.is_system && (
                  <p className="text-xs text-muted-foreground">
                    Comunicação de sistema: a origem é fixa porque está ligada à esteira de pedidos. Canais, template e ativação podem ser alterados.
                  </p>
                )}

            {draft.origin_type === 'schedule' && (
              <div className="rounded-lg border bg-muted/20 p-4 space-y-3">
                <div className="flex flex-wrap items-end gap-4">
                  <div className="space-y-1.5">
                    <Label>Horário (Brasília)</Label>
                    <Input
                      type="time"
                      value={draft.schedule_time}
                      onChange={(e) => setDraft({ ...draft, schedule_time: e.target.value })}
                      className="w-32"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Dias</Label>
                    <div className="flex gap-1">
                      {WEEKDAYS.map((d, i) => {
                        const on = draft.schedule_days.includes(i);
                        return (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setDraft({
                              ...draft,
                              schedule_days: on ? draft.schedule_days.filter((x) => x !== i) : [...draft.schedule_days, i],
                            })}
                            className={`h-9 w-11 rounded-md border text-xs font-medium ${on ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
                          >
                            {d}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <Button variant="outline" onClick={runNow} disabled={testing === 'run' || !communication?.enabled} className="gap-1.5">
                    <Play className="h-4 w-4" /> {testing === 'run' ? 'Executando...' : 'Executar agora'}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Um envio por destinatário que se encaixa na origem. Última execução: {draft.last_run_on ?? 'nunca'}.
                  {!communication?.enabled && ' Ative e salve para poder executar.'}
                </p>
              </div>
            )}
              </section>
            </div>
          </TabsContent>

          {/* 2. Payload */}
          <TabsContent value="payload" className="space-y-3 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-muted-foreground">
                JSON montado com o dado real mais recente. É exatamente o que vai no corpo do webhook; os campos de <code>vars</code> são os usados no e-mail.
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={loadPayload} disabled={loadingPayload} className="gap-1.5">
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingPayload ? 'animate-spin' : ''}`} /> Recarregar
                </Button>
                <Button variant="outline" size="sm" onClick={copyPayload} disabled={!payload} className="gap-1.5">
                  <Copy className="h-3.5 w-3.5" /> Copiar
                </Button>
              </div>
            </div>
            {payloadNote && <p className="text-xs rounded-md bg-amber-50 text-amber-800 px-3 py-2">{payloadNote}</p>}
            <pre className="rounded-lg border bg-muted/40 p-4 text-xs leading-relaxed whitespace-pre-wrap break-all overflow-y-auto min-h-[320px] max-h-[calc(100vh-320px)]">
              {loadingPayload ? 'Montando payload...' : payload ? JSON.stringify(payload, null, 2) : 'Clique em Recarregar.'}
            </pre>
          </TabsContent>

          {/* 3. Transmissão */}
          <TabsContent value="transmissao" className="space-y-4 pt-2">
            {/* E-mail */}
            <div className="rounded-lg border p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-medium"><Mail className="h-4 w-4" /> E-mail</div>
                <Switch checked={!!email.enabled} onCheckedChange={(v) => setEmail({ enabled: v })} />
              </div>
              {email.enabled && (
                <>
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label>Template</Label>
                      <Select value={email.template_slug ?? ''} onValueChange={(v) => setEmail({ template_slug: v })}>
                        <SelectTrigger><SelectValue placeholder="Escolha um template" /></SelectTrigger>
                        <SelectContent>
                          {templates.map((t) => <SelectItem key={t.slug} value={t.slug}>{t.name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5">
                      <Label>Para quem</Label>
                      <Select value={email.recipients ?? 'audience'} onValueChange={(v: 'audience' | 'fixed' | 'both') => setEmail({ recipients: v })}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="audience">
                            {draft.audience === 'admin' ? 'E-mails de alerta (Configurações)' : 'O destinatário do evento'}
                          </SelectItem>
                          <SelectItem value="fixed">Somente e-mails fixos</SelectItem>
                          <SelectItem value="both">Destinatário + e-mails fixos</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {(email.recipients === 'fixed' || email.recipients === 'both') && (
                    <div className="space-y-1.5">
                      <Label>E-mails fixos</Label>
                      <Input value={fixedText} onChange={(e) => setFixedText(e.target.value)} placeholder="operacao@lojafy.app, outro@lojafy.app" />
                    </div>
                  )}

                  {tplDraft && (
                    <div className="grid gap-4 xl:grid-cols-2">
                      <div className="space-y-3">
                        <div className="space-y-1.5">
                          <Label>Assunto</Label>
                          <Input value={tplDraft.subject} onChange={(e) => setTplDraft({ ...tplDraft, subject: e.target.value })} />
                        </div>
                        <div className="space-y-1.5">
                          <Label>Variáveis (clique para inserir)</Label>
                          <div className="flex flex-wrap gap-1.5">
                            {varNames.map((v) => (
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
                          {!payload && (
                            <button type="button" className="text-xs text-primary underline" onClick={loadPayload}>
                              Carregar variáveis do payload
                            </button>
                          )}
                        </div>
                        <div className="space-y-1.5">
                          <Label>HTML</Label>
                          <Textarea
                            ref={htmlRef}
                            value={tplDraft.html}
                            onChange={(e) => setTplDraft({ ...tplDraft, html: e.target.value })}
                            className="font-mono text-xs min-h-[380px]"
                            spellCheck={false}
                          />
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Input placeholder="email@teste.com" value={testTo} onChange={(e) => setTestTo(e.target.value)} className="w-56" />
                          <Button variant="outline" onClick={testEmail} disabled={testing === 'email'} className="gap-1.5">
                            <Send className="h-4 w-4" /> {testing === 'email' ? 'Enviando...' : 'Enviar teste'}
                          </Button>
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <Label>Pré-visualização</Label>
                        <p className="text-xs text-muted-foreground truncate">Assunto: {renderPreview(tplDraft.subject, vars)}</p>
                        <iframe
                          title="Pré-visualização do e-mail"
                          srcDoc={renderPreview(tplDraft.html, vars)}
                          sandbox=""
                          className="w-full h-[560px] rounded-md border bg-white"
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Webhook */}
            <div className="rounded-lg border p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-medium">
                  <Webhook className="h-4 w-4" /> Webhook <span className="text-xs font-normal text-muted-foreground">(n8n → WhatsApp, grupos, CRM)</span>
                </div>
                <Switch checked={!!webhook.enabled} onCheckedChange={(v) => setWebhook({ enabled: v })} />
              </div>
              {webhook.enabled && (
                <>
                  <div className="grid gap-4 md:grid-cols-[1fr_260px]">
                    <div className="space-y-1.5">
                      <Label>URL</Label>
                      <Input value={webhook.url ?? ''} onChange={(e) => setWebhook({ url: e.target.value })} placeholder="https://n8n.seudominio/webhook/..." />
                    </div>
                    <div className="space-y-1.5">
                      <Label>Segredo (opcional)</Label>
                      <Input type="password" value={webhook.secret ?? ''} onChange={(e) => setWebhook({ secret: e.target.value })} placeholder="assina o corpo (HMAC)" />
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground flex items-start gap-1.5">
                    <Braces className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                    POST com o payload da etapa 2. Cabeçalhos: <code>X-Lojafy-Event</code>, <code>X-Lojafy-Communication</code> e, com segredo,
                    <code>X-Lojafy-Signature: sha256=…</code>. Falhou? Nova tentativa em 1, 5, 15, 60 e 180 min.
                  </p>
                  <div className="flex flex-wrap items-start gap-2">
                    <Button variant="outline" onClick={testWebhook} disabled={testing === 'webhook' || !webhook.url} className="gap-1.5">
                      <Send className="h-4 w-4" /> {testing === 'webhook' ? 'Enviando...' : 'Enviar payload de teste'}
                    </Button>
                    {webhookResult && (
                      <pre className="flex-1 min-w-[240px] rounded-md border bg-muted/40 p-2 text-xs whitespace-pre-wrap break-all max-h-40 overflow-auto">{webhookResult}</pre>
                    )}
                  </div>
                </>
              )}
            </div>
          </TabsContent>
        </Tabs>

        <div className="flex justify-end gap-2 border-t pt-4">
          <Button variant="outline" onClick={onClose}>Voltar</Button>
          <Button onClick={save} disabled={saving} className="gap-1.5">
            <Save className="h-4 w-4" /> {saving ? 'Salvando...' : 'Salvar'}
          </Button>
        </div>
    </div>
  );
}
