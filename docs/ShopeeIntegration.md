# Integração Shopee (Open Platform API v2)

## O que faz

- O parceiro conecta a loja em **Lojafy Integra → Shopee**.
- As vendas pagas na Shopee entram em **Pedidos** por push e, como garantia, por uma sincronização a cada 15 minutos.
- O produto é localizado pelo SKU (variação primeiro, depois o principal). Sem SKU correspondente, o pedido vai para **Pendência** e é liberado sozinho quando o SKU for cadastrado.
- O parceiro paga pelo botão de PIX do pedido e anexa a etiqueta emitida no Seller Centre.
- Cancelamento na Shopee: pedido não pago é cancelado; pedido já pago vai para pendência do admin.
- Só entram vendas feitas depois da conexão, para não duplicar pedidos já comprados manualmente.

**Não faz ainda:** publicar anúncios, atualizar estoque/preço, baixar etiqueta automaticamente e debitar a carteira automaticamente.

## Configurar

1. No console da Shopee Open Platform, crie o app e copie Partner ID e Partner Key de teste.
2. Em **Super Admin → Marketplaces → Shopee**, escolha *Teste (Sandbox)* e salve as credenciais.
3. Cadastre no app o **Redirect URL Domain** mostrado na tela.
4. Conecte uma loja de teste e faça uma venda de teste.
5. No console, envie o app para **Go Live** e aguarde a análise.
6. Aprovado, troque para *Produção (Brasil)* com o Partner ID e a Partner Key de produção.
7. Em **Push Mechanism → Set Push**, cadastre a **Push URL** mostrada na tela, ative `order_status_push`, `order_trackingno_push` e `shop_authorization_canceled_push`, e salve a **Push Partner Key** gerada.

Se o console tiver lista de IPs permitidos, inclua o IP da VPS (senão: `source_ip_undeclared`).

## Arquivos

| Parte | Local |
|---|---|
| Assinatura, tokens, validação de push | `supabase/functions/_shared/shopee.ts` |
| Importação de pedidos | `supabase/functions/_shared/shopeeOrders.ts` |
| Ações do painel | `supabase/functions/shopee-connect` |
| Webhook público | `supabase/functions/shopee-push` |
| Cron (15 min) | `supabase/functions/shopee-sync` |
| Banco | `supabase/migrations/20261228120000_shopee_integration.sql` |

`orders.shopee_order_id` identifica a venda importada. Não use `orders.marketplace = 'shopee'` para isso: pedidos manuais com etiqueta da Shopee também têm esse valor.

## Problemas comuns

| Sintoma | Causa provável |
|---|---|
| `error_sign` | Partner Key de outro ambiente ou relógio do servidor errado |
| Push com 401 nos logs | Push Partner Key ausente/errada ou Push URL diferente da cadastrada (`PUBLIC_SUPABASE_URL`) |
| "Autorização expirada" ao conectar | Mais de 15 min na tela da Shopee, ou login na Lojafy em outro navegador |
| Loja pede para reconectar | Autorização vencida ou cancelada no Seller Centre |
