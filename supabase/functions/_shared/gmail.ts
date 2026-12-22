// Envio de e-mail via Gmail API (OAuth 2.0 com refresh token).
// Secrets necessários nas Edge Functions:
//   GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_SENDER_EMAIL
// O refresh token precisa do escopo https://www.googleapis.com/auth/gmail.send

let cachedToken: { value: string; expiresAt: number } | null = null;

export function isGmailConfigured(): boolean {
  return !!(
    Deno.env.get('GMAIL_CLIENT_ID') &&
    Deno.env.get('GMAIL_CLIENT_SECRET') &&
    Deno.env.get('GMAIL_REFRESH_TOKEN') &&
    Deno.env.get('GMAIL_SENDER_EMAIL')
  );
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: Deno.env.get('GMAIL_CLIENT_ID') ?? '',
      client_secret: Deno.env.get('GMAIL_CLIENT_SECRET') ?? '',
      refresh_token: Deno.env.get('GMAIL_REFRESH_TOKEN') ?? '',
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Gmail OAuth falhou (${res.status}): ${data.error_description || data.error || 'sem detalhes'}`);
  }
  cachedToken = { value: data.access_token, expiresAt: Date.now() + Number(data.expires_in ?? 3000) * 1000 };
  return cachedToken.value;
}

function b64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function encodeHeader(value: string): string {
  // RFC 2047 para acentos/emoji em assunto e nome
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${b64(value)}?=`;
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function sendGmail(params: {
  to: string;
  subject: string;
  html: string;
  fromName?: string;
  replyTo?: string | null;
}): Promise<{ id: string }> {
  if (!isGmailConfigured()) throw new Error('Gmail não configurado (GMAIL_* ausentes nas Edge Functions)');

  const sender = Deno.env.get('GMAIL_SENDER_EMAIL')!;
  const from = params.fromName ? `${encodeHeader(params.fromName)} <${sender}>` : sender;
  const boundary = `lojafy_${crypto.randomUUID()}`;

  const lines = [
    `From: ${from}`,
    `To: ${params.to}`,
    ...(params.replyTo ? [`Reply-To: ${params.replyTo}`] : []),
    `Subject: ${encodeHeader(params.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64(htmlToText(params.html)),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64(params.html),
    `--${boundary}--`,
  ];

  const raw = b64(lines.join('\r\n')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const token = await getAccessToken();

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Gmail send falhou (${res.status}): ${data?.error?.message || JSON.stringify(data).slice(0, 300)}`);
  }
  return { id: data.id };
}
