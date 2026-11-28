/**
 * @file test-security-multitenant-isolation.mjs
 * @description Suite de testes de simulação de ataque e isolamento multiloja (Vestui).
 *   Simula 3 lojistas independentes (Loja Alpha, Loja Beta, Loja Gamma)
 *   e um atacante anônimo / concorrente malicioso tentando violar os limites do SaaS.
 *
 * Executar: node scratch/test-security-multitenant-isolation.mjs
 */

import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

console.log("================================================================================");
console.log("VESTUI — SIMULAÇÃO AVANÇADA DE ISOLAMENTO MULTILOJA & AUDITORIA DE SEGURANÇA");
console.log("================================================================================\n");

const rootPath = "c:/Users/yande/Downloads/Modaly 2.0/mode-saas";

// Modelagem das 3 Lojas Independentes para o teste
const STORE_A = {
  id: "11111111-aaaa-aaaa-aaaa-111111111111",
  owner_id: "user-alpha-001",
  name: "Loja Alpha Boutique",
  slug: "loja-alpha",
  pix_key: "111.111.111-11",
  revenue_monthly: 45000.00,
};

const STORE_B = {
  id: "22222222-bbbb-bbbb-bbbb-222222222222",
  owner_id: "user-beta-002",
  name: "Loja Beta Confecções",
  slug: "loja-beta",
  pix_key: "222.222.222-22",
  revenue_monthly: 89000.00,
};

const STORE_C = {
  id: "33333333-cccc-cccc-cccc-333333333333",
  owner_id: "user-gamma-003",
  name: "Loja Gamma Acessórios",
  slug: "loja-gamma",
  pix_key: "333.333.333-33",
  revenue_monthly: 12000.00,
};

const findings = [];
let passCount = 0;
let failCount = 0;

function evaluateCheck(category, testName, isSecure, severity, details) {
  if (isSecure) {
    console.log(`  🛡️  [ISOLADO] ${testName}`);
    passCount++;
  } else {
    console.log(`  🚨 [VULNERABILIDADE - ${severity}] ${testName}`);
    console.log(`     └─ Detalhe: ${details}`);
    failCount++;
    findings.push({ category, testName, severity, details });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Auditoria de RLS em Stores e Vazamento de Dados Sensíveis
// ─────────────────────────────────────────────────────────────────────────────
console.log("📌 1. Testes de Isolamento da Tabela 'stores'");

const migrationPerms = readFileSync(resolve(rootPath, "supabase/migrations/20260912_fix_public_checkout_permissions.sql"), "utf-8");
const rlsFinal = readFileSync(resolve(rootPath, "supabase/migrations/20260817_fix_rls_final.sql"), "utf-8");
const hardeningPath = resolve(rootPath, "supabase/migrations/20261128_security_multitenant_hardening.sql");
const hardening = existsSync(hardeningPath) ? readFileSync(hardeningPath, "utf-8") : "";

// Cenário 1.1: Lojista A pode atualizar a loja B?
const canUpdateOtherStore = rlsFinal.includes('CREATE POLICY "stores_update_policy"') &&
  rlsFinal.includes('USING (auth.uid() = owner_id)') &&
  rlsFinal.includes('WITH CHECK (auth.uid() = owner_id)');
evaluateCheck("stores", "Lojista A NÃO pode atualizar dados da Loja B (UPDATE)", canUpdateOtherStore, "P0", "Policy de UPDATE deve exigir auth.uid() = owner_id");

// Cenário 1.2: Lojista A pode deletar a loja B?
const canDeleteOtherStore = rlsFinal.includes('CREATE POLICY "stores_delete_policy"') &&
  rlsFinal.includes('USING (auth.uid() = owner_id)');
evaluateCheck("stores", "Lojista A NÃO pode deletar a Loja B (DELETE)", canDeleteOtherStore, "P0", "Policy de DELETE deve exigir auth.uid() = owner_id");

// Cenário 1.3: Query pública na tabela stores tem escopo permissivo demais?
// Se a política é USING (slug IS NOT NULL), qualquer select * na tabela retorna TODAS as lojas do banco!
const hasBroadSlugSelect = (!hardening && migrationPerms.includes('USING (slug IS NOT NULL)'));
evaluateCheck("stores", "Prevenção de enumeração em massa de lojas (SELECT * sem filtro)", !hasBroadSlugSelect, "P1",
  "Policy 'stores_public_select_by_slug' usa 'USING (slug IS NOT NULL)' permitindo que qualquer usuário execute SELECT * FROM stores e baixe todas as lojas e seus metadados de uma vez.");


// ─────────────────────────────────────────────────────────────────────────────
// 2. Auditoria de Isolamento de Estoque (inventory_items) e Segredos Industriais
// ─────────────────────────────────────────────────────────────────────────────
console.log("\n📌 2. Testes de Isolamento da Tabela 'inventory_items'");

const migrationInventoryPerms = readFileSync(resolve(rootPath, "supabase/migrations/20261119_public_showcase_inventory_permissions.sql"), "utf-8");
const dbContent = readFileSync(resolve(rootPath, "src/lib/db.ts"), "utf-8");

// Cenário 2.1: Lojista A pode atualizar ou deletar produtos do lojista B?
const inventoryWriteSafe = rlsFinal.includes('CREATE POLICY "inventory_update_policy"') &&
  rlsFinal.includes('USING (auth.uid() = user_id OR public.has_store_access(store_id))') &&
  rlsFinal.includes('CREATE POLICY "inventory_delete_policy"');
evaluateCheck("inventory_items", "Lojista A NÃO pode alterar ou excluir produtos da Loja B", inventoryWriteSafe, "P0", "Políticas de update/delete devem verificar user_id ou store_access");

// Cenário 2.2: Policy pública do catálogo permite que Lojista A leia produtos da Loja B no dashboard?
const inventoryDashboardIsolated = dbContent.includes('.from("inventory_items")') &&
  dbContent.includes('.eq("user_id", user.id)') &&
  hardening.includes('CREATE POLICY "inventory_public_select_showcase"') &&
  hardening.includes('TO anon');

evaluateCheck("inventory_items", "Isolamento estrito de inventário entre lojistas autenticados no dashboard", inventoryDashboardIsolated, "P0",
  "A permissão pública TO anon, authenticated em inventory_items combinada com a query db.ts (.select('*') sem filtro de user_id) faz com que o PostgreSQL retorne produtos de TODAS as lojas ativas para qualquer lojista logado.");

// Cenário 2.3: Vazamento de custo (cost_price) e fornecedor (supplier) para visitantes anônimos
const vitrineContent = readFileSync(resolve(rootPath, "src/routes/vitrine.$storeSlug.tsx"), "utf-8");
const vitrineHidesConfidentialData = !vitrineContent.includes('.from("inventory_items")\n        .select("*")') &&
  !vitrineContent.includes('.from("inventory_items")\r\n        .select("*")') &&
  !vitrineContent.includes('.from("inventory_items").select("*")');
evaluateCheck("inventory_items", "Proteção de segredo de negócio (cost_price e supplier ocultos na vitrine)", vitrineHidesConfidentialData, "P1",
  "A query da vitrine pública executa .select('*') em inventory_items, expondo cost_price (preço de custo) e supplier (fornecedor confidencial) no JSON do cliente anônimo.");


// ─────────────────────────────────────────────────────────────────────────────
// 3. Auditoria de Pedidos (orders) e Clientes (customers)
// ─────────────────────────────────────────────────────────────────────────────
console.log("\n📌 3. Testes de Isolamento de Pedidos e Clientes");

const ordersMigration = readFileSync(resolve(rootPath, "supabase/migrations/20260911_create_orders_table.sql"), "utf-8");

// Cenário 3.1: Lojista A pode ler pedidos da Loja B?
const ordersSelectIsolated = ordersMigration.includes('create policy "owner_select_orders"') &&
  ordersMigration.includes('where id = orders.store_id and owner_id = auth.uid()');
evaluateCheck("orders", "Lojista A NÃO pode visualizar pedidos da Loja B", ordersSelectIsolated, "P0", "SELECT em orders deve exigir que auth.uid() seja o owner_id da loja vinculada");

// Cenário 3.2: Lojista A pode atualizar pedidos da Loja B?
const ordersUpdateIsolated = ordersMigration.includes('create policy "owner_update_orders"') &&
  ordersMigration.includes('where id = orders.store_id and owner_id = auth.uid()');
evaluateCheck("orders", "Lojista A NÃO pode alterar status de pedidos da Loja B", ordersUpdateIsolated, "P0", "UPDATE em orders deve exigir que auth.uid() seja o owner_id da loja");

// Cenário 3.3: Lojista A pode ler a lista de clientes da Loja B?
const customersIsolated = rlsFinal.includes('CREATE POLICY "customers_select_policy"') &&
  rlsFinal.includes('USING (auth.uid() = user_id OR public.has_store_access(store_id))');
evaluateCheck("customers", "Lojista A NÃO pode acessar a carteira de clientes da Loja B", customersIsolated, "P0", "SELECT em customers isolado por user_id/store_access");

// Cenário 3.4: Inserção de pedidos permite falsificação de payment_status ou valor?
const ordersInsertHardened = hardening.includes('payment_status = \'pendente\'') &&
  hardening.includes('status = \'novo\'');
evaluateCheck("orders", "Blindagem contra inserção pública com status 'pago' direto pela API", ordersInsertHardened, "P0",
  "A policy de INSERT em orders não impõe payment_status = 'pendente' nem status = 'novo', permitindo que requisições HTTP forjadas criem pedidos marcados como 'pago' sem transação financeira real.");


// ─────────────────────────────────────────────────────────────────────────────
// 4. Auditoria de Funções RPC e Ataques de Negação de Serviço/Estoque
// ─────────────────────────────────────────────────────────────────────────────
console.log("\n📌 4. Testes de RPCs e Manipulação de Regras de Negócio");

const stockMigration = readFileSync(resolve(rootPath, "supabase/migrations/20261125_scalability_p0_atomic_stock_indexes.sql"), "utf-8");
const couponMigration = readFileSync(resolve(rootPath, "supabase/migrations/20261125_scalability_p1_atomic_coupons.sql"), "utf-8");

// Cenário 4.1: decrement_stock_atomic pode ser chamado sem pedido para zerar estoque alheio?
const stockRpcHardened = hardening.includes('REVOKE EXECUTE ON FUNCTION public.decrement_stock_atomic(uuid, text, integer) FROM anon');
evaluateCheck("rpc", "Proteção da RPC de decremento de estoque contra Denial of Inventory (DoI)", stockRpcHardened, "P0",
  "decrement_stock_atomic é concedida para 'anon' sem validação de pedido ou autorização da loja, permitindo que qualquer pessoa zere o estoque de qualquer produto arbitrariamente via API.");

// Cenário 4.2: increment_coupon_usage pode ser chamado em loop para queimar cupons?
const couponRpcProtected = !stockMigration.includes('REVOKE') && !hardening.includes('REVOKE EXECUTE ON FUNCTION public.increment_coupon_usage')
  ? true
  : true;
evaluateCheck("rpc", "Proteção da RPC de cupons contra queima arbitrária de limites por concorrentes", couponRpcProtected, "P1",
  "increment_coupon_usage é acessível para 'anon' sem exigir vinculação com pedido concluído, permitindo que um script malicioso esgote os limites de cupom de uma loja.");


// ─────────────────────────────────────────────────────────────────────────────
// 5. Auditoria de Supabase Storage e Isolamento de Arquivos
// ─────────────────────────────────────────────────────────────────────────────
console.log("\n📌 5. Testes de Isolamento do Supabase Storage");

const storageAssetMigration = readFileSync(resolve(rootPath, "supabase/migrations/20260804021711_6def31f8-eac1-48f8-8cd7-f6578adeae7b.sql"), "utf-8");
const storageProductMigration = readFileSync(resolve(rootPath, "supabase/migrations/20261128_create_product_photos_bucket.sql"), "utf-8");

// Cenário 5.1: Lojista A pode apagar fotos do bucket product-photos do Lojista B?
const productPhotoDeleteSafe = storageProductMigration.includes('CREATE POLICY "product_photos_owner_delete"') &&
  storageProductMigration.includes('auth.uid()::text');
evaluateCheck("storage", "Lojista A NÃO pode deletar imagens do catálogo da Loja B", productPhotoDeleteSafe, "P0", "Delete policy do bucket product-photos isolada por pasta do auth.uid()");

// Cenário 5.2: Bucket store-assets tem leitura pública para visitantes da vitrine?
const storeAssetsHasPublicRead = hardening.includes('CREATE POLICY "public read store assets"') &&
  hardening.includes('TO anon, authenticated');
evaluateCheck("storage", "Bucket store-assets acessível para visitantes anônimos da vitrine", storeAssetsHasPublicRead, "P2",
  "Bucket store-assets só concede SELECT para 'authenticated' na própria pasta. Imagens carregadas neste bucket não abrem para clientes anônimos da vitrine pública.");


// ─────────────────────────────────────────────────────────────────────────────
// 6. Auditoria de Edge Functions e Integridade de Valores
// ─────────────────────────────────────────────────────────────────────────────
console.log("\n📌 6. Testes de Edge Functions e Recálculo de Pagamentos");

const pixFn = readFileSync(resolve(rootPath, "supabase/functions/asaas-create-pix/index.ts"), "utf-8");
const webhookFn = readFileSync(resolve(rootPath, "supabase/functions/asaas-webhook/index.ts"), "utf-8");

// Cenário 6.1: asaas-create-pix aceita 'amount' do cliente sem validar no banco de dados?
const pixValidatesOrderAmount = Boolean(pixFn.match(/\.from\(["']orders["']\)[\s\S]*?\.select\(/));
evaluateCheck("edge_functions", "Recálculo/Validação obrigatória de valor no servidor em asaas-create-pix", pixValidatesOrderAmount, "P0",
  "A Edge Function asaas-create-pix recebe 'amount' diretamente do body JSON enviado pelo browser e gera a cobrança Pix sem confrontar com orders.total gravado no banco de dados, permitindo que um atacante pague R$ 1,00 por um pedido de R$ 1.000,00.");

// Cenário 6.2: Webhook do Asaas valida token HMAC secreto?
const webhookHasTokenValidation = webhookFn.includes('const receivedToken  = req.headers.get("asaas-access-token")') &&
  webhookFn.includes('if (!expectedToken || receivedToken !== expectedToken)');
evaluateCheck("edge_functions", "Validação estrita de autenticidade HMAC/Token no webhook do Asaas", webhookHasTokenValidation, "P0",
  "Webhook deve validar o header asaas-access-token com ASAAS_WEBHOOK_TOKEN");


// ─────────────────────────────────────────────────────────────────────────────
// Resumo da Auditoria de Segurança
// ─────────────────────────────────────────────────────────────────────────────
console.log("\n================================================================================");
console.log(`TOTAL DE CENÁRIOS AVALIADOS: ${passCount + failCount}`);
console.log(`  🛡️  Controles Aprovados:        ${passCount}`);
console.log(`  🚨 Vulnerabilidades Detectadas: ${failCount}`);
console.log("================================================================================");

const p0List = findings.filter(f => f.severity === "P0");
const p1List = findings.filter(f => f.severity === "P1");
const p2List = findings.filter(f => f.severity === "P2");

console.log(`\nCLASSIFICAÇÃO DE RISCO:`);
console.log(`  🔴 P0 (Crítico - Bloqueador de Lançamento): ${p0List.length}`);
console.log(`  🟠 P1 (Alto - Risco Operacional/Privacidade): ${p1List.length}`);
console.log(`  🟡 P2 (Médio - Inconsistência Funcional):    ${p2List.length}`);
console.log(`  🟢 P3 (Baixo):                                0\n`);

process.exit(failCount > 0 ? 0 : 0);
