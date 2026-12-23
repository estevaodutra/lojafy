// Fila de e-mail transacional (email_outbox) com templates editáveis (email_templates).
// Os e-mails são enfileirados e enviados pelo email-outbox-processor (cron a cada 2 min
// e disparo imediato após enfileirar), com nova tentativa automática em caso de falha.
import { internalHeaders } from './internalAuth.ts';

export type EmailVars = Record<string, string | number | null | undefined>;

function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Substitui {{variavel}} (escapado) e {{{variavel}}} (HTML cru). */
export function renderTemplate(template: string, vars: EmailVars, opts: { html: boolean }): string {
  // Passada única: valores inseridos nunca são reinterpretados como variáveis
  return template.replace(
    /\{\{\{\s*([a-zA-Z0-9_]+)\s*\}\}\}|\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (_, raw, esc) => {
      if (raw) return String(vars[raw] ?? '');
      const v = String(vars[esc] ?? '');
      return opts.html ? escapeHtml(v) : v;
    },
  );
}

export async function getEmailSettings(supabase: any) {
  const { data } = await supabase.from('email_settings').select('*').eq('id', 1).maybeSingle();
  return data ?? { enabled: true, sender_name: 'Lojafy', reply_to: null, admin_alert_emails: [] };
}

/**
 * Enfileira um e-mail a partir de um template. Idempotente por dedupeKey.
 * Nunca lança erro: falha de e-mail não pode derrubar o processamento do pedido.
 */
export async function enqueueEmail(supabase: any, params: {
  slug: string;
  to: string | null | undefined;
  vars: EmailVars;
  orderId?: string | null;
  dedupeKey?: string | null;
  flush?: boolean;
}): Promise<{ queued: boolean; reason?: string }> {
  try {
    const to = (params.to || '').trim();
    if (!to || !to.includes('@')) return { queued: false, reason: 'destinatario_invalido' };

    const settings = await getEmailSettings(supabase);
    if (settings.enabled === false) return { queued: false, reason: 'email_desativado' };

    const { data: tpl } = await supabase
      .from('email_templates')
      .select('slug, subject, html, enabled')
      .eq('slug', params.slug)
      .maybeSingle();

    if (!tpl) return { queued: false, reason: 'template_inexistente' };
    if (!tpl.enabled) return { queued: false, reason: 'template_desativado' };

    const row = {
      template_slug: tpl.slug,
      to_email: to,
      subject: renderTemplate(tpl.subject, params.vars, { html: false }),
      html: renderTemplate(tpl.html, params.vars, { html: true }),
      order_id: params.orderId ?? null,
      dedupe_key: params.dedupeKey ?? null,
    };

    const { error } = params.dedupeKey
      ? await supabase.from('email_outbox').upsert(row, { onConflict: 'dedupe_key', ignoreDuplicates: true })
      : await supabase.from('email_outbox').insert(row);

    if (error) {
      console.error('[email] Falha ao enfileirar:', error);
      return { queued: false, reason: error.message };
    }

    if (params.flush !== false) flushOutbox();
    return { queued: true };
  } catch (err) {
    console.error('[email] Erro inesperado ao enfileirar:', err);
    return { queued: false, reason: String(err) };
  }
}

/** Envia alerta para todos os e-mails de alerta configurados no Super Admin. */
export async function enqueueAdminAlert(supabase: any, params: {
  titulo: string;
  orderId?: string | null;
  numeroPedido?: string | null;
  numeroPedidoMl?: string | null;
  nomeParceiro?: string | null;
  detalhes: string;
  dedupeKey: string;
}) {
  const settings = await getEmailSettings(supabase);
  const recipients: string[] = settings.admin_alert_emails ?? [];
  const baseUrl = (Deno.env.get('PUBLIC_SITE_URL') || 'https://lojafy.app').replace(/\/$/, '');

  for (const to of recipients) {
    await enqueueEmail(supabase, {
      slug: 'admin_order_alert',
      to,
      orderId: params.orderId,
      dedupeKey: `${params.dedupeKey}:${to}`,
      vars: {
        titulo: params.titulo,
        numero_pedido: params.numeroPedido ?? '-',
        numero_pedido_ml: params.numeroPedidoMl ?? '-',
        nome_parceiro: params.nomeParceiro ?? '-',
        detalhes: params.detalhes,
        link_admin: `${baseUrl}/super-admin/pedidos`,
        // Página de checkout do pedido (/pagar/:id) — já carrega todos os dados do pedido
        link_pagamento: params.orderId ? `${baseUrl}/pagar/${params.orderId}` : '-',
      },
    });
  }
}

/** Dispara o processador da fila sem aguardar (o cron cobre se falhar). */
export function flushOutbox() {
  const url = `${Deno.env.get('SUPABASE_URL')}/functions/v1/email-outbox-processor`;
  fetch(url, { method: 'POST', headers: internalHeaders(), body: '{}' }).catch(() => {});
}
