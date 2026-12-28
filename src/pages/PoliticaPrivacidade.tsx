import { useEffect, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { useStoreConfig } from '@/hooks/useStoreConfig';
import { COMPANY } from '@/lib/company';

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <Card className="mb-8">
    <CardHeader>
      <CardTitle>{title}</CardTitle>
    </CardHeader>
    <CardContent className="space-y-4 text-muted-foreground">{children}</CardContent>
  </Card>
);

const List = ({ items }: { items: ReactNode[] }) => (
  <ul className="list-disc space-y-2 pl-6">
    {items.map((item, index) => <li key={index}>{item}</li>)}
  </ul>
);

const PoliticaPrivacidade = () => {
  useDocumentTitle('Política de Privacidade');
  const { config } = useStoreConfig();
  const email = config?.company_email;

  useEffect(() => { window.scrollTo(0, 0); }, []);

  const contact = (
    <>
      {email && <>pelo e-mail <a href={`mailto:${email}`} className="text-primary underline">{email}</a> ou </>}
      pela página <Link to="/contato" className="text-primary underline">Fale Conosco</Link>
    </>
  );

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="container mx-auto px-4 py-8">
        <div className="mx-auto max-w-4xl">
          <div className="mb-12 text-center">
            <h1 className="mb-4 text-4xl font-bold text-foreground">Política de Privacidade</h1>
            <p className="text-muted-foreground">Última atualização: 28 de dezembro de 2026</p>
          </div>

          <Section title="1. Quem somos">
            <p>
              A Lojafy é operada por {COMPANY.legalName}, CNPJ {COMPANY.cnpj}. Esta política explica como tratamos
              dados pessoais na plataforma, conforme a Lei Geral de Proteção de Dados (Lei nº 13.709/2018, LGPD).
            </p>
            <p>
              Somos responsáveis pelos dados das contas da plataforma. Quanto aos dados de compradores recebidos dos
              marketplaces, nós os tratamos para prestar o serviço ao vendedor que conectou a loja.
            </p>
          </Section>

          <Section title="2. Dados que tratamos">
            <List items={[
              <><strong>Cadastro:</strong> nome, e-mail, telefone, CPF e endereço, quando informados.</>,
              <><strong>Pedidos e pagamentos:</strong> produtos, valores, situação do pagamento, endereço de entrega, etiqueta e rastreio.</>,
              <><strong>Marketplaces conectados:</strong> identificação da loja, autorizações de acesso, anúncios e pedidos, conforme a integração.</>,
              <><strong>Compradores dos marketplaces:</strong> nome ou apelido, telefone e endereço de entrega, na forma em que o marketplace os fornece, inclusive mascarados.</>,
              <><strong>Atendimento:</strong> mensagens e arquivos enviados ao suporte.</>,
              <><strong>Uso e segurança:</strong> registros de acesso e de operações do sistema.</>,
            ]} />
          </Section>

          <Section title="3. Para que usamos">
            <List items={[
              'Criar e manter sua conta e prestar os serviços contratados.',
              'Importar vendas, processar pagamentos, separar, enviar e acompanhar pedidos.',
              'Enviar avisos sobre a conta e os pedidos e prestar suporte.',
              'Prevenir fraudes, proteger a plataforma e corrigir falhas.',
              'Cumprir obrigações legais e exercer direitos.',
            ]} />
            <p>
              Tratamos os dados para executar o contrato, cumprir a lei, atender a interesses legítimos ou com o seu
              consentimento, conforme o caso.
            </p>
          </Section>

          <Section title="4. Integração com a Shopee e outros marketplaces">
            <List items={[
              'O acesso à loja só começa depois que o próprio vendedor o autoriza na página do marketplace. Não pedimos a senha dele.',
              'Usamos os dados da Shopee para importar pedidos, relacionar os itens ao catálogo e apoiar pagamento, separação e envio.',
              'Não vendemos dados de compradores nem os usamos para enviar publicidade a eles.',
              'O vendedor pode desconectar a Shopee em Lojafy Integra ou revogar a autorização na própria Shopee. Ao desconectar pela Lojafy, apagamos os códigos de acesso à loja e deixamos de importar vendas.',
              'Pedidos já importados permanecem no histórico, conforme a seção 7.',
            ]} />
          </Section>

          <Section title="5. Com quem compartilhamos">
            <p>Compartilhamos apenas o necessário com:</p>
            <List items={[
              'fornecedores e transportadoras, para separar e entregar pedidos;',
              'o Mercado Pago, para processar pagamentos;',
              'os marketplaces que o usuário conectar;',
              'prestadores de hospedagem, automação, envio de mensagens e inteligência artificial usados em recursos da plataforma, como o atendimento automático;',
              'autoridades, quando a lei exigir.',
            ]} />
            <p>Alguns prestadores podem tratar dados fora do Brasil. Não vendemos dados pessoais.</p>
          </Section>

          <Section title="6. Segurança">
            <p>
              Usamos conexão criptografada, controle de acesso por perfil e restrição de acesso às credenciais das
              integrações. Nenhum sistema é totalmente imune a riscos. Se ocorrer um incidente relevante, faremos as
              comunicações exigidas por lei.
            </p>
          </Section>

          <Section title="7. Por quanto tempo guardamos">
            <p>
              Mantemos os dados enquanto forem necessários para prestar o serviço, cumprir obrigações legais e fiscais,
              resolver disputas e prevenir fraudes. Depois disso, eles são excluídos ou anonimizados.
            </p>
          </Section>

          <Section title="8. Cookies e armazenamento local">
            <p>
              Usamos o armazenamento do navegador para manter o login, o carrinho, os favoritos e suas preferências. Ao
              limpá-lo, você pode precisar entrar novamente e perder itens salvos.
            </p>
          </Section>

          <Section title="9. Seus direitos">
            <p>
              Você pode pedir confirmação do tratamento, acesso, correção, portabilidade, anonimização ou exclusão dos
              dados, informações sobre compartilhamento e a revogação do consentimento, nos limites da LGPD.
            </p>
            <p>
              Para isso, fale conosco {contact}. Podemos confirmar sua identidade antes de atender. Você também pode
              recorrer à Autoridade Nacional de Proteção de Dados (ANPD).
            </p>
          </Section>

          <Section title="10. Alterações e contato">
            <p>
              Podemos atualizar esta política. A data no início da página indica a versão em vigor. Dúvidas sobre
              privacidade podem ser enviadas {contact}.
            </p>
          </Section>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default PoliticaPrivacidade;
