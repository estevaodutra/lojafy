import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { callShopee } from '@/hooks/useShopeeIntegration';

/** Retorno da autorização da Shopee: troca o código (uso único) pelos tokens no servidor. */
const ShopeeCallback = () => {
  const { state } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const started = useRef(false);
  const [shopName, setShopName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return; // o StrictMode executa o efeito duas vezes
    started.current = true;
    const code = searchParams.get('code');
    const shopId = searchParams.get('shop_id');
    window.history.replaceState(null, '', '/reseller/shopee/callback/concluido'); // tira o código da barra de endereço
    callShopee<{ shop: { shop_id: number; shop_name: string | null } }>('exchange', { state, code, shop_id: shopId })
      .then(({ shop }) => {
        setShopName(shop.shop_name || `#${shop.shop_id}`);
        queryClient.invalidateQueries({ queryKey: ['shopee-integration'] });
      })
      .catch((e: Error) => setError(e.message));
  }, [queryClient, searchParams, state]);

  const loading = !shopName && !error;

  return (
    <div className="flex items-center justify-center py-16 px-4">
      <Card className="w-full max-w-md">
        <CardContent className="pt-10 pb-8 flex flex-col items-center text-center gap-4">
          {loading && <Loader2 className="h-12 w-12 animate-spin text-orange-500" />}
          {shopName && <CheckCircle2 className="h-12 w-12 text-green-600" />}
          {error && <AlertTriangle className="h-12 w-12 text-destructive" />}
          <h1 className="text-xl font-bold">
            {loading ? 'Conectando sua loja da Shopee...' : shopName ? 'Loja conectada!' : 'Não foi possível conectar'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {loading
              ? 'Não feche esta página.'
              : error ?? `A loja ${shopName} está conectada. As próximas vendas chegam automaticamente em Pedidos.`}
          </p>
          {!loading && (
            <Button className="w-full" onClick={() => navigate('/reseller/integracoes')}>Ir para Integrações</Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default ShopeeCallback;
