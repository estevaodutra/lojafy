/**
 * E-mails de login dos colaboradores ativos da conta de um parceiro.
 * Nunca lança erro: uma falha aqui não pode impedir o aviso ao titular.
 */
export async function collaboratorEmails(supabase: any, ownerId: string | null | undefined): Promise<string[]> {
  if (!ownerId) return [];
  try {
    const { data, error } = await supabase
      .from('account_collaborators')
      .select('member_id')
      .eq('owner_id', ownerId)
      .not('member_id', 'is', null);
    if (error) throw error;
    const emails = await Promise.all((data ?? []).map(async (c: { member_id: string }) => {
      const { data: found } = await supabase.auth.admin.getUserById(c.member_id);
      return found?.user?.email?.trim().toLowerCase() as string | undefined;
    }));
    return [...new Set(emails.filter((e): e is string => !!e && e.includes('@')))];
  } catch (err) {
    console.warn('[collaborators] Falha ao buscar e-mails dos colaboradores:', err);
    return [];
  }
}
