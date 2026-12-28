// shopee-connect — ações do painel (exige usuário logado).
//   status | auth_url | exchange | sync | disconnect      parceiro, na própria loja
//   get_config | save_config                     super admin
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { buildAuthUrl, exchangeCode, loadShopeeConfig, shopeePushUrl, shopGet } from '../_shared/shopee.ts';
import { syncShop } from '../_shared/shopeeOrders.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
// 200 com success:false para o supabase-js entregar a mensagem ao painel
const fail = (error: string, status = 200) => json({ success: false, error }, status);

async function publicConfig() {
  const { data, error } = await supabase.from('shopee_app_config').select('*').eq('id', 1).single();
  if (error) throw new Error(error.message);
  const appUrl = String(data.app_url).replace(/\/+$/, '');
  return {
    environment: data.environment,
    partner_id: data.partner_id,
    app_url: appUrl,
    has_partner_key: !!data.partner_key, // as chaves nunca voltam para o navegador
    has_push_partner_key: !!data.push_partner_key,
    push_url: shopeePushUrl(),
    redirect_domain: appUrl,
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: auth } = await supabase.auth.getUser(token);
    const userId = auth?.user?.id;
    if (!userId) return fail('Faça login novamente.', 401);
    const { data: profile } = await supabase.from('profiles').select('role').eq('user_id', userId).maybeSingle();
    const role = profile?.role;

    const body = await req.json().catch(() => ({}));

    // ── Configuração do app (super admin) ─────────────────────────────────────
    if (body.action === 'get_config' || body.action === 'save_config') {
      if (role !== 'super_admin') return fail('Não autorizado', 403);
      if (body.action === 'get_config') return json({ success: true, config: await publicConfig() });

      const update: Record<string, unknown> = { updated_at: new Date().toISOString(), updated_by: userId };
      if (!['sandbox', 'production'].includes(body.environment)) return fail('Ambiente inválido.');
      update.environment = body.environment;
      const partnerId = Number(body.partner_id);
      if (!Number.isSafeInteger(partnerId) || partnerId <= 0) return fail('O Partner ID deve ser um número.');
      update.partner_id = partnerId;
      try {
        const url = new URL(body.app_url);
        if (url.protocol !== 'https:') throw new Error();
        update.app_url = url.origin;
      } catch {
        return fail('Informe a URL do site começando com https://');
      }
      const { data: current } = await supabase.from('shopee_app_config').select('environment, partner_id').eq('id', 1).single();
      if (current?.environment !== body.environment || Number(current?.partner_id) !== partnerId) {
        // Cada app/ambiente tem as próprias chaves: não reaproveitar as antigas
        if (!body.partner_key?.trim()) return fail('Ao trocar o ambiente ou o Partner ID, informe também a Partner Key.');
        update.push_partner_key = null;
      }
      // Campo vazio = manter a chave atual
      if (body.partner_key?.trim()) update.partner_key = body.partner_key.trim();
      if (body.push_partner_key?.trim()) update.push_partner_key = body.push_partner_key.trim();
      const { error } = await supabase.from('shopee_app_config').update(update).eq('id', 1);
      if (error) throw new Error(error.message);
      return json({ success: true, config: await publicConfig() });
    }

    // ── Ações do parceiro ─────────────────────────────────────────────────────
    if (role !== 'reseller') return fail('Disponível apenas para parceiros.', 403);

    if (body.action === 'disconnect') {
      const { error } = await supabase.from('shopee_integrations').update({
        is_active: false, access_token: null, refresh_token: null, last_error: null, updated_at: new Date().toISOString(),
      }).eq('user_id', userId);
      if (error) throw new Error(error.message);
      return json({ success: true });
    }

    const cfg = await loadShopeeConfig(supabase);
    if (body.action === 'status') return json({ success: true, configured: !!cfg });
    if (!cfg) return fail('A integração com a Shopee ainda não foi configurada pela Lojafy.');

    if (body.action === 'auth_url') {
      const state = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
      const { error } = await supabase.from('shopee_oauth_states').insert({
        state, user_id: userId, expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      });
      if (error) throw new Error(error.message);
      // A Shopee não tem parâmetro "state": ele vai no caminho da URL de retorno
      return json({ success: true, url: await buildAuthUrl(cfg, `${cfg.app_url}/reseller/shopee/callback/${state}`) });
    }

    if (body.action === 'exchange') {
      const shopId = Number(body.shop_id);
      if (!body.code || !body.state) return fail('A Shopee não enviou os dados da autorização. Tente conectar de novo.');
      if (!Number.isSafeInteger(shopId) || shopId <= 0) {
        return fail('Entre com a conta principal da loja na Shopee (contas mãe/subcontas não são aceitas).');
      }
      // Uso único e do mesmo usuário: impede vincular a loja de alguém à conta de outra pessoa
      const { data: state } = await supabase.from('shopee_oauth_states').delete()
        .eq('state', String(body.state)).eq('user_id', userId).gt('expires_at', new Date().toISOString())
        .select('state').maybeSingle();
      if (!state) return fail('Autorização expirada. Clique em Integrar novamente.');

      const { data: owner } = await supabase.from('shopee_integrations').select('user_id, is_active').eq('shop_id', shopId).maybeSingle();
      if (owner && owner.user_id !== userId) {
        return fail('Esta loja da Shopee já está vinculada a outra conta da Lojafy. Fale com o suporte.');
      }

      const tokens = await exchangeCode(cfg, String(body.code), shopId);
      let info: any = {};
      try {
        info = await shopGet(cfg, { access_token: tokens.access_token, shop_id: shopId }, '/api/v2/shop/get_shop_info');
      } catch (e) {
        console.warn('[shopee-connect] Não foi possível ler os dados da loja:', e);
      }

      const { data: previous } = await supabase.from('shopee_integrations')
        .select('shop_id, environment, connected_at, last_synced_at').eq('user_id', userId).maybeSingle();
      const sameShop = Number(previous?.shop_id) === shopId && previous?.environment === cfg.environment;
      const nowIso = new Date().toISOString();
      const { data: saved, error } = await supabase.from('shopee_integrations').upsert({
        user_id: userId,
        shop_id: shopId,
        shop_name: info.shop_name ?? null,
        region: info.region ?? null,
        environment: cfg.environment,
        ...tokens,
        authorization_expires_at: info.expire_time ? new Date(Number(info.expire_time) * 1000).toISOString() : null,
        is_active: true,
        last_error: null,
        refresh_lock_until: null,
        last_refreshed_at: nowIso,
        // Reconexão da mesma loja continua de onde parou
        connected_at: sameShop ? previous!.connected_at : nowIso,
        last_synced_at: sameShop ? previous!.last_synced_at : null,
        updated_at: nowIso,
      }, { onConflict: 'user_id' }).select('shop_id, shop_name').single();
      if (error) throw new Error(error.message);
      return json({ success: true, shop: saved });
    }

    if (body.action === 'sync') {
      const { data: integ } = await supabase.from('shopee_integrations').select('*')
        .eq('user_id', userId).eq('is_active', true).maybeSingle();
      if (!integ) return fail('Conecte sua loja da Shopee primeiro.');
      return json({ success: true, summary: await syncShop(supabase, cfg, integ) });
    }

    return fail('Ação inválida.', 400);
  } catch (e) {
    console.error('[shopee-connect] Erro:', e);
    return fail(e instanceof Error ? e.message : 'Erro inesperado.');
  }
});
