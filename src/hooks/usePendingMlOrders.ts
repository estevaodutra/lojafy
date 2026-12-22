import { useQuery } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";

/**
 * Vendas do Mercado Livre já importadas automaticamente que ainda aguardam ação:
 * - `pendente`: o parceiro precisa pagar (PIX gerado pela esteira);
 * - `pendencia`: em análise pela equipe — o parceiro não deve criar outro pedido.
 *
 * Elas aparecem no carrinho/checkout do parceiro já prontas (etiqueta e entrega vindas do ML),
 * para ele só pagar — sem montar um pedido novo "por fora" (pedido duplicado).
 */
export interface PendingMlOrderItem {
  name: string;
  quantity: number;
  image: string | null;
}

export interface PendingMlOrder {
  id: string;
  order_number: string;
  ml_order_id: string;
  status: "pendente" | "pendencia";
  payment_status: string;
  pix_amount: number | null;
  fulfillment_amount: number | null;
  total_amount: number | null;
  created_at: string;
  tracking_code: string | null;
  tracking_number: string | null;
  pendencia_motivo: string | null;
  has_label: boolean;
  items: PendingMlOrderItem[];
  product_names: string[];
}

type OrderRow = Omit<PendingMlOrder, "product_names" | "items" | "has_label"> & {
  is_archived: boolean | null;
  has_shipping_file: boolean | null;
  ml_label_url: string | null;
  order_items:
    | {
        quantity: number;
        product_snapshot: { name?: string; image_url?: string } | null;
        product: { name: string; image_url: string | null } | null;
      }[]
    | null;
};

const LOOKBACK_DAYS = 15; // mesma janela da rotina ml-order-maintenance

export const PENDING_ML_ORDERS_QUERY_KEY = "pending-ml-orders";

export function usePendingMlOrders(enabled = true) {
  const { user, getEffectiveUserId } = useAuth();
  const userId = user ? getEffectiveUserId() : null;

  return useQuery({
    queryKey: [PENDING_ML_ORDERS_QUERY_KEY, userId],
    enabled: !!userId && enabled,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    queryFn: async (): Promise<PendingMlOrder[]> => {
      const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString();
      // Colunas da esteira ML ainda não estão no types.ts gerado
      const { data, error } = await (supabase as unknown as SupabaseClient)
        .from("orders")
        .select(
          "id, order_number, ml_order_id, status, payment_status, pix_amount, fulfillment_amount, total_amount, created_at, tracking_code, tracking_number, pendencia_motivo, is_archived, has_shipping_file, ml_label_url, order_items(quantity, product_snapshot, product:products(name, image_url))"
        )
        .eq("user_id", userId)
        .not("ml_order_id", "is", null)
        .in("payment_status", ["pending", "failed"])
        .in("status", ["pendente", "pendencia"])
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(20);

      if (error) throw error;

      return ((data ?? []) as unknown as OrderRow[])
        .filter((o) => !o.is_archived)
        // Pedidos anteriores à esteira (sem fulfillment_amount) não recebem cobrança
        // automática: muitos já foram tratados por fora. Só aparecem se estiverem em pendência.
        .filter((o) => o.status === "pendencia" || o.fulfillment_amount != null)
        .map((o) => {
          const items: PendingMlOrderItem[] = (o.order_items ?? []).map((i) => ({
            name: i.product?.name || i.product_snapshot?.name || "Produto",
            quantity: i.quantity,
            image: i.product?.image_url || i.product_snapshot?.image_url || null,
          }));
          return {
          id: o.id,
          order_number: o.order_number,
          ml_order_id: o.ml_order_id,
          status: o.status,
          payment_status: o.payment_status,
          pix_amount: o.pix_amount,
          fulfillment_amount: o.fulfillment_amount,
          total_amount: o.total_amount,
          created_at: o.created_at,
          tracking_code: o.tracking_code,
          tracking_number: o.tracking_number,
          pendencia_motivo: o.pendencia_motivo,
          has_label: !!(o.has_shipping_file || o.ml_label_url),
          items,
          product_names: items.map((i) => `${i.quantity}x ${i.name}`),
          };
        });
    },
  });
}

/** Valor que o parceiro precisa pagar no PIX (já descontado o saldo da carteira). */
export function getPendingMlOrderAmount(order: PendingMlOrder): number | null {
  if (order.pix_amount != null && Number(order.pix_amount) > 0) return Number(order.pix_amount);
  if (order.fulfillment_amount != null) return Number(order.fulfillment_amount);
  return null;
}

/** Normaliza código de rastreio para comparação (maiúsculas, sem espaços/traços). */
export function normalizeTrackingCode(code: string | null | undefined): string {
  return (code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Procura, entre as vendas ML pendentes, a que usa o mesmo código de rastreio da etiqueta. */
export function findPendingMlOrderByTracking(
  orders: PendingMlOrder[] | undefined,
  code: string | null | undefined
): PendingMlOrder | null {
  const target = normalizeTrackingCode(code);
  if (target.length < 6 || !orders?.length) return null;
  return (
    orders.find(
      (o) =>
        normalizeTrackingCode(o.tracking_code) === target ||
        normalizeTrackingCode(o.tracking_number) === target
    ) ?? null
  );
}

/** Quantidade de vendas ML a pagar (somada no ícone do carrinho). */
export function usePendingMlCartCount() {
  const { data: orders } = usePendingMlOrders();
  return (orders ?? []).filter((o) => o.status === "pendente").length;
}
