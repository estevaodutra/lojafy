// shopee-push — recebe os avisos (Push Mechanism) da Shopee.
//
// Endpoint público: a autenticidade vem do header Authorization (HMAC da URL + corpo bruto).
// Grava o evento, responde 2xx com corpo vazio e processa em seguida. O que falhar é
// reprocessado pelo cron shopee-sync.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { loadShopeeConfig, shopeePushUrl, verifyPush } from '../_shared/shopee.ts';
import { processPushEvent } from '../_shared/shopeeOrders.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
const empty = (status: number) => new Response(null, { status });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return empty(req.method === 'GET' ? 200 : 405);

  try {
    const raw = await req.text(); // a assinatura cobre os bytes exatos do corpo
    let payload: any = null;
    try { payload = JSON.parse(raw); } catch { /* corpo inválido: tratado abaixo */ }

    const cfg = await loadShopeeConfig(supabase);
    const valid = !!cfg && await verifyPush(cfg, shopeePushUrl(), raw, req.headers.get('authorization'));
    if (!valid) {
      // Teste do console ao cadastrar a URL: a chave de push ainda não existe do nosso lado.
      // Responder 200 é seguro porque nada é gravado nem processado.
      if (!raw || payload?.code === 0) return empty(200);
      console.warn('[shopee-push] Assinatura inválida', { configured: !!cfg, code: payload?.code });
      return empty(401);
    }
    if (!payload || !payload.shop_id) return empty(200);

    const { data: event, error } = await supabase.from('shopee_webhook_events')
      .insert({ code: Number(payload.code), shop_id: payload.shop_id, payload })
      .select('*').single();
    if (error) {
      console.error('[shopee-push] Falha ao gravar evento:', error.message);
      return empty(500); // a Shopee reenvia
    }

    const work = processPushEvent(supabase, cfg, event);
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(work);
    else await work;
    return empty(200);
  } catch (e) {
    console.error('[shopee-push] Erro:', e);
    return empty(500);
  }
});
