// shopee-sync — cron a cada 15 min (pg_cron: shopee-sync-15min). Somente chamada interna.
// 1. Reprocessa pushes que falharam
// 2. Por loja: renova o token perto de vencer e busca vendas que o push não entregou
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { isInternalRequest } from '../_shared/internalAuth.ts';
import { loadShopeeConfig } from '../_shared/shopee.ts';
import { processPushEvent, syncShop } from '../_shared/shopeeOrders.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (!(await isInternalRequest(req, supabase))) return json({ error: 'Não autorizado' }, 403);

  try {
    const cfg = await loadShopeeConfig(supabase);
    if (!cfg) return json({ success: true, skipped: 'Shopee não configurada' });

    const stuck = new Date(Date.now() - 10 * 60_000).toISOString();
    const { data: events } = await supabase.from('shopee_webhook_events').select('*')
      .or(`and(status.eq.retry,next_retry_at.lte.${new Date().toISOString()}),and(status.eq.received,created_at.lt.${stuck})`)
      .order('created_at').limit(30);
    for (const event of events ?? []) await processPushEvent(supabase, cfg, event);

    // As lojas há mais tempo sem sincronizar vão primeiro; o tempo limite evita sobrepor execuções
    const { data: shops, error } = await supabase.from('shopee_integrations').select('*')
      .eq('is_active', true).eq('environment', cfg.environment)
      .order('last_synced_at', { ascending: true, nullsFirst: true });
    if (error) throw new Error(error.message);

    const deadline = Date.now() + 100_000;
    let synced = 0;
    const failures: string[] = [];
    for (const shop of shops ?? []) {
      if (Date.now() > deadline) break;
      try {
        await syncShop(supabase, cfg, shop);
        synced++;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        failures.push(`${shop.shop_id}: ${message}`);
        await supabase.from('shopee_integrations').update({ last_error: message }).eq('id', shop.id);
      }
    }

    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await supabase.from('shopee_webhook_events').delete().in('status', ['processed', 'ignored']).lt('created_at', cutoff);
    await supabase.from('shopee_oauth_states').delete().lt('expires_at', new Date().toISOString());

    const report = { success: true, events: events?.length ?? 0, shops: shops?.length ?? 0, synced, failures };
    console.log('[shopee-sync]', JSON.stringify(report));
    return json(report);
  } catch (e) {
    console.error('[shopee-sync] Erro:', e);
    return json({ success: false, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
