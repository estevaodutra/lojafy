-- Endereço do rodapé = endereço da empresa que opera a Lojafy (cartão CNPJ).
-- O deploy reaplica as migrations: o filtro evita desfazer uma edição posterior no painel.
UPDATE public.store_config
SET company_address = 'Rua Pais Leme, 215, Conj 1713, Pinheiros, São Paulo - SP, CEP 05424-150'
WHERE active
  AND company_address = 'Av. Joaquim Rolla, nº 02, Bairro Quitandinha, Petrópolis - RJ';
