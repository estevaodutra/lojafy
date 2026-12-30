// account-collaborators — sócios que operam a mesma conta de parceiro.
//   list | invite | remove          titular da conta (ou colaborador dentro dela)
//   preview | accept                convidado, com o token do convite
//   workspaces | alerts | switch    colaborador, sempre com a sessão da PRÓPRIA conta
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { enqueueEmail } from '../_shared/email.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const noSession = { auth: { persistSession: false, autoRefreshToken: false } };
const supabase = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', noSession);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
// 200 com success:false para o supabase-js entregar a mensagem ao painel
const fail = (error: string, status = 200) => json({ success: false, error }, status);

const MAX_COLLABORATORS = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const siteUrl = () => (Deno.env.get('PUBLIC_SITE_URL') || 'https://lojafy.app').replace(/\/+$/, '');

/** Lê o session_id de um JWT já validado pelo Auth. */
function sessionIdOf(jwt: string): string | null {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '='))).session_id ?? null;
  } catch {
    return null;
  }
}

function check<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data;
}

type ProfileRow = { user_id: string; first_name: string | null; last_name: string | null; role: string | null };

async function profilesOf(ids: string[]): Promise<Map<string, ProfileRow>> {
  if (!ids.length) return new Map();
  const rows = check(await supabase.from('profiles').select('user_id, first_name, last_name, role').in('user_id', ids));
  return new Map((rows as ProfileRow[]).map((p) => [p.user_id, p]));
}
const nameOf = (p?: ProfileRow) => [p?.first_name, p?.last_name].filter(Boolean).join(' ').trim() || null;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: auth } = await supabase.auth.getUser(jwt);
    const user = auth?.user;
    if (!user) return fail('Faça login novamente.', 401);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? '');

    // ── Gestão dos colaboradores da conta atual ──────────────────────────────
    if (['list', 'invite', 'remove'].includes(action)) {
      const owner = (await profilesOf([user.id])).get(user.id);
      if (owner?.role !== 'reseller') return fail('Disponível apenas para contas de parceiro.');

      if (action === 'list') {
        const rows = check(await supabase.from('account_collaborators')
          .select('id, email, member_id, invite_token, invite_expires_at, accepted_at, last_access_at')
          .eq('owner_id', user.id).order('created_at')) as any[];
        const people = await profilesOf(rows.map((r) => r.member_id).filter(Boolean));
        return json({
          success: true,
          collaborators: rows.map((r) => ({
            id: r.id,
            email: r.email,
            name: nameOf(people.get(r.member_id)),
            status: r.member_id ? 'active' : new Date(r.invite_expires_at) < new Date() ? 'expired' : 'pending',
            last_access_at: r.last_access_at,
            invite_link: r.member_id ? null : `${siteUrl()}/convite?token=${r.invite_token}`,
          })),
        });
      }

      if (action === 'remove') {
        if (!UUID_RE.test(String(body.id ?? ''))) return fail('Colaborador inválido.');
        const removed = check(await supabase.rpc('remove_account_collaborator', { p_owner_id: user.id, p_id: body.id }));
        return removed ? json({ success: true }) : fail('Colaborador não encontrado.');
      }

      const email = String(body.email ?? '').trim().toLowerCase();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Informe um e-mail válido.');
      if (email === user.email?.toLowerCase()) return fail('Esse é o e-mail da própria conta. Informe o do seu sócio.');

      const rows = check(await supabase.from('account_collaborators')
        .select('id, email, member_id').eq('owner_id', user.id)) as any[];
      const existing = rows.find((r) => r.email === email);
      if (existing?.member_id) return fail('Essa pessoa já é colaboradora desta conta.');
      if (!existing && rows.length >= MAX_COLLABORATORS) return fail(`O limite é de ${MAX_COLLABORATORS} colaboradores.`);

      // Reenviar gera outro link: o anterior deixa de valer
      const token = crypto.randomUUID();
      const invite = {
        owner_id: user.id,
        email,
        invite_token: token,
        invite_expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      };
      const saved = existing
        ? await supabase.from('account_collaborators').update(invite).eq('id', existing.id).is('member_id', null)
        : await supabase.from('account_collaborators').insert(invite);
      if (saved.error) throw new Error(saved.error.message);

      const link = `${siteUrl()}/convite?token=${token}`;
      const mail = await enqueueEmail(supabase, {
        slug: 'collaborator_invite',
        to: email,
        vars: { nome_titular: nameOf(owner) ?? user.email ?? 'Um parceiro', email_convidado: email, link_convite: link },
        dedupeKey: `collaborator_invite:${token}`,
      });
      return json({ success: true, invite_link: link, email_queued: mail.queued });
    }

    // ── Daqui em diante vale só a sessão da própria conta ────────────────────
    // Dentro da conta de um sócio o token é o do titular: aceitá-lo aqui deixaria
    // o colaborador alcançar também as contas em que o titular colabora.
    const sessionId = sessionIdOf(jwt);
    if (!sessionId) return fail('Faça login novamente.', 401);
    const borrowed = check(await supabase.from('workspace_sessions')
      .select('session_id').eq('session_id', sessionId).maybeSingle());
    if (borrowed) return fail('Volte para a sua conta para fazer isso.', 403);

    if (action === 'preview' || action === 'accept') {
      if (!UUID_RE.test(String(body.token ?? ''))) return fail('Convite inválido.');
      const invite = check(await supabase.from('account_collaborators')
        .select('id, owner_id, member_id, email, invite_expires_at').eq('invite_token', body.token).maybeSingle()) as any;
      if (!invite) return fail('Este convite não existe mais. Peça um novo ao titular da conta.');
      if (invite.member_id && invite.member_id !== user.id) return fail('Este convite já foi usado.');
      if (invite.owner_id === user.id) return fail('Este convite é para o seu sócio. Envie o link para ele.');
      if (user.email?.toLowerCase() !== invite.email) {
        return fail(`Este convite é para ${invite.email}, mas você entrou como ${user.email}. Saia e entre com o e-mail convidado.`);
      }
      if (!invite.member_id && new Date(invite.invite_expires_at) < new Date()) {
        return fail('Este convite expirou. Peça um novo ao titular da conta.');
      }
      const ownerName = nameOf((await profilesOf([invite.owner_id])).get(invite.owner_id)) ?? 'Parceiro Lojafy';

      if (action === 'accept' && !invite.member_id) {
        const accepted = check(await supabase.from('account_collaborators')
          .update({ member_id: user.id, accepted_at: new Date().toISOString() })
          .eq('id', invite.id).eq('invite_token', body.token).is('member_id', null).select('id')) as any[];
        if (!accepted.length) return fail('Este convite não está mais disponível.');
      }
      return json({ success: true, owner_id: invite.owner_id, owner_name: ownerName });
    }

    if (action === 'workspaces') {
      const rows = check(await supabase.from('account_collaborators')
        .select('owner_id').eq('member_id', user.id).order('accepted_at')) as any[];
      const people = await profilesOf([user.id, ...rows.map((r) => r.owner_id)]);
      return json({
        success: true,
        home: { id: user.id, name: nameOf(people.get(user.id)) ?? user.email },
        workspaces: rows
          .filter((r) => people.get(r.owner_id)?.role === 'reseller')
          .map((r) => ({ owner_id: r.owner_id, name: nameOf(people.get(r.owner_id)) ?? 'Conta do sócio' })),
      });
    }

    // Avisos das contas dos sócios, para quem acabou de entrar na própria conta
    if (action === 'alerts') {
      const rows = check(await supabase.from('account_collaborators')
        .select('owner_id').eq('member_id', user.id)) as any[];
      const people = await profilesOf(rows.map((r) => r.owner_id));
      const owners = rows.map((r) => r.owner_id).filter((id) => people.get(id)?.role === 'reseller');
      if (!owners.length) return json({ success: true, accounts: [] });

      // Mesmos critérios do aviso de vendas pendentes do titular (src/hooks/usePendingMlOrders.ts)
      const since = new Date(Date.now() - 15 * 86_400_000).toISOString();
      const accounts = await Promise.all(owners.map(async (ownerId) => {
        const [orders, notifications] = await Promise.all([
          supabase.from('orders')
            .select('id, order_number, ml_order_id, status, fulfillment_amount, is_archived')
            .eq('user_id', ownerId).not('ml_order_id', 'is', null)
            .in('payment_status', ['pending', 'failed']).in('status', ['pendente', 'pendencia'])
            .gte('created_at', since).order('created_at', { ascending: false }).limit(20),
          supabase.from('notifications')
            .select('id, title, message, type, action_url, created_at')
            .eq('user_id', ownerId).eq('is_read', false)
            .order('created_at', { ascending: false }).limit(10),
        ]);
        return {
          owner_id: ownerId,
          name: nameOf(people.get(ownerId)) ?? 'Conta do sócio',
          pending_orders: (check(orders) as any[])
            .filter((o) => !o.is_archived && (o.status === 'pendencia' || o.fulfillment_amount != null))
            .map((o) => ({ id: o.id, order_number: o.order_number, ml_order_id: o.ml_order_id, status: o.status })),
          notifications: check(notifications),
        };
      }));
      return json({ success: true, accounts });
    }

    if (action === 'switch') {
      if (!UUID_RE.test(String(body.owner_id ?? ''))) return fail('Conta inválida.');
      const link = check(await supabase.from('account_collaborators')
        .select('id').eq('owner_id', body.owner_id).eq('member_id', user.id).maybeSingle()) as any;
      if (!link) return fail('Você não tem mais acesso a essa conta.');

      // Conferido a cada entrada: uma conta promovida a admin deixa de ser acessível por aqui
      const owner = (await profilesOf([body.owner_id])).get(body.owner_id);
      if (owner?.role !== 'reseller') return fail('Essa conta não está disponível.');

      const { data: target } = await supabase.auth.admin.getUserById(body.owner_id);
      if (!target?.user?.email) return fail('Essa conta não está disponível.');
      const { data: magic, error: magicError } = await supabase.auth.admin.generateLink({
        type: 'magiclink',
        email: target.user.email,
      });
      if (magicError) throw new Error(magicError.message);

      // Cliente separado: verifyOtp troca a identidade do cliente que o executa
      const minter = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_ANON_KEY') ?? '', noSession);
      const { data: minted, error: mintError } = await minter.auth.verifyOtp({
        type: 'magiclink',
        token_hash: magic.properties.hashed_token,
      });
      const session = minted?.session;
      if (mintError || !session) throw new Error(mintError?.message ?? 'Sessão não emitida');

      // Sem o registro não daria para revogar: nesse caso a sessão não é entregue
      const newSessionId = session.user.id === body.owner_id ? sessionIdOf(session.access_token) : null;
      const { error: logError } = newSessionId
        ? await supabase.from('workspace_sessions')
          .insert({ session_id: newSessionId, owner_id: body.owner_id, member_id: user.id })
        : { error: { message: 'Sessão sem identificador' } };
      if (logError) {
        await minter.auth.signOut({ scope: 'local' });
        throw new Error(logError.message);
      }

      // Rechecado após o registro: cobre uma remoção feita durante a troca
      const still = check(await supabase.from('account_collaborators')
        .update({ last_access_at: new Date().toISOString() }).eq('id', link.id).select('id')) as any[];
      if (!still.length) {
        await minter.auth.signOut({ scope: 'local' });
        return fail('Você não tem mais acesso a essa conta.');
      }

      return json({
        success: true,
        name: nameOf(owner) ?? 'Conta do sócio',
        access_token: session.access_token,
        refresh_token: session.refresh_token,
      });
    }

    return fail('Ação inválida.', 400);
  } catch (err) {
    console.error('[account-collaborators]', err);
    return fail('Não foi possível concluir. Tente novamente.', 500);
  }
});
