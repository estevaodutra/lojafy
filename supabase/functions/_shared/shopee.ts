// Cliente da Shopee Open Platform (API v2): assinatura, tokens e validação de push.
// Sem dependências externas, para poder ser testado fora do Deno.

export type ShopeeEnvironment = 'sandbox' | 'production';

// Vendedores do Brasil usam um host de produção próprio.
export const SHOPEE_HOSTS: Record<ShopeeEnvironment, string> = {
  production: 'https://openplatform.shopee.com.br',
  sandbox: 'https://openplatform.sandbox.test-stable.shopee.sg',
};

export interface ShopeeConfig {
  environment: ShopeeEnvironment;
  partner_id: number;
  partner_key: string;
  push_partner_key: string | null;
  app_url: string;
}

export interface ShopeeIntegration {
  id: string;
  user_id: string;
  shop_id: number;
  environment: ShopeeEnvironment;
  access_token: string | null;
  refresh_token: string | null;
  expires_at: string | null;
  is_active: boolean;
  connected_at: string;
  last_synced_at: string | null;
}

export class ShopeeApiError extends Error {
  constructor(public code: string, message: string, public status = 0) {
    super(`${code}${message ? `: ${message}` : ''}`);
    this.name = 'ShopeeApiError';
  }
}

export async function hmacSha256Hex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const now = () => Math.floor(Date.now() / 1000);

/**
 * URL assinada. Base da assinatura:
 *  - pública: partner_id + path + timestamp
 *  - da loja: partner_id + path + timestamp + access_token + shop_id
 */
export async function buildSignedUrl(
  cfg: ShopeeConfig,
  path: string,
  params: Record<string, string | number | undefined> = {},
  shop?: { access_token: string; shop_id: number },
  timestamp = now(),
): Promise<string> {
  const base = `${cfg.partner_id}${path}${timestamp}${shop ? `${shop.access_token}${shop.shop_id}` : ''}`;
  const url = new URL(path, SHOPEE_HOSTS[cfg.environment]);
  url.searchParams.set('partner_id', String(cfg.partner_id));
  url.searchParams.set('timestamp', String(timestamp));
  url.searchParams.set('sign', await hmacSha256Hex(cfg.partner_key, base));
  if (shop) {
    url.searchParams.set('access_token', shop.access_token);
    url.searchParams.set('shop_id', String(shop.shop_id));
  }
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
  return url.toString();
}

export function buildAuthUrl(cfg: ShopeeConfig, redirect: string): Promise<string> {
  return buildSignedUrl(cfg, '/api/v2/shop/auth_partner', { redirect });
}

/** Push: Authorization = HMAC-SHA256(url_registrada + "|" + corpo_bruto). */
export async function verifyPush(cfg: ShopeeConfig, pushUrl: string, rawBody: string, authorization: string | null) {
  if (!authorization) return false;
  // Em produção a Shopee assina com a Live Push Partner Key, não com a partner_key.
  const expected = await hmacSha256Hex(cfg.push_partner_key || cfg.partner_key, `${pushUrl}|${rawBody}`);
  return safeEqual(expected, authorization.trim().toLowerCase());
}

// deno-lint-ignore no-explicit-any
async function request(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  // deno-lint-ignore no-explicit-any
  const json: any = await res.json().catch(() => null);
  if (!json) throw new ShopeeApiError('invalid_response', `HTTP ${res.status}`, res.status);
  // A Shopee devolve HTTP 200 com o campo "error" preenchido em várias falhas
  if (json.error) throw new ShopeeApiError(String(json.error), String(json.message ?? ''), res.status);
  if (!res.ok) throw new ShopeeApiError('http_error', `HTTP ${res.status}`, res.status);
  return json;
}

async function postPublic(cfg: ShopeeConfig, path: string, body: unknown) {
  return request(await buildSignedUrl(cfg, path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export interface ShopeeTokens {
  access_token: string;
  refresh_token: string;
  expires_at: string;
}

// deno-lint-ignore no-explicit-any
function parseTokens(json: any): ShopeeTokens {
  if (!json.access_token || !json.refresh_token) {
    throw new ShopeeApiError('invalid_token_response', 'A Shopee não devolveu os tokens.');
  }
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: new Date(Date.now() + Number(json.expire_in ?? 14_400) * 1000).toISOString(),
  };
}

export async function exchangeCode(cfg: ShopeeConfig, code: string, shopId: number) {
  return parseTokens(await postPublic(cfg, '/api/v2/auth/token/get', {
    code, shop_id: shopId, partner_id: cfg.partner_id,
  }));
}

export async function refreshTokens(cfg: ShopeeConfig, refreshToken: string, shopId: number) {
  return parseTokens(await postPublic(cfg, '/api/v2/auth/access_token/get', {
    refresh_token: refreshToken, shop_id: shopId, partner_id: cfg.partner_id,
  }));
}

export async function shopGet(
  cfg: ShopeeConfig,
  shop: { access_token: string; shop_id: number },
  path: string,
  params: Record<string, string | number | undefined> = {},
) {
  return request(await buildSignedUrl(cfg, path, params, shop));
}

// ── Acesso ao banco ──────────────────────────────────────────────────────────

// deno-lint-ignore no-explicit-any
export async function loadShopeeConfig(supabase: any): Promise<ShopeeConfig | null> {
  const { data, error } = await supabase.from('shopee_app_config').select('*').eq('id', 1).maybeSingle();
  if (error) throw new Error(`Falha ao ler a configuração da Shopee: ${error.message}`);
  if (!data?.partner_id || !data?.partner_key) return null;
  return {
    environment: data.environment,
    partner_id: Number(data.partner_id),
    partner_key: data.partner_key,
    push_partner_key: data.push_partner_key || null,
    app_url: String(data.app_url || 'https://lojafy.app').replace(/\/+$/, ''),
  };
}

/** URL pública cadastrada no console da Shopee — entra na assinatura do push. */
export function shopeePushUrl(): string {
  // SUPABASE_URL pode ser o endereço interno do Docker; por isso há um override explícito.
  const base = Deno.env.get('PUBLIC_SUPABASE_URL') || 'https://lojafy-supabase.d2x.site';
  return `${base.replace(/\/+$/, '')}/functions/v1/shopee-push`;
}

const REFRESH_MARGIN_MS = 30 * 60_000;
const fresh = (i: ShopeeIntegration) =>
  !!i.access_token && !!i.expires_at && new Date(i.expires_at).getTime() - Date.now() > REFRESH_MARGIN_MS;

/** Token válido da loja; renova quando está perto de vencer. */
// deno-lint-ignore no-explicit-any
export async function getShopToken(supabase: any, cfg: ShopeeConfig, integrationId: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: integ, error } = await supabase
      .from('shopee_integrations').select('*').eq('id', integrationId).maybeSingle();
    if (error) throw new Error(`Falha ao ler a integração Shopee: ${error.message}`);
    if (!integ?.is_active || !integ.refresh_token) {
      throw new ShopeeApiError('not_connected', 'Loja Shopee não conectada. Reconecte a conta.');
    }
    if (integ.environment !== cfg.environment) {
      throw new ShopeeApiError('environment_mismatch', 'A loja foi conectada em outro ambiente. Reconecte a conta.');
    }
    if (fresh(integ)) return { access_token: integ.access_token as string, shop_id: Number(integ.shop_id) };

    const { data: claimed, error: claimError } = await supabase
      .rpc('shopee_claim_refresh', { p_integration_id: integrationId });
    if (claimError) throw new Error(`Falha ao reservar a renovação do token: ${claimError.message}`);
    if (!claimed) {
      // Outra execução está renovando: aguarda e relê
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    // Outra execução pode ter renovado entre a leitura e a reserva: o refresh_token é de uso único
    const { data: current } = await supabase
      .from('shopee_integrations').select('*').eq('id', integrationId).maybeSingle();
    if (current && fresh(current)) {
      await supabase.from('shopee_integrations').update({ refresh_lock_until: null }).eq('id', integrationId);
      return { access_token: current.access_token as string, shop_id: Number(current.shop_id) };
    }

    try {
      const tokens = await refreshTokens(cfg, current?.refresh_token ?? integ.refresh_token, Number(integ.shop_id));
      const { error: saveError } = await supabase.from('shopee_integrations').update({
        ...tokens,
        last_refreshed_at: new Date().toISOString(),
        last_error: null,
        refresh_lock_until: null,
        updated_at: new Date().toISOString(),
      }).eq('id', integrationId);
      if (saveError) throw new Error(`Falha ao salvar o token renovado: ${saveError.message}`);
      return { access_token: tokens.access_token, shop_id: Number(integ.shop_id) };
    } catch (e) {
      // Só desconecta quando a Shopee recusa a autorização; falha de rede é temporária
      const revoked = e instanceof ShopeeApiError && /refresh_token|no_linked|invalid_access|error_auth/i.test(e.code + e.message);
      await supabase.from('shopee_integrations').update({
        last_error: e instanceof Error ? e.message : String(e),
        refresh_lock_until: null,
        ...(revoked ? { is_active: false } : {}),
        updated_at: new Date().toISOString(),
      }).eq('id', integrationId);
      throw e;
    }
  }
  throw new ShopeeApiError('refresh_busy', 'Renovação do token em andamento. Tente novamente.');
}
