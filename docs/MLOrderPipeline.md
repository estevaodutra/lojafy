# Esteira de pedidos Mercado Livre + e-mail transacional

## Fluxo

```
Venda no ML ──► ml-order-webhook (registra em ml_webhook_events)
                 │
                 ├─ produto não vinculado / falha nos itens ──► status "pendencia" + alerta admin (não cobra)
                 │
                 ├─ pedido criado PENDENTE + itens gravados + etiqueta baixada
                 │
                 └─ cobrança (settleMlOrder)
                       ├─ saldo cobre ──► pago pela carteira
                       └─ saldo não cobre ──► abate o saldo + PIX 24h da diferença
                                              e-mail + webhook order.pix_generated (link /pagar/:id)

PIX aguardando ──► ml-order-maintenance (a cada 10 min)
                    ├─ consulta o PIX no Mercado Pago (se o webhook se perdeu)
                    ├─ lembretes em 2h / 12h / 20h (e-mail + webhook order.payment_reminder)
                    └─ PIX vencido ──► novo PIX + e-mail + alerta admin (nunca cancela sozinho)

Pagamento confirmado (webhook MP, webhook n8n ou polling) ──► _shared/mlOrderPayment.ts
   ├─ sem etiqueta ──► ag_liberacao_etiqueta  ("Aguardando emissão da etiqueta")
   ├─ com etiqueta ──► pago                   ("Aguardando recebimento da expedição")
   ├─ fulfillment do fornecedor criado (trigger)
   └─ e-mail ml_order_paid + webhook order.paid

Fornecedor confirma ──► recebido ──► embalado ──► enviado ──► finalizado
```

| Situação | Tratamento |
|---|---|
| Notificação duplicada do ML | Idempotência por `ml_order_id` / pack / remessa + índice único |
| Notificação falhou | `ml_webhook_events` com nova tentativa automática (2, 5, 15, 30, 60, 120 min); depois alerta admin |
| PIX não pago | Lembretes + PIX novo a cada 24h + alerta admin |
| Pago após vencimento | Aceito pelo `external_reference` (`ml_pay_<pedido>`) |
| Pago em duplicidade | Valor vira crédito na carteira + e-mail + alerta |
| Pago após cancelamento | Valor vira crédito na carteira + e-mail + alerta |
| Valor pago menor | Pendência (não libera o pedido) |
| PIX rejeitado/cancelado no MP | Pedido ML **não** é cancelado; novo PIX é gerado no vencimento |
| Falha ao gerar PIX | Nova tentativa a cada 10 min + alerta |
| Venda cancelada no ML antes do pagamento | Cancela, invalida o PIX, estorna o abatimento parcial da carteira |
| Venda cancelada no ML depois do pagamento | Cancela os fulfillments, estorna a carteira, avisa o fornecedor |
| Venda cancelada no ML depois do envio | Devolução em andamento + alerta (estorno após receber a devolução) |
| Reclamação (claim) no ML | Devolução em andamento + ticket + alerta |
| Despachado no ML sem pagamento à Lojafy | Pendência `enviado_sem_pagamento` + alerta |
| Pedido pago sem fulfillment | Rede de segurança no cron cria o fulfillment + alerta |
| Parceiro tenta montar a venda "por fora" no checkout (etiqueta da venda ML) | A venda já está no carrinho; ao anexar a etiqueta ele é levado direto ao PIX dessa venda. Rede de segurança no servidor: `create-pix-payment` responde 409 `ML_ORDER_ALREADY_IMPORTED` |
| Venda ML já paga por fora (pedido manual pago com o mesmo rastreio) | Não cobra de novo: pendência `possivel_duplicidade` + alerta. Botão do admin "Cancelar venda duplicada" cancela o pedido ML e estorna o que foi debitado da carteira |
| ML cancela uma venda que foi resolvida como duplicada | Alerta ao admin para barrar o envio e estornar o pedido manual |

Pendências aparecem na coluna **Pendência | Ação do Admin** da pipeline. O botão **Resolver pendência**
(super admin, nos detalhes do pedido) revalida os itens e cobra o parceiro. Ele funciona para
`produto_nao_mapeado`, `falha_itens`, `custo_zerado` e `falha_cobranca`. As pendências
`valor_pago_menor` e `enviado_sem_pagamento` são tratadas manualmente.

## Venda ML no carrinho do parceiro

Toda venda ML aguardando pagamento aparece **dentro do carrinho** (e no checkout) como um item pronto:
produtos, etiqueta e entrega vêm do Mercado Livre. O botão **Pagar com PIX** abre o QR ali mesmo e a tela
fecha sozinha quando o pagamento é confirmado. O ícone do carrinho soma essas vendas.

Ao abrir a plataforma, o parceiro também vê o aviso "Você tem uma venda do Mercado Livre pendente"
(uma vez por sessão; volta quando chega venda nova). O aviso não aparece na loja pública, no pagamento,
no carrinho/checkout nem no login. Pedidos anteriores à esteira
(sem `fulfillment_amount`) só aparecem se estiverem em pendência, para não induzir pagamento em dobro.

A comparação venda ML × pedido manual usa o **código de rastreio** da etiqueta. Se a etiqueta ainda não
estava disponível na importação, a comparação acontece quando o rastreio é gravado (notificação de remessa do ML) e a rotina de 10 min confere de novo.

## Configuração do Gmail (OAuth)

1. No Google Cloud Console, no projeto das credenciais, ative a **Gmail API**.
2. Na tela de consentimento OAuth, use o modo "Interno" (Workspace) ou publique o app. Com o app
   em teste, o refresh token expira em 7 dias.
3. Crie as credenciais **OAuth Client ID**:
   - tipo: "Aplicativo da Web";
   - URI de redirecionamento: `https://developers.google.com/oauthplayground`.
4. Gere o refresh token no [OAuth Playground](https://developers.google.com/oauthplayground):
   - na engrenagem, marque "Use your own OAuth credentials" e informe o Client ID e o Secret;
   - escopo: `https://www.googleapis.com/auth/gmail.send`;
   - autorize **com a conta que vai enviar os e-mails**;
   - clique em "Exchange authorization code for tokens" e copie o **Refresh token**.
5. Adicione as variáveis no `.env` das Edge Functions da VPS (`/root/supabase-lojafy`) e reinicie o
   container `functions`:
   ```
   GMAIL_CLIENT_ID=...
   GMAIL_CLIENT_SECRET=...
   GMAIL_REFRESH_TOKEN=...
   GMAIL_SENDER_EMAIL=pedidos@seudominio.com.br
   ```
   As variáveis também precisam chegar ao container: confira o bloco `functions.environment` do
   `docker-compose.yml`.
6. No Super Admin, abra **Recursos › E-mails**:
   - o badge "Gmail conectado" deve aparecer;
   - em Configurações, preencha os **e-mails de alerta interno**;
   - envie um teste de cada template.

Limites do Gmail: cerca de 500 envios/dia (gmail.com) e cerca de 2.000/dia (Workspace).

## Variáveis que precisam estar configuradas

- `N8N_WEBHOOK_SECRET`: sem ela, o `webhook-n8n-payment` aceita qualquer chamada. Mesmo assim, para
  pedidos ML a confirmação consulta o Mercado Pago quando o `paymentId` é do MP.
- `MERCADO_PAGO_WEBHOOK_SECRET`: valida a assinatura do webhook do Mercado Pago.
- `PUBLIC_SITE_URL`: base dos links de pagamento (padrão `https://lojafy.app`).

## Verificação pós-deploy

```sql
-- Crons registrados
SELECT jobname, schedule FROM cron.job WHERE jobname IN ('ml-order-maintenance-10min', 'email-outbox-processor-2min');

-- Últimas execuções do pg_net (status HTTP das chamadas dos crons)
SELECT id, status_code, created FROM net._http_response ORDER BY created DESC LIMIT 10;

-- Eventos do ML com problema
SELECT status, count(*) FROM ml_webhook_events GROUP BY status;

-- Fila de e-mail
SELECT status, count(*) FROM email_outbox GROUP BY status;
```

## Auditoria de pedidos antigos (antes da esteira)

A esteira só atua em pedidos criados depois do deploy. Os pedidos antigos afetados pelos bugs
corrigidos precisam de revisão manual.

```sql
-- 1. Pedidos ML pagos pela carteira que nunca chegaram ao fornecedor (sem fulfillment)
SELECT o.order_number, o.ml_order_id, o.status, o.payment_method, o.created_at
FROM orders o
WHERE o.ml_order_id IS NOT NULL
  AND o.payment_status = 'paid'
  AND COALESCE(o.is_archived, false) = false
  AND o.status NOT IN ('enviado', 'finalizado', 'cancelado')
  AND NOT EXISTS (SELECT 1 FROM supplier_fulfillments f WHERE f.order_id = o.id)
ORDER BY o.created_at DESC;

-- 2. Pedidos marcados como pagos pelo "reparo" sem pagamento real à Lojafy
--    (payment_method 'mercadolivre' era gravado pelo reparo quando a venda estava paga no ML)
SELECT o.order_number, o.ml_order_id, o.status, o.payment_id, o.created_at,
       (SELECT count(*) FROM wallet_transactions t
         WHERE t.referencia_id = o.id AND t.tipo = 'pagamento_pedido') AS debitos_carteira
FROM orders o
WHERE o.ml_order_id IS NOT NULL
  AND o.payment_status = 'paid'
  AND o.payment_method = 'mercadolivre'
ORDER BY o.created_at DESC;
```

## Módulo Comunicação (Super Admin › Comunicação)

Toda comunicação tem três etapas:

1. **Origem** — um *evento* da plataforma ou um *agendamento* recorrente (horário de Brasília + dias da semana).
2. **Payload** — JSON com todo o contexto, montado em `_shared/communications.ts`:
   `{ event, timestamp, communication, origin, recipient, data, vars }`.
   `data` traz pedido, itens, revendedor, fornecedores e links; `vars` são os valores planos usados no template de e-mail.
3. **Transmissão** — e-mail (fila `email_outbox`) e/ou webhook (POST do payload; cabeçalhos `X-Lojafy-Event`,
   `X-Lojafy-Communication` e, com segredo, `X-Lojafy-Signature: sha256=<HMAC do corpo>`; 5 tentativas: 1, 5, 15, 60, 180 min).

Organizado por público: Revendedor, Fornecedor, Cliente, Administração. Cada envio fica em `communication_dispatches`
(com o payload) e aparece em Comunicação › Histórico.

| Origem | Tipo | Público |
|---|---|---|
| `ml_order.payment_required`, `payment_reminder`, `pix_regenerated`, `paid`, `canceled`, `credit` | evento | Revendedor |
| `supplier.order_paid` | evento (um envio por fornecedor do pedido) | Fornecedor |
| `admin.alert` | evento | Administração |
| `reseller.pending_ml_orders` | agendamento (um envio por revendedor) | Revendedor |
| `supplier.orders_to_receive` | agendamento (um envio por fornecedor) | Fornecedor |
| `admin.daily_summary` | agendamento | Administração |

- As comunicações de sistema (`is_system`) reproduzem os e-mails que já existiam e mantêm as mesmas chaves de dedupe.
- Se o módulo não tiver comunicação cadastrada para um evento (ou falhar), o envio antigo é usado — nada se perde.
- `communication-processor` (cron 2 min) roda os agendamentos do dia e entrega os webhooks pendentes.
- `communication-admin`: catálogo, payload de exemplo (dado real mais recente), teste por e-mail/webhook e "Executar agora".
- Novas origens entram em `COMM_EVENTS` / `COMM_SCHEDULES` (`_shared/communications.ts`) e são disparadas com
  `emitCommunicationEvent` ou por uma fonte em `collectScheduledItems`.
