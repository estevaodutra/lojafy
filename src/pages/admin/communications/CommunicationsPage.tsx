import { useEffect, useMemo, useState } from 'react';
import { Navigate, NavLink, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import {
  AlertTriangle, CheckCircle2, Clock, Mail, MessagesSquare, Plus, Save, Settings2, Webhook, Zap,
} from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { CommunicationEditor } from './CommunicationEditor';
import { CommunicationHistory } from './CommunicationHistory';
import {
  db, describeDays, nowInSaoPaulo, SECTIONS,
  type Audience, type Catalog, type Communication,
} from './types';

interface EmailSettings {
  enabled: boolean;
  sender_name: string;
  reply_to: string | null;
  admin_alert_emails: string[];
}

const DEFAULT_HTML = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
  <div style="border:1px solid #e5e7eb;padding:24px;border-radius:12px">
    <p>Olá!</p>
    <p>Escreva a mensagem aqui e use as variáveis do payload.</p>
  </div>
</div>`;

function EmailSettingsPanel({ gmail }: { gmail: boolean | null }) {
  const [settings, setSettings] = useState<EmailSettings | null>(null);
  const [alertEmails, setAlertEmails] = useState('');

  const load = async () => {
    const { data } = await db.from('email_settings').select('*').eq('id', 1).maybeSingle();
    if (data) {
      setSettings(data);
      setAlertEmails((data.admin_alert_emails ?? []).join(', '));
    }
  };
  useEffect(() => { load(); }, []);

  const save = async () => {
    if (!settings) return;
    const { data: auth } = await supabase.auth.getUser();
    const { error } = await db.from('email_settings').update({
      enabled: settings.enabled,
      sender_name: settings.sender_name,
      reply_to: settings.reply_to || null,
      admin_alert_emails: alertEmails.split(/[,;\s]+/).map((e) => e.trim()).filter((e) => e.includes('@')),
      updated_at: new Date().toISOString(),
      updated_by: auth?.user?.id ?? null,
    }).eq('id', 1);
    if (error) {
      toast.error('Erro ao salvar: ' + error.message);
      return;
    }
    toast.success('Configurações salvas');
    load();
  };

  if (!settings) return null;
  return (
    <Card>
      <CardContent className="p-6 space-y-5">
        <div>
          <div className="flex items-center gap-2 font-medium"><Mail className="h-4 w-4" /> E-mail</div>
          <p className="text-sm text-muted-foreground mt-1">
            {gmail ? 'Enviado pela conta Gmail configurada nas Edge Functions.' : 'Gmail ainda não configurado nas Edge Functions: os e-mails ficam na fila.'}
          </p>
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <Label>Envio de e-mails ativo</Label>
            <p className="text-xs text-muted-foreground">Desligado: nenhuma comunicação sai por e-mail (webhooks continuam).</p>
          </div>
          <Switch checked={settings.enabled} onCheckedChange={(v) => setSettings({ ...settings, enabled: v })} />
        </div>
        <div className="space-y-1.5">
          <Label>Nome do remetente</Label>
          <Input value={settings.sender_name} onChange={(e) => setSettings({ ...settings, sender_name: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label>Responder para (opcional)</Label>
          <Input value={settings.reply_to ?? ''} onChange={(e) => setSettings({ ...settings, reply_to: e.target.value })} placeholder="suporte@lojafy.app" />
        </div>
        </div>
        <div className="space-y-1.5">
          <Label>E-mails da administração</Label>
          <Textarea
            value={alertEmails}
            onChange={(e) => setAlertEmails(e.target.value)}
            placeholder="operacao@lojafy.app, financeiro@lojafy.app"
            className="min-h-[168px]"
          />
          <p className="text-xs text-muted-foreground">Destinatários das comunicações do público Administração (alertas e resumos).</p>
        </div>
        </div>
        <Button onClick={save} className="gap-1.5"><Save className="h-4 w-4" /> Salvar configurações</Button>
      </CardContent>
    </Card>
  );
}

function CommunicationCard({ comm, catalog, onToggle, onOpen }: {
  comm: Communication;
  catalog: Catalog | null;
  onToggle: (v: boolean) => void;
  onOpen: () => void;
}) {
  const origin = [...(catalog?.events ?? []), ...(catalog?.schedules ?? [])].find((o) => o.key === comm.origin_key);
  const email = comm.channels?.email;
  const webhook = comm.channels?.webhook;
  return (
    <Card className={comm.enabled ? '' : 'opacity-75'}>
      <CardContent className="p-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <button type="button" onClick={onOpen} className="text-left flex-1 min-w-0">
          <div className="font-medium">{comm.name}</div>
          {comm.description && <div className="text-sm text-muted-foreground">{comm.description}</div>}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {comm.origin_type === 'event' ? (
              <Badge variant="outline" className="gap-1"><Zap className="h-3 w-3" /> Evento: {origin?.label ?? comm.origin_key}</Badge>
            ) : (
              <Badge variant="outline" className="gap-1">
                <Clock className="h-3 w-3" /> {origin?.label ?? comm.origin_key} · {describeDays(comm.schedule_days)} às {comm.schedule_time}
              </Badge>
            )}
            <Badge className={email?.enabled ? 'bg-blue-100 text-blue-800 gap-1' : 'bg-muted text-muted-foreground gap-1'}>
              <Mail className="h-3 w-3" /> E-mail {email?.enabled ? '' : 'off'}
            </Badge>
            <Badge className={webhook?.enabled && webhook.url ? 'bg-violet-100 text-violet-800 gap-1' : 'bg-muted text-muted-foreground gap-1'}>
              <Webhook className="h-3 w-3" /> Webhook {webhook?.enabled && webhook.url ? '' : 'off'}
            </Badge>
          </div>
        </button>
        <div className="flex items-center gap-3">
          <Switch checked={comm.enabled} onCheckedChange={onToggle} />
          <Button variant="outline" size="sm" onClick={onOpen} className="gap-1.5">
            <Settings2 className="h-3.5 w-3.5" /> Configurar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function CommunicationSidebar({ title, list, base, onNew }: {
  title: string;
  list: Communication[];
  base: string;
  onNew?: () => void;
}) {
  return (
    <aside className="lg:sticky lg:top-0 lg:self-start space-y-2 lg:border-r lg:pr-5 lg:min-h-[calc(100vh-4rem)]">
      <NavLink to={base} end className="block px-2 text-xs uppercase tracking-wide text-muted-foreground hover:text-foreground">
        {title} · {list.length}
      </NavLink>
      <nav className="flex gap-1 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0">
        {list.map((c) => (
          <NavLink
            key={c.id}
            to={`${base}/${c.id}`}
            className={({ isActive }) => `flex min-w-[200px] items-start gap-2 rounded-md px-2.5 py-2 text-sm transition-colors lg:min-w-0 ${
              isActive ? 'bg-primary/10 text-primary font-medium' : 'hover:bg-muted'
            }`}
          >
            {c.origin_type === 'event'
              ? <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-70" />
              : <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-70" />}
            <span className="flex-1 leading-snug">{c.name}</span>
            <span
              title={c.enabled ? 'Ativa' : 'Desligada'}
              className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${c.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/30'}`}
            />
          </NavLink>
        ))}
      </nav>
      {onNew && (
        <Button variant="outline" size="sm" onClick={onNew} className="w-full gap-1.5">
          <Plus className="h-3.5 w-3.5" /> Nova comunicação
        </Button>
      )}
    </aside>
  );
}

function NewCommunicationDialog({ audience, catalog, open, onOpenChange, onCreated }: {
  audience: Audience;
  catalog: Catalog | null;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onCreated: (c: Communication) => void;
}) {
  const [name, setName] = useState('');
  const [originType, setOriginType] = useState<'event' | 'schedule'>('event');
  const [originKey, setOriginKey] = useState('');
  const [creating, setCreating] = useState(false);

  const options = (originType === 'event' ? catalog?.events : catalog?.schedules)?.filter((o) => o.audience === audience) ?? [];
  useEffect(() => {
    if (open) { setName(''); setOriginType('event'); setOriginKey(''); }
  }, [open]);

  const create = async () => {
    if (!name.trim() || !originKey) {
      toast.error('Dê um nome e escolha a origem');
      return;
    }
    setCreating(true);
    const slug = `${audience}_${Date.now().toString(36)}`;
    const { data: auth } = await supabase.auth.getUser();
    const { error: tplErr } = await db.from('email_templates').insert({
      slug, name, audience, subject: name, html: DEFAULT_HTML, variables: [], enabled: true,
      description: 'Template da comunicação criada no Super Admin.',
    });
    if (tplErr) {
      setCreating(false);
      toast.error('Erro ao criar template: ' + tplErr.message);
      return;
    }
    const { data, error } = await db.from('communications').insert({
      slug, name, audience, origin_type: originType, origin_key: originKey,
      description: options.find((o) => o.key === originKey)?.description ?? null,
      channels: {
        email: { enabled: true, template_slug: slug, recipients: 'audience', fixed: [] },
        webhook: { enabled: false, url: '', secret: '' },
      },
      enabled: false,
      updated_by: auth?.user?.id ?? null,
    }).select('*').single();
    setCreating(false);
    if (error) {
      toast.error('Erro ao criar: ' + error.message);
      return;
    }
    toast.success('Comunicação criada (desligada). Configure e ative.');
    onCreated(data);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Nova comunicação</DialogTitle>
          <DialogDescription>Escolha a origem; o payload e a transmissão você configura em seguida.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Nome</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Aviso no grupo do WhatsApp" />
          </div>
          <div className="space-y-1.5">
            <Label>Tipo de origem</Label>
            <Select value={originType} onValueChange={(v: 'event' | 'schedule') => { setOriginType(v); setOriginKey(''); }}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="event">Evento — quando algo acontece</SelectItem>
                <SelectItem value="schedule">Agendamento — recorrente</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{originType === 'event' ? 'Evento' : 'Fonte dos dados'}</Label>
            <Select value={originKey} onValueChange={setOriginKey}>
              <SelectTrigger><SelectValue placeholder={options.length ? 'Escolha' : 'Nenhuma origem disponível'} /></SelectTrigger>
              <SelectContent>
                {options.map((o) => <SelectItem key={o.key} value={o.key}>{o.label}</SelectItem>)}
              </SelectContent>
            </Select>
            {originKey && <p className="text-xs text-muted-foreground">{options.find((o) => o.key === originKey)?.description}</p>}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button onClick={create} disabled={creating}>{creating ? 'Criando...' : 'Criar'}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function CommunicationsPage() {
  const { section = 'revendedor', commId } = useParams();
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [comms, setComms] = useState<Communication[]>([]);
  const [creating, setCreating] = useState(false);

  const load = async () => {
    const { data, error } = await db.from('communications').select('*').order('created_at');
    if (error) toast.error('Erro ao carregar comunicações: ' + error.message);
    setComms(data ?? []);
  };

  useEffect(() => {
    load();
    supabase.functions.invoke('communication-admin', { body: { action: 'catalog' } }).then(({ data }) => {
      if (data?.success) setCatalog(data);
    });
  }, []);

  const names = useMemo(() => Object.fromEntries(comms.map((c) => [c.slug, c.name])), [comms]);
  const current = SECTIONS.find((s) => s.slug === section);
  const isSettings = section === 'configuracoes';
  const isHistory = section === 'historico';
  if (!current && !isSettings && !isHistory) return <Navigate to="/super-admin/comunicacao/revendedor" replace />;

  const list = current ? comms.filter((c) => c.audience === current.audience) : [];
  const availableOrigins = current
    ? [...(catalog?.events ?? []), ...(catalog?.schedules ?? [])].filter((o) => o.audience === current.audience)
    : [];

  const toggle = async (comm: Communication, enabled: boolean) => {
    const patch: Record<string, unknown> = { enabled, updated_at: new Date().toISOString() };
    // Agendamento ligado depois do horário de hoje: começa amanhã
    if (enabled && comm.origin_type === 'schedule') {
      const now = nowInSaoPaulo();
      if (now.time >= comm.schedule_time) patch.last_run_on = now.date;
    }
    const { error } = await db.from('communications').update(patch).eq('id', comm.id);
    if (error) {
      toast.error('Erro: ' + error.message);
      return;
    }
    toast.success(enabled ? 'Comunicação ativada' : 'Comunicação desligada');
    load();
  };

  const base = `/super-admin/comunicacao/${section}`;
  const openComm = (c: Communication) => navigate(`${base}/${c.id}`);
  const editing = commId ? comms.find((c) => c.id === commId) ?? null : null;

  const newDialog = current && (
    <NewCommunicationDialog
      audience={current.audience}
      catalog={catalog}
      open={creating}
      onOpenChange={setCreating}
      onCreated={(c) => { setCreating(false); load(); openComm(c); }}
    />
  );

  if (current && commId) {
    return (
      <div className="p-4 md:p-6 w-full grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)] 2xl:grid-cols-[320px_minmax(0,1fr)]">
        <CommunicationSidebar
          title={current.title}
          list={list}
          base={base}
          onNew={availableOrigins.length > 0 ? () => setCreating(true) : undefined}
        />
        {editing ? (
          <CommunicationEditor
            communication={editing}
            catalog={catalog}
            onClose={() => navigate(base)}
            onSaved={load}
          />
        ) : (
          <div className="text-sm text-muted-foreground">
            {comms.length ? 'Comunicação não encontrada neste público.' : 'Carregando...'}
          </div>
        )}
        {newDialog}
      </div>
    );
  }

  const title = current?.title ?? (isSettings ? 'Configurações' : 'Histórico');
  const subtitle = current?.description
    ?? (isSettings ? 'Canal de e-mail e destinatários da administração.' : 'Tudo o que foi transmitido, com o payload de cada envio.');

  return (
    <div className="p-4 md:p-6 w-full space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b pb-5">
        <div>
          <p className="text-xs uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
            <MessagesSquare className="h-3.5 w-3.5" /> Comunicação
          </p>
          <h1 className="text-2xl font-bold tracking-tight mt-1">{title}</h1>
          <p className="text-muted-foreground text-sm mt-1">{subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          {catalog && (catalog.gmail_configured ? (
            <Badge className="bg-emerald-100 text-emerald-800 gap-1"><CheckCircle2 className="h-3.5 w-3.5" /> Gmail conectado</Badge>
          ) : (
            <Badge className="bg-red-100 text-red-800 gap-1"><AlertTriangle className="h-3.5 w-3.5" /> Gmail não configurado</Badge>
          ))}
          {current && availableOrigins.length > 0 && (
            <Button onClick={() => setCreating(true)} className="gap-1.5"><Plus className="h-4 w-4" /> Nova comunicação</Button>
          )}
        </div>
      </div>

      {current && (
        <>
          <div className="grid gap-2 sm:grid-cols-3 text-sm">
            <div className="rounded-lg border p-3"><span className="font-medium">1. Origem</span><p className="text-xs text-muted-foreground">Um evento da plataforma ou um agendamento recorrente.</p></div>
            <div className="rounded-lg border p-3"><span className="font-medium">2. Payload</span><p className="text-xs text-muted-foreground">JSON com todo o contexto (pedido, itens, pessoas, links).</p></div>
            <div className="rounded-lg border p-3"><span className="font-medium">3. Transmissão</span><p className="text-xs text-muted-foreground">E-mail e/ou webhook (n8n → WhatsApp, grupos, CRM).</p></div>
          </div>

          <div className="grid gap-3 xl:grid-cols-2">
            {list.map((c) => (
              <CommunicationCard key={c.id} comm={c} catalog={catalog} onToggle={(v) => toggle(c, v)} onOpen={() => openComm(c)} />
            ))}
            {list.length === 0 && (
              <Card className="xl:col-span-2">
                <CardContent className="p-8 text-center text-sm text-muted-foreground">
                  {availableOrigins.length === 0
                    ? 'Ainda não há origens (eventos ou agendamentos) para este público. Elas entram conforme as jornadas forem ligadas à plataforma.'
                    : 'Nenhuma comunicação para este público ainda. Crie a primeira em "Nova comunicação".'}
                </CardContent>
              </Card>
            )}
          </div>

          {newDialog}
        </>
      )}

      {isSettings && <EmailSettingsPanel gmail={catalog?.gmail_configured ?? null} />}
      {isHistory && <CommunicationHistory names={names} />}

    </div>
  );
}
