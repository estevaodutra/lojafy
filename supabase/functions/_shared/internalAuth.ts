// Autorização de chamadas internas (pg_cron / outras Edge Functions).
// Aceita: header x-cron-secret igual a internal_secrets.cron_secret
//      ou Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>
let cachedSecret: string | null = null;

export async function isInternalRequest(req: Request, supabase: any): Promise<boolean> {
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const auth = req.headers.get('authorization') ?? '';
  if (serviceKey && auth === `Bearer ${serviceKey}`) return true;

  const provided = req.headers.get('x-cron-secret');
  if (!provided) return false;

  if (!cachedSecret) {
    const { data } = await supabase
      .from('internal_secrets')
      .select('value')
      .eq('name', 'cron_secret')
      .maybeSingle();
    cachedSecret = data?.value ?? null;
  }
  return !!cachedSecret && timingSafeEqual(provided, cachedSecret);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Headers para uma Edge Function chamar outra de forma autenticada. */
export function internalHeaders(): Record<string, string> {
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${serviceKey}`,
  };
}
