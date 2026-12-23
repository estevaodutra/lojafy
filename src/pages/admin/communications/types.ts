import { supabase } from '@/integrations/supabase/client';

// Tabelas novas ainda não presentes em src/integrations/supabase/types.ts (regenerar tipos)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const db = supabase as any;

export type Audience = 'reseller' | 'supplier' | 'customer' | 'admin';

export interface EmailChannel {
  enabled?: boolean;
  template_slug?: string;
  recipients?: 'audience' | 'fixed' | 'both';
  fixed?: string[];
}

export interface WebhookChannel {
  enabled?: boolean;
  url?: string;
  secret?: string;
}

export interface Communication {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  audience: Audience;
  origin_type: 'event' | 'schedule';
  origin_key: string;
  schedule_time: string;
  schedule_days: number[];
  last_run_on: string | null;
  created_at: string;
  channels: { email?: EmailChannel; webhook?: WebhookChannel };
  enabled: boolean;
  is_system: boolean;
  updated_at: string;
}

export interface CatalogEntry {
  key: string;
  audience: Audience;
  label: string;
  description: string;
}

export interface Catalog {
  events: CatalogEntry[];
  schedules: CatalogEntry[];
  gmail_configured: boolean;
}

export interface EmailTemplate {
  slug: string;
  name: string;
  description: string | null;
  audience: string;
  subject: string;
  html: string;
  variables: string[];
  enabled: boolean;
}

export const SECTIONS = [
  { slug: 'revendedor', audience: 'reseller' as Audience, title: 'Revendedor', description: 'Parceiros que vendem nos marketplaces e nas lojas Lojafy.' },
  { slug: 'fornecedor', audience: 'supplier' as Audience, title: 'Fornecedor', description: 'Quem separa, embala e despacha os pedidos.' },
  { slug: 'cliente', audience: 'customer' as Audience, title: 'Cliente', description: 'Comprador final das lojas Lojafy (/loja).' },
  { slug: 'administracao', audience: 'admin' as Audience, title: 'Administração', description: 'Equipe da plataforma: alertas e resumos da operação.' },
];

export const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

export function describeDays(days: number[]) {
  const sorted = [...days].sort();
  if (sorted.length === 7) return 'todo dia';
  if (sorted.join(',') === '1,2,3,4,5') return 'seg a sex';
  return sorted.map((d) => WEEKDAYS[d]).join(', ');
}

/** Data e hora atuais em Brasília: { date: 'YYYY-MM-DD', time: 'HH:MM' } */
export function nowInSaoPaulo() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${hour}:${parts.minute}` };
}
