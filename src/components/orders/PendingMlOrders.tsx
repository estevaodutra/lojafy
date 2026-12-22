import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { CheckCircle2, Clock, Copy, FileCheck2, Loader2, QrCode, ShoppingBag, Truck } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import {
  getPendingMlOrderAmount,
  PENDING_ML_ORDERS_QUERY_KEY,
  usePendingMlOrders,
  type PendingMlOrder,
} from "@/hooks/usePendingMlOrders";

const formatBRL = (value: number) =>
  value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const toImageSrc = (base64: string) =>
  base64.startsWith("data:") ? base64 : `data:image/png;base64,${base64}`;

interface PixData {
  code: string;
  base64: string | null;
  amount: number | null;
  expiresAt: string | null;
}

/**
 * PIX da venda ML direto na tela (carrinho, checkout ou aviso): gera/reaproveita o PIX
 * do pedido importado e fecha sozinho quando o pagamento é confirmado.
 */
export function MlOrderPixDialog({ order, onClose }: { order: PendingMlOrder | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [pix, setPix] = useState<PixData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paid, setPaid] = useState(false);

  // Gera (ou reaproveita) o PIX do pedido
  useEffect(() => {
    if (!order) return;
    let cancelled = false;
    setPix(null);
    setError(null);
    setPaid(false);
    setLoading(true);
    supabase.functions
      .invoke("ml-order-webhook", { body: { action: "generate_pix_for_order", order_id: order.id } })
      .then(({ data, error: fnError }) => {
        if (cancelled) return;
        if (fnError || !data?.success || !data?.pix_qr_code) {
          setError(data?.error || "Não foi possível gerar o PIX agora. Tente de novo em instantes.");
          return;
        }
        setPix({
          code: data.pix_qr_code,
          base64: data.pix_qr_code_base64 || null,
          amount: data.amount != null ? Number(data.amount) : getPendingMlOrderAmount(order),
          expiresAt: data.payment_expires_at || null,
        });
      })
      .catch(() => !cancelled && setError("Não foi possível gerar o PIX agora. Tente de novo em instantes."))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [order]);

  // Confere o pagamento a cada 5s enquanto o PIX está na tela
  useEffect(() => {
    if (!order || !pix || paid) return;
    const timer = setInterval(async () => {
      const { data } = await supabase.from("orders").select("payment_status").eq("id", order.id).maybeSingle();
      if (data?.payment_status === "paid") {
        setPaid(true);
        toast.success(`Pagamento do pedido #${order.order_number} confirmado!`);
        queryClient.invalidateQueries({ queryKey: [PENDING_ML_ORDERS_QUERY_KEY] });
        queryClient.invalidateQueries({ queryKey: ["reseller-orders"] });
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [order, pix, paid, queryClient]);

  if (!order) return null;

  const copy = async () => {
    if (!pix) return;
    await navigator.clipboard.writeText(pix.code);
    toast.success("Código PIX copiado!");
  };

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pagar venda do Mercado Livre</DialogTitle>
          <DialogDescription>
            Pedido #{order.order_number} · ML #{order.ml_order_id}
          </DialogDescription>
        </DialogHeader>

        {paid ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <CheckCircle2 className="h-12 w-12 text-emerald-600" />
            <p className="font-semibold">Pagamento confirmado!</p>
            <p className="text-sm text-muted-foreground">O pedido já seguiu para o fornecedor.</p>
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Gerando PIX...
          </div>
        ) : error ? (
          <p className="py-6 text-center text-sm text-destructive">{error}</p>
        ) : pix ? (
          <div className="space-y-4">
            {pix.amount != null && (
              <p className="text-center text-2xl font-bold">{formatBRL(pix.amount)}</p>
            )}
            {pix.base64 && (
              <img
                src={toImageSrc(pix.base64)}
                alt="QR Code PIX"
                className="mx-auto h-56 w-56 rounded-lg border bg-white p-2"
              />
            )}
            <div className="rounded-md border bg-muted/40 p-2 font-mono text-xs break-all">{pix.code}</div>
            <Button className="w-full" onClick={copy}>
              <Copy className="mr-2 h-4 w-4" /> Copiar código PIX
            </Button>
            <p className="flex items-center justify-center gap-1 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" /> Aguardando pagamento — esta tela atualiza sozinha
            </p>
          </div>
        ) : null}

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Fechar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Uma venda ML como item de carrinho: produtos, etiqueta e entrega já resolvidos pelo ML. */
function MlCartOrderCard({ order, onPay }: { order: PendingMlOrder; onPay: (o: PendingMlOrder) => void }) {
  const amount = getPendingMlOrderAmount(order);
  const inReview = order.status === "pendencia";
  const firstImage = order.items.find((i) => i.image)?.image;

  return (
    <Card className="overflow-hidden border-amber-300">
      <CardContent className="p-4">
        <div className="flex items-start gap-4">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted sm:h-20 sm:w-20">
            {firstImage ? (
              <img src={firstImage} alt={order.items[0]?.name} className="h-full w-full object-cover" />
            ) : (
              <ShoppingBag className="h-8 w-8 text-muted-foreground" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge className="bg-amber-100 text-amber-900 hover:bg-amber-100">Venda Mercado Livre</Badge>
              <span className="text-xs text-muted-foreground">
                ML #{order.ml_order_id} · Pedido #{order.order_number}
              </span>
            </div>
            {order.items.length > 0 ? (
              order.items.map((item, idx) => (
                <p key={idx} className="truncate font-medium">
                  {item.quantity}x {item.name}
                </p>
              ))
            ) : (
              <p className="font-medium">Venda #{order.ml_order_id}</p>
            )}
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="flex items-center gap-1">
                <FileCheck2 className="h-3 w-3" />
                {order.has_label ? "Etiqueta do ML já anexada" : "Etiqueta vem do ML automaticamente"}
              </span>
              <span className="flex items-center gap-1">
                <Truck className="h-3 w-3" /> Entrega preenchida pelo ML
              </span>
              <span className="flex items-center gap-1">
                <Clock className="h-3 w-3" />
                Vendido {formatDistanceToNow(new Date(order.created_at), { addSuffix: true, locale: ptBR })}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2">
            {!inReview && amount != null && <span className="text-lg font-bold">{formatBRL(amount)}</span>}
            {inReview ? (
              <Badge variant="secondary">Em análise pela equipe</Badge>
            ) : (
              <Button size="sm" onClick={() => onPay(order)}>
                <QrCode className="mr-2 h-4 w-4" /> Pagar com PIX
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Vendas do ML "dentro do carrinho": aparecem no carrinho e no checkout já prontas,
 * é só pagar. Não renderiza nada quando não há venda pendente.
 */
export function MlCartOrders({ className }: { className?: string }) {
  const { data: orders } = usePendingMlOrders();
  const [paying, setPaying] = useState<PendingMlOrder | null>(null);
  if (!orders?.length) return null;

  return (
    <section className={className}>
      <div className="mb-3">
        <h2 className="text-lg font-semibold">
          {orders.length === 1 ? "Sua venda do Mercado Livre" : `Suas ${orders.length} vendas do Mercado Livre`}
        </h2>
        <p className="text-sm text-muted-foreground">
          Já está tudo preenchido com os dados do Mercado Livre. É só pagar que o pedido segue para o fornecedor.
        </p>
      </div>
      <div className="space-y-3">
        {orders.map((order) => (
          <MlCartOrderCard key={order.id} order={order} onPay={setPaying} />
        ))}
      </div>
      <MlOrderPixDialog order={paying} onClose={() => setPaying(null)} />
    </section>
  );
}

const SEEN_KEY = "pending_ml_orders_seen";
const HIDDEN_ROUTE_PREFIXES = ["/loja/", "/pagar/", "/pagamento/", "/checkout", "/carrinho", "/auth"];

function readSeen(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(SEEN_KEY) || "[]");
  } catch {
    return [];
  }
}

/**
 * Aviso ao abrir a plataforma: "você tem uma venda do Mercado Livre pendente".
 * Aparece uma vez por sessão e volta quando chega uma venda nova.
 */
export function PendingMlOrdersModal({ enabled }: { enabled: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const hiddenRoute = HIDDEN_ROUTE_PREFIXES.some((p) => location.pathname.startsWith(p));
  const { data: orders } = usePendingMlOrders(enabled);
  const [open, setOpen] = useState(false);
  const [paying, setPaying] = useState<PendingMlOrder | null>(null);

  const unseen = useMemo(() => {
    const seen = new Set(readSeen());
    return (orders ?? []).filter((o) => !seen.has(o.id));
  }, [orders]);

  useEffect(() => {
    if (enabled && !hiddenRoute && unseen.length > 0) setOpen(true);
  }, [enabled, hiddenRoute, unseen.length]);

  const markSeen = () => {
    const ids = new Set([...readSeen(), ...(orders ?? []).map((o) => o.id)]);
    sessionStorage.setItem(SEEN_KEY, JSON.stringify([...ids]));
  };

  const close = () => {
    markSeen();
    setOpen(false);
  };

  if (!orders?.length) return null;

  return (
    <>
      <Dialog open={open && !hiddenRoute} onOpenChange={(v) => (v ? setOpen(true) : close())}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShoppingBag className="h-5 w-5 text-primary" />
              {orders.length === 1
                ? "Você tem uma venda do Mercado Livre pendente"
                : `Você tem ${orders.length} vendas do Mercado Livre pendentes`}
            </DialogTitle>
            <DialogDescription>
              Ela já está no seu carrinho com tudo preenchido (produto, etiqueta e entrega). É só pagar.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {orders.map((order) => (
              <MlCartOrderCard
                key={order.id}
                order={order}
                onPay={(o) => {
                  close();
                  setPaying(o);
                }}
              />
            ))}
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="ghost" onClick={close}>
              Depois
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                close();
                navigate("/carrinho");
              }}
            >
              Ver no carrinho
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <MlOrderPixDialog order={paying} onClose={() => setPaying(null)} />
    </>
  );
}

/**
 * Checkout: a etiqueta anexada é de uma venda ML que já está no carrinho.
 * Em vez de montar outro pedido, leva direto para o pagamento dessa venda.
 */
export function MlLabelMatchDialog({ order, onClose }: { order: PendingMlOrder | null; onClose: () => void }) {
  const [paying, setPaying] = useState<PendingMlOrder | null>(null);
  if (paying) return <MlOrderPixDialog order={paying} onClose={() => { setPaying(null); onClose(); }} />;
  if (!order) return null;
  const amount = getPendingMlOrderAmount(order);
  const inReview = order.status === "pendencia";

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShoppingBag className="h-5 w-5 text-primary" />
            Essa venda já está no seu carrinho
          </DialogTitle>
          <DialogDescription>
            A etiqueta é da venda do Mercado Livre <strong>#{order.ml_order_id}</strong>, que já está pronta no seu
            carrinho como <strong>pedido #{order.order_number}</strong>, com produto, etiqueta e entrega preenchidos.{" "}
            {inReview ? "Ela está em análise pela nossa equipe." : "É só pagar."}
          </DialogDescription>
        </DialogHeader>
        {!inReview && amount != null && (
          <p className="text-sm">
            Valor: <span className="font-semibold">{formatBRL(amount)}</span>
          </p>
        )}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="ghost" onClick={onClose}>
            Fechar
          </Button>
          {!inReview && (
            <Button onClick={() => setPaying(order)}>
              <QrCode className="mr-2 h-4 w-4" /> Pagar com PIX
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
