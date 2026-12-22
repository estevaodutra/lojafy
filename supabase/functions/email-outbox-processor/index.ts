// email-outbox-processor — envia a fila email_outbox via Gmail API.
// Disparado pelo pg_cron (a cada 2 min) e logo após cada enfileiramento.
// Falhas: nova tentativa com espera crescente; após 5 tentativas o e-mail fica "failed".
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { isInternalRequest } from '../_shared/internalAuth.ts';
import { sendGmail, isGmailConfigured } from '../_shared/gmail.ts';
import { getEmailSettings } from '../_shared/email.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
};

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');

const MAX_ATTEMPTS = 5;
const BACKOFF_MIN = [1, 5, 15, 60, 180];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  if (!(await isInternalRequest(req, supabase))) {
    return new Response(JSON.stringify({ error: 'Não autorizado' }), {
      status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  if (!isGmailConfigured()) {
    return new Response(JSON.stringify({ success: false, error: 'Gmail não configurado' }), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const settings = await getEmailSettings(supabase);
  const { data: batch, error } = await supabase.rpc('claim_email_outbox', { p_limit: 20 });
  if (error) {
    return new Response(JSON.stringify({ success: false, error: error.message }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  let sent = 0;
  let failed = 0;
  for (const mail of batch || []) {
    try {
      const res = await sendGmail({
        to: mail.to_email,
        subject: mail.subject,
        html: mail.html,
        fromName: settings.sender_name || 'Lojafy',
        replyTo: settings.reply_to,
      });
      await supabase.from('email_outbox').update({
        status: 'sent',
        sent_at: new Date().toISOString(),
        provider_message_id: res.id,
        last_error: null,
        updated_at: new Date().toISOString(),
      }).eq('id', mail.id);
      sent++;
    } catch (err: any) {
      const attempts = Number(mail.attempts ?? 1);
      const giveUp = attempts >= MAX_ATTEMPTS;
      await supabase.from('email_outbox').update({
        status: giveUp ? 'failed' : 'pending',
        last_error: String(err?.message || err).slice(0, 1000),
        next_attempt_at: new Date(Date.now() + (BACKOFF_MIN[attempts - 1] ?? 180) * 60_000).toISOString(),
        updated_at: new Date().toISOString(),
      }).eq('id', mail.id);
      failed++;
    }
  }

  return new Response(JSON.stringify({ success: true, processed: (batch || []).length, sent, failed }), {
    status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
});
