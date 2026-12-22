// email-admin — ações do Super Admin para e-mail transacional.
//   { action: 'status' }                          -> Gmail configurado? remetente?
//   { action: 'send_test', slug, to }             -> envia o template com dados de exemplo
//   { action: 'retry', id }                       -> recoloca um e-mail com falha na fila
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { isGmailConfigured, sendGmail } from '../_shared/gmail.ts';
import { renderTemplate, getEmailSettings, flushOutbox } from '../_shared/email.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');

const SAMPLE_PIX = '00020101021226840014br.gov.bcb.pix0136exemplo-lojafy-pix520400005303986540512.905802BR5913LOJAFY TESTE6009SAO PAULO62070503***6304ABCD';
const SAMPLE_VARS: Record<string, string> = {
  nome_parceiro: 'Maria Parceira',
  numero_pedido: '10234',
  numero_pedido_ml: '2000012345678901',
  produtos: '1x Fone Bluetooth X200, 2x Capa Silicone',
  valor_venda: '89,90',
  valor_pagar: '32,50',
  valor_abatido_carteira: '10,00',
  valor_pago: '42,50',
  forma_pagamento: 'carteira + PIX',
  etapa: 'Aguardando emissão da etiqueta',
  link_pagamento: 'https://lojafy.app/pagar/exemplo',
  link_pedido: 'https://lojafy.app/reseller/pedidos',
  pix_copia_cola: SAMPLE_PIX,
  qr_code_url: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(SAMPLE_PIX)}`,
  expira_em: '23/12/2026 14:30',
  horas_aguardando: '12',
  valor_estornado: '42,50',
  valor_creditado: '32,50',
  motivo: 'Comprador desistiu da compra',
  titulo: 'Venda ML com produto não vinculado ao catálogo',
  detalhes: 'Item MLB123456789 (SKU ABC-01) sem produto correspondente.',
  link_admin: 'https://lojafy.app/super-admin/pedidos',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  // Somente super admin
  const auth = req.headers.get('authorization') ?? '';
  const { data: userData } = auth.startsWith('Bearer ')
    ? await supabase.auth.getUser(auth.slice(7))
    : { data: null as any };
  const userId = userData?.user?.id;
  if (!userId) return json({ success: false, error: 'Não autenticado' }, 401);
  const { data: prof } = await supabase.from('profiles').select('role').eq('user_id', userId).maybeSingle();
  if (prof?.role !== 'super_admin') return json({ success: false, error: 'Acesso restrito ao Super Admin' }, 403);

  const body = await req.json().catch(() => ({}));

  if (body.action === 'status') {
    return json({
      success: true,
      gmail_configured: isGmailConfigured(),
      sender_email: Deno.env.get('GMAIL_SENDER_EMAIL') ?? null,
      sample_vars: SAMPLE_VARS,
    });
  }

  if (body.action === 'send_test') {
    const to = String(body.to ?? '').trim();
    if (!to.includes('@')) return json({ success: false, error: 'E-mail de destino inválido' }, 400);

    const { data: tpl } = await supabase.from('email_templates').select('*').eq('slug', body.slug).maybeSingle();
    if (!tpl) return json({ success: false, error: 'Template não encontrado' }, 404);

    // Permite testar o conteúdo ainda não salvo do editor
    const subject = renderTemplate(String(body.subject ?? tpl.subject), SAMPLE_VARS, { html: false });
    const html = renderTemplate(String(body.html ?? tpl.html), SAMPLE_VARS, { html: true });
    const settings = await getEmailSettings(supabase);

    try {
      const res = await sendGmail({
        to,
        subject: `[TESTE] ${subject}`,
        html,
        fromName: settings.sender_name || 'Lojafy',
        replyTo: settings.reply_to,
      });
      return json({ success: true, message_id: res.id });
    } catch (err: any) {
      return json({ success: false, error: err?.message || String(err) });
    }
  }

  if (body.action === 'retry' && body.id) {
    const { error } = await supabase.from('email_outbox').update({
      status: 'pending',
      attempts: 0,
      next_attempt_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('id', body.id).in('status', ['failed', 'skipped']);
    if (error) return json({ success: false, error: error.message });
    flushOutbox();
    return json({ success: true });
  }

  return json({ success: false, error: 'Ação inválida' }, 400);
});
