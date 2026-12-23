// communication-processor — roda pelo pg_cron (a cada 2 min) e logo após cada disparo.
//   1. Agendamentos: executa as comunicações agendadas cujo horário (Brasília) já chegou hoje.
//   2. Webhooks: transmite os payloads pendentes, com nova tentativa (5x, espera crescente).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { isInternalRequest } from '../_shared/internalAuth.ts';
import {
  nowInSaoPaulo, postWebhook, runScheduledCommunication, type CommunicationRow,
} from '../_shared/communications.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');

const MAX_ATTEMPTS = 5;
const BACKOFF_MIN = [1, 5, 15, 60, 180];

async function runDueSchedules() {
  const { date, time, weekday } = nowInSaoPaulo();
  const { data: comms, error } = await supabase
    .from('communications')
    .select('*')
    .eq('origin_type', 'schedule')
    .eq('enabled', true);
  if (error) throw new Error(error.message);

  const results: Record<string, unknown> = {};
  for (const comm of (comms ?? []) as CommunicationRow[]) {
    if (!(comm.schedule_days ?? []).includes(weekday)) continue;
    if (time < comm.schedule_time) continue;
    if (comm.last_run_on && comm.last_run_on >= date) continue;

    // Trava atômica: só uma execução por dia, mesmo com chamadas simultâneas
    const { data: locked } = await supabase
      .from('communications')
      .update({ last_run_on: date })
      .eq('id', comm.id)
      .or(`last_run_on.is.null,last_run_on.lt.${date}`)
      .select('id');
    if (!locked?.length) continue;

    try {
      results[comm.slug] = await runScheduledCommunication(supabase, comm, { origin: 'schedule', runKey: date });
    } catch (err) {
      console.error(`[communication-processor] Agendamento ${comm.slug} falhou:`, err);
      results[comm.slug] = { error: String(err) };
    }
  }
  return results;
}

async function deliverWebhooks() {
  const { data: batch, error } = await supabase.rpc('claim_communication_webhooks', { p_limit: 20 });
  if (error) throw new Error(error.message);

  const ids = [...new Set((batch ?? []).map((d: any) => d.communication_id))];
  const { data: comms } = ids.length
    ? await supabase.from('communications').select('id, channels').in('id', ids)
    : { data: [] };
  const byId = new Map((comms ?? []).map((c: any) => [c.id, c]));

  let sent = 0;
  let failed = 0;
  for (const d of batch ?? []) {
    const hook = (byId.get(d.communication_id) as any)?.channels?.webhook;
    if (!hook?.url) {
      await supabase.from('communication_dispatches').update({
        webhook_status: 'failed', webhook_error: 'Webhook sem URL configurada', updated_at: new Date().toISOString(),
      }).eq('id', d.id);
      failed++;
      continue;
    }

    const r = await postWebhook(hook.url, hook.secret, d.payload);
    const retry = !r.ok && d.webhook_attempts < MAX_ATTEMPTS;
    const wait = BACKOFF_MIN[Math.min(d.webhook_attempts - 1, BACKOFF_MIN.length - 1)];
    await supabase.from('communication_dispatches').update({
      webhook_status: r.ok ? 'sent' : retry ? 'pending' : 'failed',
      webhook_response_code: r.status,
      webhook_response: r.body,
      webhook_error: r.error,
      webhook_next_attempt_at: retry ? new Date(Date.now() + wait * 60_000).toISOString() : null,
      updated_at: new Date().toISOString(),
    }).eq('id', d.id);
    if (r.ok) sent++; else failed++;
  }
  return { claimed: batch?.length ?? 0, sent, failed };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (!(await isInternalRequest(req, supabase))) return json({ error: 'Não autorizado' }, 403);

  const body = await req.json().catch(() => ({}));
  const summary: Record<string, unknown> = {};
  try {
    if (body.only !== 'webhooks') summary.schedules = await runDueSchedules();
  } catch (err) {
    summary.schedules_error = String(err);
  }
  try {
    summary.webhooks = await deliverWebhooks();
  } catch (err) {
    summary.webhooks_error = String(err);
  }
  return json({ success: true, ...summary });
});
