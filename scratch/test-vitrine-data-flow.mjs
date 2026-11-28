/**
 * @file test-vitrine-data-flow.mjs
 * @description Teste estrutural avançado do fluxo de dados da Vitrine e Configurações Vestui.
 *   Valida o contrato de dados completo de ponta a ponta:
 *   1. Presença de cupons e frete na query pública do Supabase (.select)
 *   2. Mapeamento no array pubKeys de extração segura
 *   3. Exclusão rigorosa de PII (chavePix, titularPix) da query pública
 *   4. Consumo correto de nuvemCupons e cloudFrete no CartDrawer/Checkout
 *   5. Migration e segurança RLS do bucket product-photos
 *   6. Uploader com validação de 5MB e sem fallback silencioso para Base64
 *   7. Honestidade da UI de integrações com badges "Em breve" e disclaimers
 *
 * Executar: node scratch/test-vitrine-data-flow.mjs
 */

import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

console.log("=== VESTUI — TESTE ESTRUTURAL DE FLUXO DE DADOS & SEGURANÇA ===\n");

const rootPath = "c:/Users/yande/Downloads/Modaly 2.0/mode-saas";
let totalPass = 0;
let totalFail = 0;

function runTest(suiteName, tests) {
  console.log(`📌 Suíte: ${suiteName}`);
  for (const { name, fn } of tests) {
    try {
      const res = fn();
      if (res.pass) {
        console.log(`  ✅ [PASS] ${name}`);
        totalPass++;
      } else {
        console.log(`  ❌ [FAIL] ${name} → ${res.reason}`);
        totalFail++;
      }
    } catch (e) {
      console.log(`  💥 [ERROR] ${name}: ${e.message}`);
      totalFail++;
    }
  }
  console.log("");
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Contrato da Query Pública da Vitrine (vitrine.$storeSlug.tsx)
// ─────────────────────────────────────────────────────────────────────────────
const vitrinePath = resolve(rootPath, "src/routes/vitrine.$storeSlug.tsx");
const vitrineContent = readFileSync(vitrinePath, "utf-8");

runTest("Contrato da Query Pública da Vitrine (Supabase -> Frontend)", [
  {
    name: "Query pública inclui 'metadata->cupons' no .select()",
    fn: () => {
      // Extrai o bloco .select([...]) da query de store
      const selectMatch = vitrineContent.match(/\.select\(\[\s*([\s\S]*?)\]\.join\(", "\)\)/);
      if (!selectMatch) return { pass: false, reason: "Bloco .select([...]) não localizado" };
      const selectBlock = selectMatch[1];
      const hasCupons = selectBlock.includes('"metadata->cupons"');
      return {
        pass: hasCupons,
        reason: hasCupons ? "" : "metadata->cupons ausente da lista de campos do .select()",
      };
    },
  },
  {
    name: "Query pública inclui 'metadata->frete' no .select()",
    fn: () => {
      const selectMatch = vitrineContent.match(/\.select\(\[\s*([\s\S]*?)\]\.join\(", "\)\)/);
      if (!selectMatch) return { pass: false, reason: "Bloco .select([...]) não localizado" };
      const selectBlock = selectMatch[1];
      const hasFrete = selectBlock.includes('"metadata->frete"');
      return {
        pass: hasFrete,
        reason: hasFrete ? "" : "metadata->frete ausente da lista de campos do .select()",
      };
    },
  },
  {
    name: "Array pubKeys mapeia 'cupons' e 'frete' para o objeto safeMetadata",
    fn: () => {
      const pubKeysMatch = vitrineContent.match(/const pubKeys = \[([\s\S]*?)\] as const;/);
      if (!pubKeysMatch) return { pass: false, reason: "const pubKeys não localizada" };
      const pubKeysStr = pubKeysMatch[1];
      const hasCupons = pubKeysStr.includes('"cupons"');
      const hasFrete = pubKeysStr.includes('"frete"');
      return {
        pass: hasCupons && hasFrete,
        reason: `Mapeamento incompleto em pubKeys: cupons=${hasCupons}, frete=${hasFrete}`,
      };
    },
  },
  {
    name: "Segurança LGPD: chavePix, tipoChavePix e titularPix NÃO estão no .select() público",
    fn: () => {
      const selectMatch = vitrineContent.match(/\.select\(\[\s*([\s\S]*?)\]\.join\(", "\)\)/);
      if (!selectMatch) return { pass: false, reason: "Bloco .select([...]) não localizado" };
      const selectBlock = selectMatch[1];
      const exposesChavePix = selectBlock.includes('"metadata->chavePix"') || selectBlock.includes('"chavePix"');
      const exposesTitular = selectBlock.includes('"metadata->titularPix"') || selectBlock.includes('"titularPix"');
      return {
        pass: !exposesChavePix && !exposesTitular,
        reason: "Vazamento de PII detectado no .select() da query pública da vitrine!",
      };
    },
  },
  {
    name: "CartDrawer consome frete da nuvem (storeMetadata.frete)",
    fn: () => {
      const readsCloudFrete = vitrineContent.includes('(storeMetadata as Record<string, unknown> | null)?.["frete"]');
      return {
        pass: readsCloudFrete,
        reason: "Leitura de storeMetadata['frete'] não encontrada no CartDrawer",
      };
    },
  },
  {
    name: "CartDrawer consome cupons da nuvem (storeMetadata.cupons)",
    fn: () => {
      const readsCloudCupons = vitrineContent.includes('(storeMetadata as Record<string, unknown> | null)?.["cupons"]');
      return {
        pass: readsCloudCupons,
        reason: "Leitura de storeMetadata['cupons'] não encontrada na função aplicarCupom",
      };
    },
  },
]);

// ─────────────────────────────────────────────────────────────────────────────
// 2. Storage de Imagens: Migration e Componente
// ─────────────────────────────────────────────────────────────────────────────
const migrationPath = resolve(rootPath, "supabase/migrations/20261128_create_product_photos_bucket.sql");
const uploaderPath = resolve(rootPath, "src/components/ui/image-uploader.tsx");
const uploaderContent = readFileSync(uploaderPath, "utf-8");

runTest("Armazenamento de Fotos de Produtos (Storage & RLS)", [
  {
    name: "Migration SQL para bucket 'product-photos' existe",
    fn: () => {
      const exists = existsSync(migrationPath);
      return { pass: exists, reason: `Arquivo de migration não encontrado em ${migrationPath}` };
    },
  },
  {
    name: "Migration cria bucket com limite de 5MB e tipos MIME permitidos",
    fn: () => {
      if (!existsSync(migrationPath)) return { pass: false, reason: "Migration inexistente" };
      const sql = readFileSync(migrationPath, "utf-8");
      const hasBucket = sql.includes("'product-photos'");
      const hasSizeLimit = sql.includes("5242880"); // 5 MB
      const hasMime = sql.includes("'image/jpeg'") && sql.includes("'image/webp'");
      return {
        pass: hasBucket && hasSizeLimit && hasMime,
        reason: `Configuração do bucket incompleta: bucket=${hasBucket}, 5MB=${hasSizeLimit}, mime=${hasMime}`,
      };
    },
  },
  {
    name: "Migration define RLS de leitura pública e escrita restrita ao dono da pasta",
    fn: () => {
      if (!existsSync(migrationPath)) return { pass: false, reason: "Migration inexistente" };
      const sql = readFileSync(migrationPath, "utf-8");
      const hasSelectPolicy = sql.includes("product_photos_public_select") && sql.includes("anon, authenticated");
      const hasInsertPolicy = sql.includes("product_photos_authenticated_insert") && sql.includes("auth.uid()");
      const hasDeletePolicy = sql.includes("product_photos_owner_delete");
      return {
        pass: hasSelectPolicy && hasInsertPolicy && hasDeletePolicy,
        reason: `Políticas RLS incompletas na migration: select=${hasSelectPolicy}, insert=${hasInsertPolicy}, delete=${hasDeletePolicy}`,
      };
    },
  },
  {
    name: "ImageUploader valida tamanho máximo de 5MB antes do upload",
    fn: () => {
      const checksSize = uploaderContent.includes("5 * 1024 * 1024") || uploaderContent.includes("5242880");
      return { pass: checksSize, reason: "Validação de tamanho máximo de 5MB não encontrada no uploader" };
    },
  },
  {
    name: "ImageUploader valida tipo MIME de imagem",
    fn: () => {
      const checksMime = uploaderContent.includes('file.type.startsWith("image/")');
      return { pass: checksMime, reason: "Validação de tipo MIME não encontrada no uploader" };
    },
  },
  {
    name: "ImageUploader NÃO possui fallback silencioso para Base64 em caso de erro no upload",
    fn: () => {
      // Verifica se dentro de if (uploadError) há readAsDataURL
      const uploadErrorBlock = uploaderContent.match(/if\s*\(\s*uploadError\s*\)\s*\{([\s\S]*?)\}/);
      if (!uploadErrorBlock) return { pass: false, reason: "Bloco if (uploadError) não localizado" };
      const blockCode = uploadErrorBlock[1];
      const hasSilentBase64 = blockCode.includes("readAsDataURL");
      const hasToastError = blockCode.includes("toast.error");
      return {
        pass: !hasSilentBase64 && hasToastError,
        reason: hasSilentBase64
          ? "Fallback silencioso Base64 ainda presente dentro de if (uploadError)!"
          : "Toast de erro ausente no tratamento de uploadError",
      };
    },
  },
]);

// ─────────────────────────────────────────────────────────────────────────────
// 3. UI de Integrações (loja.integracoes.tsx)
// ─────────────────────────────────────────────────────────────────────────────
const integracoesPath = resolve(rootPath, "src/routes/_authenticated/loja.integracoes.tsx");
const integracoesContent = readFileSync(integracoesPath, "utf-8");

runTest("Honestidade e Clareza da UI de Integrações", [
  {
    name: "Mercado Pago está marcado com 'emBreve: true'",
    fn: () => {
      const mpBlock = integracoesContent.match(/id:\s*"mercadopago"[\s\S]*?emBreve:\s*true/);
      return { pass: Boolean(mpBlock), reason: "Mercado Pago não possui emBreve: true em integracoesData" };
    },
  },
  {
    name: "Google Analytics 4 está marcado com 'emBreve: true'",
    fn: () => {
      const gaBlock = integracoesContent.match(/id:\s*"google_analytics"[\s\S]*?emBreve:\s*true/);
      return { pass: Boolean(gaBlock), reason: "Google Analytics 4 não possui emBreve: true em integracoesData" };
    },
  },
  {
    name: "Meta Pixel está marcado com 'emBreve: true'",
    fn: () => {
      const pixelBlock = integracoesContent.match(/id:\s*"meta_pixel"[\s\S]*?emBreve:\s*true/);
      return { pass: Boolean(pixelBlock), reason: "Meta Pixel não possui emBreve: true em integracoesData" };
    },
  },
  {
    name: "Badge 'Em breve' é renderizado para integrações não finalizadas",
    fn: () => {
      const hasBadge = integracoesContent.includes("integ.emBreve") && integracoesContent.includes("Em breve");
      return { pass: hasBadge, reason: "Renderização condicional do badge 'Em breve' não encontrada" };
    },
  },
  {
    name: "Modal do Mercado Pago exibe aviso informativo sobre ativação futura no checkout",
    fn: () => {
      const hasDisclaimer = integracoesContent.includes("Em implementação:") && integracoesContent.includes("checkout transparente");
      return { pass: hasDisclaimer, reason: "Aviso informativo ausente no ModalConfiguracaoMercadoPago" };
    },
  },
]);

// ─────────────────────────────────────────────────────────────────────────────
// Resumo Final
// ─────────────────────────────────────────────────────────────────────────────
console.log("=================================================");
console.log(`TOTAL DE TESTES EXECUTADOS: ${totalPass + totalFail}`);
console.log(`  ✅ Aprovados: ${totalPass}`);
console.log(`  ❌ Falhas:    ${totalFail}`);
console.log("=================================================");

if (totalFail > 0) {
  process.exit(1);
} else {
  console.log("\n🎉 TODOS OS TESTES ESTRUTURAIS DE FLUXO DE DADOS FORAM APROVADOS COM SUCESSO!");
  process.exit(0);
}
