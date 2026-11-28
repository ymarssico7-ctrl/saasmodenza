import { useState, useMemo, useEffect, useRef } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  ShoppingBag,
  X,
  Plus,
  Minus,
  MessageCircle,
  Instagram,
  MapPin,
  ChevronRight,
  Search,
  Tag,
  Sparkles,
  Heart,
  RefreshCw,
  Truck,
  Shield,
  AlertCircle,
  CheckCircle,
  User,
  Phone,
  Home,
  CreditCard,
  Loader2,
  ChevronLeft,
  Share2,
  Check,
  Copy,
  ShieldCheck,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { CartProvider, useCart, type CartItem } from "@/lib/cart";
import { openWhatsAppCheckout, formatWhatsAppMessage } from "@/lib/whatsapp";
import {
  mergeInventoryWithShowcase,
  loadShowcaseConfigs,
  type ShowcaseProduct,
} from "@/lib/showcase-store";
import { getVitrineSettings, type VitrineSettings } from "@/lib/vitrine-settings";
import { parseStoreCategories, getCategoryLabel, type StoreCategory } from "@/lib/categories";
import { generatePixPayload, generatePixQrCodeUrl } from "@/lib/pix";
import { calculateOrderNet } from "@/lib/fees";
import { formatPhoneBr, formatCepBr } from "@/lib/format";
import { ThemeRenderer } from "@/components/theme/theme-renderer";
import { loadTheme } from "@/lib/theme-engine/defaults";
import type { ThemeConfig } from "@/lib/theme-engine/schema";

// ─── Route ───────────────────────────────────────────────────────
export const Route = createFileRoute("/vitrine/$storeSlug")({
  head: ({ params }) => ({
    meta: [
      { title: `Loja Online` },
      {
        name: "description",
        content:
          "Conheça as novidades e compre online com atendimento direto no WhatsApp.",
      },
      { property: "og:type", content: "website" },
      {
        property: "og:url",
        content: `https://vestui.com.br/vitrine/${params.storeSlug}`,
      },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: VitrineRoot,
});

// ─── Tipos internos ───────────────────────────────────────────────

/**
 * StorePublicData — subconjunto seguro de `stores` exposto na vitrine pública.
 *
 * REGRA DE SEGURANÇA: NUNCA adicionar campos de PII aqui.
 * - `chavePix`, `tipoChavePix`, `titularPix` vivem em `vitrineSettings` (dentro de metadata)
 *   e só são acessados pelo CartDrawer, que os lê de `store_public_vitrine` via
 *   uma consulta separada autenticada SOMENTE na etapa de pagamento Pix.
 * - O campo `metadata` NUNCA é incluído no select público abaixo; apenas a chave
 *   `metadata->>'public_data'` extraída via PostgREST column-filter é permitida.
 */
type StoreData = {
  id: string;
  name: string;
  phone: string | null;
  city: string | null;
  owner_id: string;
  plan?: string | null;
  plan_tier?: string | null;
  store_subscription_active?: boolean | null;
  /** Apenas as chaves seguras do metadata são retornadas: theme, templateId, showcaseConfigs,
   *  vitrineSettings (SEM chavePix), categorias, descricao, capaUrl. */
  metadata?: Record<string, unknown> | null;
};

// ─── Utilitários ──────────────────────────────────────────────────
function brl(v: number) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

const CATEGORIAS_PADRAO = ["Tudo"] as const;

// ─── Root (wraps CartProvider) ────────────────────────────────────
function VitrineRoot() {
  const { storeSlug } = Route.useParams();
  return (
    <CartProvider storeKey={storeSlug}>
      <VitrineLayout />
    </CartProvider>
  );
}

// ─── Main Layout ─────────────────────────────────────────────────
function VitrineLayout() {
  const { storeSlug } = Route.useParams();
  const [cartOpen, setCartOpen] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<ShowcaseProduct | null>(null);
  const [busca, setBusca] = useState("");
  const [categoria, setCategoria] = useState("Tudo");
  const cart = useCart();

  // ── Busca a loja pelo slug no Supabase ────────────────────────
  const { data: store, isLoading: storeLoading } = useQuery<StoreData | null>({
    queryKey: ["vitrine-store", storeSlug],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("stores")
        // ─── SEGURANÇA / PII SANITIZATION ─────────────────────────────────────────
        // NUNCA adicione `metadata` aqui diretamente: o campo contém chavePix (CPF/CNPJ
        // da lojista), tipoChavePix e titularPix — dados pessoais sensíveis (LGPD/PCI).
        //
        // Para ler apenas as chaves seguras (theme, templateId, showcaseConfigs,
        // vitrineSettings sem chavePix, categorias, descricao, capaUrl) usamos
        // o PostgREST column filter `metadata->theme` etc. em queries separadas
        // e construímos um objeto seguro manualmente no cliente.
        //
        // A chave Pix da lojista é lida de `vitrineSettings` SOMENTE na etapa
        // de pagamento Pix, dentro do CartDrawer, via `loadPixSettingsForCheckout`.
        // ──────────────────────────────────────────────────────────────────────────
        .select([
          "id",
          "name",
          "phone",
          "city",
          "owner_id",
          "plan",
          "plan_tier",
          "store_subscription_active",
          // Extrai sub-chaves públicas do JSONB sem expor o objeto inteiro.
          // chavePix, tipoChavePix e titularPix NÃO são incluídos.
          "metadata->theme",
          "metadata->templateId",
          "metadata->showcaseConfigs",
          "metadata->vitrineSettings",
          "metadata->categorias",
          "metadata->descricao",
          "metadata->capaUrl",
          "metadata->store_subscription_active",
          "metadata->cupons",
          "metadata->frete",
        ].join(", "))
        .eq("slug", storeSlug)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      // Reconstrói um objeto `metadata` seguro apenas com as chaves públicas extraídas.
      // O PostgREST retorna cada `metadata->key` como propriedade `key` no objeto.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const raw = data as Record<string, any>;
      const safeMetadata: Record<string, unknown> = {};
      const pubKeys = ["theme", "templateId", "showcaseConfigs", "vitrineSettings", "categorias", "descricao", "capaUrl", "store_subscription_active", "cupons", "frete"] as const;
      for (const k of pubKeys) {
        if (raw[k] !== undefined && raw[k] !== null) safeMetadata[k] = raw[k];
      }
      // Remove chaves Pix de vitrineSettings se vieram por engano via JSON
      if (safeMetadata["vitrineSettings"] && typeof safeMetadata["vitrineSettings"] === "object") {
        const vs = { ...(safeMetadata["vitrineSettings"] as Record<string, unknown>) };
        delete vs["chavePix"];
        delete vs["tipoChavePix"];
        delete vs["titularPix"];
        safeMetadata["vitrineSettings"] = vs;
      }
      return {
        id: raw["id"],
        name: raw["name"],
        phone: raw["phone"] ?? null,
        city: raw["city"] ?? null,
        owner_id: raw["owner_id"],
        plan: raw["plan"] ?? null,
        plan_tier: raw["plan_tier"] ?? null,
        store_subscription_active: raw["store_subscription_active"] ?? null,
        metadata: safeMetadata,
      } as StoreData;
    },
    staleTime: 10_000, // 10s — vitrine pública pode ser cacheada pelo React-Query
    gcTime: 60_000,    // 60s — mantém no cache do cliente para navegação rápida
  });

  // ── Busca o inventário da loja ────────────────────────────────
  // A política RLS (inventory_public_select_showcase) garante acesso anônimo.
  // Usamos apenas user_id para evitar conflito de tipos com o schema Supabase.
  const { data: inventoryItems = [], isLoading: inventoryLoading } = useQuery({
    queryKey: ["vitrine-inventory", store?.owner_id],
    queryFn: async () => {
      if (!store?.owner_id) return [];
      const { data, error } = await supabase
        .from("inventory_items")
        .select("id, user_id, store_id, name, category, color, sizes, sale_price, photo_url, created_at, updated_at")
        .eq("user_id", store.owner_id);
      if (error) {
        console.warn("Aviso ao carregar produtos da vitrine:", error);
        return [];
      }
      return data ?? [];
    },
    enabled: Boolean(store?.owner_id),
  });

  // ── Entitlements Canônicos da Loja (White-Label e Catálogo vs Sacola) ──
  const rawStorePlan = (store?.plan || "").toLowerCase();
  const rawStorePlanTier = (store?.plan_tier || "").toLowerCase();
  const rawStoreSub =
    store?.store_subscription_active === true ||
    (store?.metadata as Record<string, unknown> | null)?.["store_subscription_active"] === true;

  const isStoreTier =
    rawStoreSub ||
    rawStorePlanTier === "store" ||
    rawStorePlan === "store" ||
    rawStorePlan === "gestao_anual" ||
    rawStorePlan === "digital" ||
    rawStorePlan === "completo";

  const isProTier =
    !isStoreTier &&
    (rawStorePlanTier === "pro" ||
      rawStorePlanTier === "lote" ||
      rawStorePlan === "pro" ||
      rawStorePlan === "lote" ||
      rawStorePlan === "vestui_lote" ||
      rawStorePlan === "vestui_pro");

  // ── Mescla inventário com configs de vitrine (Supabase com fallback localStorage) ──
  const allProducts: ShowcaseProduct[] = useMemo(() => {
    if (!inventoryItems.length) return [];
    const cloudConfigs = (store?.metadata as Record<string, unknown> | null)?.["showcaseConfigs"] as
      | Record<string, any>
      | undefined;
    return mergeInventoryWithShowcase(
      inventoryItems as Parameters<typeof mergeInventoryWithShowcase>[0],
      cloudConfigs,
    );
  }, [inventoryItems, store?.metadata]);

  // Deep link: ao acessar com ?p=id ou ?produto=id, abre o modal da peça automaticamente
  useEffect(() => {
    if (typeof window === "undefined" || !allProducts.length) return;
    const params = new URLSearchParams(window.location.search);
    const pId = params.get("p") || params.get("produto");
    if (pId) {
      const found = allProducts.find((p) => p.id === pId);
      if (found) setSelectedProduct(found);
    }
  }, [allProducts]);

  // Deep link: auto-aplica cupom da URL (?cupom=CODE ou ?c=CODE)
  const [urlCupomParam, setUrlCupomParam] = useState<string | null>(null);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const cod = params.get("cupom") || params.get("c");
    if (cod) {
      setUrlCupomParam(cod.toUpperCase().trim());
    }
  }, []);

  // ── Categorias Dinâmicas da Loja ──────────────────────────────
  const storeCategories = useMemo(() => {
    return parseStoreCategories(store?.metadata as Record<string, unknown> | null, store?.id ?? storeSlug);
  }, [store?.metadata, store?.id, storeSlug]);

  // ── Filtros dinâmicos com Nomes Oficiais e Elegantes ──────────
  const categorias = useMemo(() => {
    const activeProducts = allProducts.filter((p) => p.showcase.ativo !== false);
    const usedSlugs = new Set(activeProducts.map((p) => (p.category || "").toLowerCase().trim()));

    const list: Array<{ value: string; label: string }> = [{ value: "Tudo", label: "Tudo" }];

    for (const sc of storeCategories) {
      if (
        usedSlugs.has(sc.slug.toLowerCase()) ||
        usedSlugs.has(sc.name.toLowerCase()) ||
        usedSlugs.has(sc.id.toLowerCase())
      ) {
        list.push({ value: sc.slug, label: sc.name });
      }
    }

    for (const slug of usedSlugs) {
      if (
        slug &&
        !list.some(
          (item) =>
            item.value.toLowerCase() === slug || item.label.toLowerCase() === slug,
        )
      ) {
        list.push({ value: slug, label: getCategoryLabel(storeCategories, slug) });
      }
    }

    return list;
  }, [allProducts, storeCategories]);

  const produtos = useMemo(
    () =>
      allProducts.filter((p) => {
        if (p.showcase.ativo === false) return false;
        if (categoria !== "Tudo") {
          const catObj = storeCategories.find((c) => c.slug === categoria);
          const pCat = (p.category || "").toLowerCase().trim();
          const match =
            pCat === categoria.toLowerCase().trim() ||
            (catObj &&
              (pCat === catObj.name.toLowerCase() || pCat === catObj.id.toLowerCase()));
          if (!match) return false;
        }
        return p.name.toLowerCase().includes(busca.toLowerCase());
      }),
    [allProducts, busca, categoria, storeCategories],
  );

  const destaques = allProducts.filter((p) => p.showcase.ativo !== false && p.showcase.destaque);

  // storeId usado para ler cupons e orders do localStorage.
  // Fallback para storeSlug em preview demo (sem registro no banco).
  const storeId = store?.id ?? storeSlug;
  type StoreMetadataObj = { vitrineSettings?: VitrineSettings };
  const dbVitrineSettings = (store?.metadata as StoreMetadataObj | null)?.vitrineSettings;
  const vitrineSettings = dbVitrineSettings
    ? { ...getVitrineSettings(storeId), ...dbVitrineSettings }
    : getVitrineSettings(storeId);
  const cor = vitrineSettings.corPrincipal || "#3A3AF0";
  const storeName = store?.name ?? storeSlug;

  // ── SEO dinâmico: atualiza title e OG tags com dados reais da loja ──
  useEffect(() => {
    if (!store) return;
    const seoTitle = `${storeName} — Loja Online`;
    const seoDescription = (() => {
      const fromMeta = (store.metadata as Record<string, unknown> | null)?.["descricao"] as string | undefined;
      const fromVitrine = vitrineSettings.descricao;
      const raw = fromVitrine || fromMeta;
      if (raw && raw.trim()) return raw.trim().slice(0, 160);
      return `Conheça as peças de ${storeName} e compre direto pelo WhatsApp.`;
    })();
    const seoImage = (() => {
      const meta = store.metadata as Record<string, unknown> | null;
      const capa = vitrineSettings.capaUrl || (meta?.["capaUrl"] as string | undefined);
      if (capa) return capa;
      // Primeira imagem de produto ativo
      const first = allProducts.find((p) => p.showcase.ativo !== false && p.fotoEfetiva);
      return first?.fotoEfetiva ?? "";
    })();

    document.title = seoTitle;
    const setMeta = (attr: string, key: string, content: string) => {
      let el = document.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
      if (!el) {
        el = document.createElement("meta");
        el.setAttribute(attr, key);
        document.head.appendChild(el);
      }
      el.setAttribute("content", content);
    };
    setMeta("name", "description", seoDescription);
    setMeta("property", "og:title", seoTitle);
    setMeta("property", "og:description", seoDescription);
    setMeta("property", "og:url", `https://vestui.com.br/vitrine/${storeSlug}`);
    setMeta("property", "og:type", "website");
    if (seoImage) setMeta("property", "og:image", seoImage);
    setMeta("name", "twitter:title", seoTitle);
    setMeta("name", "twitter:description", seoDescription);
    if (seoImage) setMeta("name", "twitter:image", seoImage);
  }, [store, storeName, storeSlug, allProducts]);

  const storeCity = store?.city ?? "";

  // ── Tema Ativo e Metadata da Loja (Top-Level Hook — chamado incondicionalmente em todos os renders) ──
  const storeMetadata = store?.metadata as Record<string, unknown> | null;

  // Governança de Integrações: respeita toggle do lojista (stores.metadata.integracoes.whatsapp)
  const isWhatsappEnabled = useMemo(() => {
    const metaIntegracoes = storeMetadata?.["integracoes"] as Record<string, boolean> | undefined;
    if (metaIntegracoes && typeof metaIntegracoes["whatsapp"] === "boolean") {
      return metaIntegracoes["whatsapp"];
    }
    try {
      if (store?.id) {
        const local = localStorage.getItem(`vestui_integrations_${store.id}`);
        if (local) {
          const parsed = JSON.parse(local) as Record<string, boolean>;
          if (typeof parsed["whatsapp"] === "boolean") return parsed["whatsapp"];
        }
      }
    } catch {
      // ignore
    }
    return true; // padrão ativo para compatibilidade
  }, [storeMetadata, store?.id]);

  const storeWhatsapp = isWhatsappEnabled ? (store?.phone ?? "") : "";

  // White-Label: Lojas Store ocultam o selo/rodapé "Vestui"
  const isWhiteLabel = isStoreTier;

  // Sacola multi-itens com checkout integrado
  const hasMultiItemCart = true;
  const rawTemplateId: string =
    (storeMetadata?.["templateId"] as string) ||
    ((storeMetadata?.["theme"] as { settings?: { templateId?: string } } | undefined)?.settings?.templateId) ||
    "catalogo-express";

  type SupportedTemplateId =
    | "catalogo-express"
    | "template-01"
    | "template-02"
    | "template-03"
    | "template-04"
    | "template-05";

  // Honra o template salvo no tema da loja ou na metadata
  const activeTemplateId: SupportedTemplateId = useMemo(() => {
    const validTemplates: SupportedTemplateId[] = [
      "catalogo-express",
      "template-01",
      "template-02",
      "template-03",
      "template-04",
      "template-05",
    ];
    if (validTemplates.includes(rawTemplateId as SupportedTemplateId)) {
      return rawTemplateId as SupportedTemplateId;
    }
    return "catalogo-express";
  }, [rawTemplateId]);

  const activeTheme: ThemeConfig = useMemo(() => {
    const rawTheme = storeMetadata?.["theme"] as ThemeConfig | undefined;
    const base = rawTheme || loadTheme();
    return {
      ...base,
      settings: {
        ...base.settings,
        templateId: activeTemplateId,
        storeName: storeName || base.settings.storeName,
        ...(storeWhatsapp || base.settings.storeWhatsApp
          ? { storeWhatsApp: storeWhatsapp || base.settings.storeWhatsApp }
          : {}),
      },
    };
  }, [storeMetadata, activeTemplateId, storeName, storeWhatsapp]);

  const isLoading = storeLoading || inventoryLoading;

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#FAFAF8]">
        <div className="text-center">
          <div className="mx-auto mb-3 h-10 w-10 animate-spin rounded-full border-4 border-gray-200 border-t-indigo-600" />
          <p className="text-sm text-gray-500">Carregando vitrine...</p>
        </div>
      </div>
    );
  }

  if (!store) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#FAFAF8] p-4">
        <div className="max-w-md text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-gray-100 text-gray-400">
            <ShoppingBag className="h-8 w-8" />
          </div>
          <p className="text-xl font-bold text-gray-800">Vitrine não encontrada</p>
          <p className="mt-2 text-sm text-gray-500">
            O link <strong className="text-gray-700">"{storeSlug}"</strong> não corresponde a nenhuma vitrine ativa no momento.
          </p>
          <div className="mt-6 flex flex-col sm:flex-row gap-3 justify-center">
            <a
              href="/"
              className="inline-flex items-center justify-center rounded-xl bg-gray-900 px-5 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-gray-800"
            >
              Voltar ao Início
            </a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#FAFAF8] font-sans antialiased">
      {activeTemplateId === "catalogo-express" ? (
        <VitrineCatalogExpress
          cor={cor}
          storeName={storeName}
          storeCity={storeCity}
          storeWhatsapp={storeWhatsapp}
          vitrineSettings={vitrineSettings}
          categorias={categorias}
          categoria={categoria}
          setCategoria={setCategoria}
          busca={busca}
          setBusca={setBusca}
          destaques={destaques}
          produtos={produtos}
          cartCount={cart.totalItems}
          onOpenCart={() => setCartOpen(true)}
          onSelectProduct={(p) => setSelectedProduct(p)}
          storeCategories={storeCategories}
          isWhiteLabel={isWhiteLabel}
          hasMultiItemCart={hasMultiItemCart}
        />
      ) : (
        <ThemeRenderer
          theme={activeTheme}
          showcaseProducts={allProducts}
          storeName={storeName}
          storePhone={storeWhatsapp}
          onOpenCart={() => setCartOpen(true)}
          onSelectProduct={(p) => setSelectedProduct(p)}
          cartCount={cart.totalItems}
          storeCategories={storeCategories.map((c) => ({ label: c.name, slug: c.slug }))}
        />
      )}

      {/* ── MODAL PRODUTO ─────────────────────────────────── */}
      {selectedProduct && (
        <ProductModal
          product={selectedProduct}
          cor={cor}
          storeName={storeName}
          storeSlug={storeSlug}
          storeWhatsapp={storeWhatsapp}
          storeCategories={storeCategories}
          onClose={() => setSelectedProduct(null)}
          onCartOpen={() => setCartOpen(true)}
          hasMultiItemCart={hasMultiItemCart}
        />
      )}

      {/* ── DRAWER CARRINHO (apenas para Pro e Store que possuem sacola multi-itens) ── */}
      {hasMultiItemCart && (
        <CartDrawer
          open={cartOpen}
          onClose={() => setCartOpen(false)}
          cor={cor}
          storeName={storeName}
          whatsapp={storeWhatsapp}
          storeId={storeId}
          allProducts={allProducts}
          vitrineSettings={vitrineSettings}
          storeMetadata={store?.metadata}
          urlCupomParam={urlCupomParam}
        />
      )}
    </div>
  );
}

// ─── Product Modal ────────────────────────────────────────────────

// ─── Vitrine Catálogo Express (Layout Direto / Minimalista) ───────
function VitrineCatalogExpress({
  cor,
  storeName,
  storeCity,
  storeWhatsapp,
  vitrineSettings,
  categorias,
  categoria,
  setCategoria,
  busca,
  setBusca,
  destaques,
  produtos,
  cartCount,
  onOpenCart,
  onSelectProduct,
  storeCategories,
  isWhiteLabel = false,
  hasMultiItemCart = true,
}: {
  cor: string;
  storeName: string;
  storeCity: string;
  storeWhatsapp: string;
  vitrineSettings: VitrineSettings;
  categorias: Array<{ value: string; label: string }>;
  categoria: string;
  setCategoria: (c: string) => void;
  busca: string;
  setBusca: (b: string) => void;
  destaques: ShowcaseProduct[];
  produtos: ShowcaseProduct[];
  cartCount: number;
  onOpenCart: () => void;
  onSelectProduct: (p: ShowcaseProduct) => void;
  storeCategories: StoreCategory[];
  isWhiteLabel?: boolean;
  hasMultiItemCart?: boolean;
}) {
  return (
    <>
      {/* ── HEADER ─────────────────────────────────────────── */}
      <header
        className="sticky top-0 z-40 w-full border-b border-black/5 backdrop-blur-xl"
        style={{ backgroundColor: `${cor}08` }}
      >
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3">
          {/* Logo / Nome */}
          <div className="flex items-center gap-3">
            {vitrineSettings.logoUrl ? (
              <img
                src={vitrineSettings.logoUrl}
                alt={storeName}
                className="h-10 w-10 rounded-2xl object-cover shadow-sm"
              />
            ) : (
              <div
                className="flex h-10 w-10 items-center justify-center rounded-2xl text-sm font-bold text-white shadow-sm"
                style={{ backgroundColor: cor }}
              >
                {storeName.slice(0, 2).toUpperCase()}
              </div>
            )}
            <div>
              <p className="text-[15px] font-semibold leading-none text-gray-900">{storeName}</p>
              {storeCity && (
                <p className="mt-0.5 flex items-center gap-1 text-[11px] text-gray-500">
                  <MapPin className="h-3 w-3" />
                  {storeCity}
                </p>
              )}
            </div>
          </div>

          {/* Ações */}
          <div className="flex items-center gap-2">
            {storeWhatsapp && (() => {
              const digits = storeWhatsapp.replace(/\D/g, "");
              const phone = digits.startsWith("55") ? digits : `55${digits}`;
              return (
                <a
                  href={`https://wa.me/${phone}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hidden items-center gap-1.5 rounded-full border border-green-200 bg-green-50 px-3 py-1.5 text-xs font-medium text-green-700 transition-colors hover:bg-green-100 sm:flex"
                >
                  <MessageCircle className="h-3.5 w-3.5" />
                  WhatsApp
                </a>
              );
            })()}

            {hasMultiItemCart && (
              <button
                id="cart-open-btn"
                onClick={onOpenCart}
                className="relative flex h-10 w-10 items-center justify-center rounded-2xl text-gray-700 transition-colors hover:bg-black/5"
                aria-label="Carrinho"
              >
                <ShoppingBag className="h-5 w-5" />
                {cartCount > 0 && (
                  <span
                    className="absolute -right-0.5 -top-0.5 flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white"
                    style={{ backgroundColor: cor }}
                  >
                    {cartCount}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* ── HERO ───────────────────────────────────────────── */}
      <section
        className="relative overflow-hidden py-14 md:py-20"
        style={{
          background: vitrineSettings.capaUrl
            ? `linear-gradient(to right, rgba(0,0,0,0.7), rgba(0,0,0,0.3)), url(${vitrineSettings.capaUrl}) center/cover no-repeat`
            : `linear-gradient(135deg, ${cor}18 0%, ${cor}06 60%, transparent 100%)`,
          color: vitrineSettings.capaUrl ? "#ffffff" : undefined,
        }}
      >
        <div className="mx-auto max-w-6xl px-4">
          <div className="max-w-xl">
            <p
              className="mb-3 inline-flex items-center gap-1.5 rounded-full border border-current/20 px-3 py-1 text-xs font-semibold"
              style={{ color: cor }}
            >
              <Sparkles className="h-3.5 w-3.5" />
              Coleção disponível
            </p>
            <h1 className="font-display text-4xl font-bold leading-tight tracking-tight text-gray-900 md:text-5xl">
              {storeName}
            </h1>
            <div className="mt-5 flex flex-wrap gap-3">
              <a
                href="#catalogo"
                className="inline-flex h-11 items-center rounded-full px-6 text-sm font-semibold text-white shadow-lg transition-all hover:scale-[1.02] hover:shadow-xl"
                style={{ backgroundColor: cor }}
              >
                Ver coleção
                <ChevronRight className="ml-1 h-4 w-4" />
              </a>
              {storeWhatsapp && (
                <a
                  href={`https://wa.me/55${storeWhatsapp.replace(/\D/g, "")}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-11 items-center gap-2 rounded-full border border-gray-200 bg-white px-5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50"
                >
                  <MessageCircle className="h-4 w-4" />
                  WhatsApp
                </a>
              )}
            </div>
          </div>
        </div>
        {/* Decoração */}
        <div
          className="pointer-events-none absolute -right-24 -top-24 h-80 w-80 rounded-full opacity-10 blur-3xl"
          style={{ backgroundColor: cor }}
        />
      </section>

      {/* ── DESTAQUES ──────────────────────────────────────── */}
      {destaques.length > 0 && (
        <section className="mx-auto max-w-6xl px-4 py-10">
          <div className="mb-5 flex items-center justify-between">
            <h2 className="font-display text-xl font-bold text-gray-900">✨ Em destaque</h2>
          </div>
          <div className="flex gap-4 overflow-x-auto pb-2 scrollbar-none">
            {destaques.map((p) => {
              const precoFinal = p.precoEfetivo;
              const temPromocao = p.emPromocao;
              const semEstoque = p.totalEstoque === 0;
              const foto =
                p.fotoEfetiva ??
                `https://placehold.co/400x400/f5f5f5/999?text=${encodeURIComponent(p.name)}`;
              return (
                <button
                  key={p.id}
                  onClick={() => onSelectProduct(p)}
                  className={`group relative flex-shrink-0 w-52 overflow-hidden rounded-3xl border border-white bg-white shadow-sm transition-all ${
                    semEstoque
                      ? "cursor-not-allowed opacity-60"
                      : "hover:shadow-md hover:-translate-y-0.5 cursor-pointer"
                  }`}
                >
                  <div className="relative h-52 w-full overflow-hidden bg-gray-100">
                    <img
                      src={foto}
                      alt={p.name}
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                    {semEstoque && (
                      <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                        <span className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-gray-900">
                          Esgotado
                        </span>
                      </div>
                    )}
                    {temPromocao && !semEstoque && (
                      <span className="absolute left-2 top-2 rounded-full bg-red-500 px-2 py-0.5 text-[10px] font-bold text-white">
                        PROMO
                      </span>
                    )}
                  </div>
                  <div className="p-3 text-left">
                    <p className="text-[13px] font-semibold text-gray-900 leading-snug line-clamp-2">
                      {p.name}
                    </p>
                    <div className="mt-1 flex items-baseline gap-1.5">
                      <span className="text-sm font-bold" style={{ color: cor }}>
                        {brl(precoFinal)}
                      </span>
                      {temPromocao && p.showcase.precoPromocional && (
                        <span className="text-[11px] text-gray-400 line-through">
                          {brl(p.sale_price)}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* ── CATÁLOGO PRINCIPAL ────────────────────────────── */}
      <section id="catalogo" className="mx-auto max-w-6xl px-4 pb-20">
        <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="font-display text-xl font-bold text-gray-900">Catálogo completo</h2>

          {/* Busca */}
          <div className="relative w-full sm:max-w-xs">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              placeholder="Buscar produto..."
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              className="h-10 w-full rounded-full border border-gray-200 bg-white pl-9 pr-4 text-sm text-gray-900 placeholder:text-gray-400 focus:border-current focus:outline-none focus:ring-2 focus:ring-current/20"
              style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties}
            />
          </div>
        </div>

        {/* Categorias */}
        <div className="mb-6 flex gap-2 overflow-x-auto pb-1 scrollbar-none">
          {categorias.map((catItem) => (
            <button
              key={catItem.value}
              onClick={() => setCategoria(catItem.value)}
              className="flex-shrink-0 rounded-full px-4 py-2 text-sm font-medium transition-all cursor-pointer"
              style={
                categoria === catItem.value
                  ? { backgroundColor: cor, color: "#fff" }
                  : { backgroundColor: "#fff", color: "#374151", border: "1px solid #e5e7eb" }
              }
            >
              {catItem.label}
            </button>
          ))}
        </div>

        {/* Grid de produtos */}
        {produtos.length === 0 ? (
          <div className="py-20 text-center">
            <p className="text-lg font-medium text-gray-400">Nenhum produto encontrado</p>
            <p className="mt-1 text-sm text-gray-400">Tente outra categoria ou busca</p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
            {produtos.map((p) => {
              const precoFinal = p.precoEfetivo;
              const temPromocao = p.emPromocao;
              const semEstoque = p.totalEstoque === 0;
              const foto =
                p.fotoEfetiva ??
                `https://placehold.co/400x400/f5f5f5/999?text=${encodeURIComponent(p.name)}`;
              return (
                <button
                  key={p.id}
                  onClick={() => !semEstoque && onSelectProduct(p)}
                  className={`group relative overflow-hidden rounded-3xl border border-white bg-white shadow-sm text-left transition-all ${
                    semEstoque
                      ? "cursor-not-allowed opacity-60"
                      : "hover:shadow-md hover:-translate-y-0.5 cursor-pointer"
                  }`}
                >
                  <div className="relative overflow-hidden bg-gray-100 aspect-square">
                    <img
                      src={foto}
                      alt={p.name}
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                    {semEstoque && (
                      <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                        <span className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-gray-900">
                          Esgotado
                        </span>
                      </div>
                    )}
                    {temPromocao && !semEstoque && (
                      <span className="absolute left-2 top-2 rounded-full bg-red-500 px-2 py-0.5 text-[10px] font-bold text-white">
                        PROMO
                      </span>
                    )}
                    {!temPromocao && p.showcase.destaque && !semEstoque && (
                      <span
                        className="absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-bold text-white"
                        style={{ backgroundColor: cor }}
                      >
                        DESTAQUE
                      </span>
                    )}
                  </div>
                  <div className="p-3">
                    <p className="text-[13px] font-semibold text-gray-900 leading-snug line-clamp-2">
                      {p.name}
                    </p>
                    <p className="mt-0.5 text-[11px] text-gray-400">
                      {getCategoryLabel(storeCategories, p.category)}
                    </p>
                    <div className="mt-2 flex items-baseline gap-1.5">
                      {p.showcase.precoOculto ? (
                        <span className="text-xs text-gray-400">Consulte preço</span>
                      ) : (
                        <>
                          <span className="text-sm font-bold" style={{ color: cor }}>
                            {brl(precoFinal)}
                          </span>
                          {temPromocao && p.showcase.precoPromocional && (
                            <span className="text-[11px] text-gray-400 line-through">
                              {brl(p.sale_price)}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* ── INFO RODAPÉ ───────────────────────────────────── */}
      <section className="border-t border-gray-100 bg-white">
        <div className="mx-auto max-w-6xl px-4 py-10">
          <div className="grid gap-6 sm:grid-cols-3">
            {storeWhatsapp && (
              <InfoCard
                icon={<MessageCircle className="h-5 w-5" />}
                title="Atendimento"
                text={`Chame no WhatsApp: ${storeWhatsapp}`}
                cor={cor}
              />
            )}
            <InfoCard
              icon={<RefreshCw className="h-5 w-5" />}
              title="Política de troca"
              text={vitrineSettings.politicaTroca?.trim() || "Entre em contato com a loja para verificar a política de trocas e devoluções."}
              cor={cor}
            />
            <InfoCard
              icon={<Shield className="h-5 w-5" />}
              title="Compra segura"
              text="Seus dados são protegidos. Pagamento combinado direto com a loja."
              cor={cor}
            />
          </div>
          {!isWhiteLabel && (
            <div className="mt-8 border-t border-gray-100 pt-6 text-center text-xs text-gray-400">
              <p className="mt-3">
                Vitrine criada com{" "}
                <a href="/" className="font-semibold text-gray-600 hover:underline">
                  Vestui
                </a>{" "}
                · Gestão e loja online para moda
              </p>
            </div>
          )}
        </div>
      </section>

    </>
  );
}

function ProductModal({
  product,
  cor,
  storeName,
  storeSlug,
  storeWhatsapp,
  storeCategories,
  onClose,
  onCartOpen,
  hasMultiItemCart = true,
}: {
  product: ShowcaseProduct;
  cor: string;
  storeName: string;
  storeSlug?: string;
  storeWhatsapp?: string;
  storeCategories: StoreCategory[];
  onClose: () => void;
  onCartOpen: () => void;
  hasMultiItemCart?: boolean;
}) {
  const { add } = useCart();
  const sizesObj = (product.sizes ?? {}) as Record<string, number>;
  const sizeEntries = Object.entries(sizesObj);
  const hasMultipleSizes = sizeEntries.length > 0 && !(sizeEntries.length === 1 && sizeEntries[0]![0] === "Único");

  // Primeiro tamanho disponível com estoque > 0, ou o primeiro tamanho, ou "Único"
  const defaultSize = sizeEntries.find(([, qty]) => qty > 0)?.[0] ?? sizeEntries[0]?.[0] ?? "Único";

  const [tamanho, setTamanho] = useState(defaultSize);
  const [cor2, setCor2] = useState(product.color ?? "");
  const [added, setAdded] = useState(false);
  const [showSizeChart, setShowSizeChart] = useState(false);
  const [showInstallments, setShowInstallments] = useState(false);

  // Galeria de Múltiplas Fotos & Carrossel
  const photos = useMemo(() => {
    const list: string[] = [];
    if (product.vitrineFotos && Array.isArray(product.vitrineFotos) && product.vitrineFotos.length > 0) {
      list.push(...product.vitrineFotos.filter(Boolean));
    }
    if (product.photo_url && !list.includes(product.photo_url)) {
      list.push(product.photo_url);
    }
    if (list.length === 0) {
      const fallback =
        product.fotoEfetiva ||
        `https://placehold.co/600x800/f5f5f5/999?text=${encodeURIComponent(product.name)}`;
      list.push(fallback);
    }
    return list;
  }, [product]);

  const [activePhotoIdx, setActivePhotoIdx] = useState(0);
  const foto = photos[activePhotoIdx] || photos[0]!;

  const precoFinal = product.precoEfetivo;
  const temPromocao = product.emPromocao;

  // Estoque específico do tamanho selecionado
  const estoqueTamanho = (tamanho in sizesObj ? sizesObj[tamanho] : product.totalEstoque) ?? 0;

  function handleShareProduct() {
    const origin =
      typeof window !== "undefined" && window.location.origin
        ? window.location.origin
        : "https://vestui.com.br";
    const productUrl = `${origin}/vitrine/${storeSlug || ""}?p=${product.id}`;
    const shareText = `Olha que linda essa peça na loja ${storeName}: ${product.name} por ${brl(precoFinal)}! Dá uma olhada: ${productUrl}`;

    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      navigator
        .share({
          title: `${product.name} — ${storeName}`,
          text: shareText,
          url: productUrl,
        })
        .catch(() => {});
    } else {
      const waUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`;
      window.open(waUrl, "_blank", "noopener,noreferrer");
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard.writeText(productUrl);
      }
      toast.success("Link da peça copiado!", {
        description: "Pronto para compartilhar no WhatsApp ou Instagram.",
      });
    }
  }

  function handleDirectWhatsApp() {
    if (estoqueTamanho <= 0) return;
    const singleItem: CartItem = {
      id: product.id,
      nome: product.name,
      imagem: foto,
      preco: precoFinal,
      tamanho,
      cor: cor2,
      quantidade: 1,
      maxQuantity: estoqueTamanho,
    };
    const msg = formatWhatsAppMessage(storeName, [singleItem], precoFinal);
    const digits = (storeWhatsapp || "").replace(/\D/g, "");
    if (digits.length >= 8) {
      const phone = digits.startsWith("55") ? digits : `55${digits}`;
      window.open(`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`, "_blank", "noopener,noreferrer");
      onClose();
      toast.success("Pedido pronto!", {
        description: "Abrindo o WhatsApp da loja para enviar seu pedido.",
      });
    } else {
      try {
        void navigator.clipboard?.writeText(msg);
      } catch { /* silencia */ }
      onClose();
      toast.info("WhatsApp da loja não configurado", {
        description: "O resumo do pedido foi copiado! Você pode encaminhar para a loja no WhatsApp.",
      });
    }
  }

  function handleAdd() {
    if (estoqueTamanho <= 0) return;
    const item: CartItem = {
      id: product.id,
      nome: product.name,
      imagem: foto,
      preco: precoFinal,
      tamanho,
      cor: cor2,
      quantidade: 1,
      // Fix QA/Dev: Teto de estoque restrito ao tamanho exato escolhido
      maxQuantity: estoqueTamanho,
    };
    add(item);
    setAdded(true);
    setTimeout(() => {
      setAdded(false);
      onClose();
      onCartOpen();
    }, 1000);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center p-4 sm:items-center"
      onClick={onClose}
    >
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
      <div
        className="relative w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-3xl bg-white shadow-2xl animate-in slide-in-from-bottom-4 duration-300 scrollbar-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Floating Actions: Compartilhar & Fechar */}
        <div className="absolute right-4 top-4 z-20 flex items-center gap-2">
          <button
            type="button"
            onClick={handleShareProduct}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-white/90 text-gray-800 shadow-sm backdrop-blur-md hover:bg-white hover:scale-105 transition-all cursor-pointer"
            title="Compartilhar peça no WhatsApp"
            aria-label="Compartilhar peça"
          >
            <Share2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-white/90 text-gray-800 shadow-sm backdrop-blur-md hover:bg-white hover:scale-105 transition-all cursor-pointer"
            aria-label="Fechar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Galeria de Fotos / Carrossel */}
        <div className="relative h-72 w-full overflow-hidden bg-gray-100 sm:h-80 select-none group">
          <img
            src={foto}
            alt={product.name}
            className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
          />
          {temPromocao && (
            <span className="absolute left-4 top-4 rounded-full bg-red-500 px-3 py-1 text-xs font-bold text-white shadow-sm">
              PROMOÇÃO
            </span>
          )}

          {photos.length > 1 && (
            <>
              {/* Seta Esquerda */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setActivePhotoIdx((prev) => (prev > 0 ? prev - 1 : photos.length - 1));
                }}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-full bg-black/40 text-white backdrop-blur-xs opacity-80 hover:opacity-100 transition-opacity cursor-pointer shadow-sm"
                aria-label="Foto anterior"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>

              {/* Seta Direita */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setActivePhotoIdx((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-full bg-black/40 text-white backdrop-blur-xs opacity-80 hover:opacity-100 transition-opacity cursor-pointer shadow-sm"
                aria-label="Próxima foto"
              >
                <ChevronRight className="h-4 w-4" />
              </button>

              {/* Badge Contador de Fotos */}
              <span className="absolute bottom-3 right-3 rounded-full bg-black/60 px-2.5 py-0.5 text-[10px] font-semibold text-white backdrop-blur-xs">
                {activePhotoIdx + 1} / {photos.length}
              </span>
            </>
          )}
        </div>

        {/* Miniaturas de Fotos Selecionáveis */}
        {photos.length > 1 && (
          <div className="flex gap-2 overflow-x-auto px-6 pt-3 pb-1 scrollbar-none bg-gray-50/60 border-b border-gray-100">
            {photos.map((p, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => setActivePhotoIdx(idx)}
                className={`relative h-12 w-12 shrink-0 overflow-hidden rounded-xl border-2 transition-all cursor-pointer ${
                  idx === activePhotoIdx
                    ? "scale-105 shadow-sm"
                    : "border-transparent opacity-60 hover:opacity-100"
                }`}
                style={idx === activePhotoIdx ? { borderColor: cor } : undefined}
              >
                <img src={p} alt="" className="h-full w-full object-cover" />
              </button>
            ))}
          </div>
        )}

        <div className="p-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">
                {getCategoryLabel(storeCategories, product.category)}
              </p>
              <h2 className="mt-1 font-display text-xl font-bold text-gray-900">{product.name}</h2>
            </div>
            <div className="text-right">
              {product.showcase.precoOculto ? (
                <p className="text-sm text-gray-400">Consulte preço</p>
              ) : (
                <>
                  <p className="text-2xl font-bold" style={{ color: cor }}>
                    {brl(precoFinal)}
                  </p>
                  {precoFinal >= 30 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setShowInstallments(!showInstallments)}
                        className="mt-0.5 text-[11px] font-medium text-gray-500 hover:text-gray-800 underline underline-offset-2 cursor-pointer flex items-center justify-end gap-0.5"
                      >
                        <span>ou até 6x de {brl(precoFinal / 6)} sem juros*</span>
                        <ChevronRight className={`h-3 w-3 transition-transform ${showInstallments ? "rotate-90" : ""}`} />
                      </button>
                      <p className="text-[10px] text-gray-400">*sujeito à disponibilidade</p>
                    </>
                  )}
                  {temPromocao && product.showcase.precoPromocional && (
                    <p className="text-sm text-gray-400 line-through">{brl(product.sale_price)}</p>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Simulação de Parcelamento Detalhada (Estilo Nuvemshop/Shopify) */}
          {showInstallments && precoFinal >= 30 && (
            <div className="mt-3.5 rounded-2xl bg-gray-50 p-3.5 text-xs text-gray-700 border border-gray-100 animate-in fade-in duration-200">
              <p className="font-semibold text-gray-900 mb-2 flex items-center gap-1.5">
                <CreditCard className="h-3.5 w-3.5 text-gray-600" />
                Opções de Parcelamento no Cartão
              </p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                <div>1x de {brl(precoFinal)} <span className="text-emerald-600 font-medium">sem juros</span></div>
                <div>2x de {brl(precoFinal / 2)} <span className="text-emerald-600 font-medium">sem juros</span></div>
                <div>3x de {brl(precoFinal / 3)} <span className="text-emerald-600 font-medium">sem juros</span></div>
                <div>4x de {brl(precoFinal / 4)} <span className="text-emerald-600 font-medium">sem juros</span></div>
                <div>5x de {brl(precoFinal / 5)} <span className="text-emerald-600 font-medium">sem juros</span></div>
                <div>6x de {brl(precoFinal / 6)} <span className="text-emerald-600 font-medium">sem juros</span></div>
              </div>
              <div className="mt-2.5 pt-2 border-t border-gray-200/60 flex items-center justify-between text-[11px]">
                <span className="font-medium text-gray-900 flex items-center gap-1">
                  <Sparkles className="h-3 w-3 text-amber-500" /> Pagamento com Pix:
                </span>
                <span className="text-emerald-600 font-semibold">Aprovação imediata</span>
              </div>
            </div>
          )}

          {/* Tamanhos — UI Apple: todos visíveis; zerados riscados com feedback tátil */}
          {hasMultipleSizes && (
            <div className="mt-5">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
                    Tamanho
                  </p>
                  <button
                    type="button"
                    onClick={() => setShowSizeChart(true)}
                    className="text-[11px] font-medium underline underline-offset-2 hover:opacity-80 cursor-pointer"
                    style={{ color: cor }}
                  >
                    📏 Guia de Medidas
                  </button>
                </div>
                {estoqueTamanho > 0 && (
                  <span className="text-[11px] text-gray-500">
                    {estoqueTamanho === 1 ? (
                      <span className="font-semibold text-amber-600">⚡ Última unidade no tamanho {tamanho}</span>
                    ) : estoqueTamanho <= 3 ? (
                      <span className="text-amber-600 font-medium">Apenas {estoqueTamanho} unidades no tamanho {tamanho}</span>
                    ) : (
                      <span>{estoqueTamanho} unidades no tamanho {tamanho}</span>
                    )}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {sizeEntries.map(([t, qty]) => {
                  const isAvailable = qty > 0;
                  const isSelected = tamanho === t;
                  return (
                    <button
                      key={t}
                      type="button"
                      disabled={!isAvailable}
                      onClick={() => setTamanho(t)}
                      className={`relative min-w-[2.75rem] rounded-xl border px-3 py-1.5 text-sm font-medium transition-all ${
                        !isAvailable
                          ? "cursor-not-allowed border-gray-200 bg-gray-50 text-gray-300 line-through"
                          : isSelected
                          ? "font-semibold shadow-sm cursor-pointer"
                          : "border-gray-200 text-gray-700 hover:border-gray-300 cursor-pointer"
                      }`}
                      style={
                        isSelected && isAvailable
                          ? { borderColor: cor, backgroundColor: `${cor}15`, color: cor }
                          : undefined
                      }
                      title={!isAvailable ? `Tamanho ${t} esgotado` : `${qty} un. disponíveis`}
                    >
                      {t}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Cor */}
          {product.color && (
            <div className="mt-4">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-gray-500">
                Cor — <span className="font-semibold text-gray-900">{cor2}</span>
              </p>
              <button
                type="button"
                onClick={() => setCor2(product.color!)}
                className="rounded-xl border px-3 py-1.5 text-sm font-medium transition-all cursor-pointer"
                style={{ borderColor: cor, backgroundColor: `${cor}15`, color: cor }}
              >
                {product.color}
              </button>
            </div>
          )}

          {/* Estoque dinâmico e semântico */}
          <div className="mt-4 flex items-center gap-2">
            <span
              className={`inline-block h-2 w-2 rounded-full ${
                estoqueTamanho > 0 ? "bg-emerald-500" : "bg-red-400"
              }`}
            />
            <p className="text-xs text-gray-500">
              {estoqueTamanho > 0
                ? estoqueTamanho === 1
                  ? "Última unidade disponível neste tamanho"
                  : `${estoqueTamanho} unidades disponíveis no tamanho ${tamanho}`
                : `Tamanho ${tamanho} esgotado`}
            </p>
          </div>

          {!hasMultiItemCart ? (
            <button
              id="order-whatsapp-btn"
              type="button"
              onClick={handleDirectWhatsApp}
              disabled={product.totalEstoque === 0 || estoqueTamanho === 0}
              className="mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-bold text-white transition-all disabled:opacity-50 hover:opacity-95 cursor-pointer disabled:cursor-not-allowed shadow-md bg-[#25D366] hover:bg-[#20bd5a]"
            >
              <MessageCircle className="h-5 w-5" />
              Pedir pelo WhatsApp
            </button>
          ) : (
            <button
              id="add-to-cart-btn"
              type="button"
              onClick={handleAdd}
              disabled={product.totalEstoque === 0 || estoqueTamanho === 0 || added}
              className="mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-semibold text-white transition-all disabled:opacity-50 hover:opacity-90 cursor-pointer disabled:cursor-not-allowed shadow-sm"
              style={{ backgroundColor: cor }}
            >
              {added ? (
                <>✓ Adicionado ao carrinho!</>
              ) : product.totalEstoque === 0 ? (
                "Produto esgotado"
              ) : estoqueTamanho === 0 ? (
                "Tamanho esgotado"
              ) : (
                <>
                  <ShoppingBag className="h-4 w-4" />
                  Adicionar ao carrinho
                </>
              )}
            </button>
          )}

          {/* Trust Badges de Alta Conversão (Shopify / Nuvemshop Style) */}
          <div className="mt-5 grid grid-cols-3 gap-2 border-t border-gray-100 pt-4 text-center">
            <div className="flex flex-col items-center gap-1">
              <Truck className="h-4 w-4 text-gray-500" />
              <span className="text-[10px] font-medium text-gray-600 leading-tight">Envio Rápido</span>
            </div>
            <div className="flex flex-col items-center gap-1">
              <RefreshCw className="h-4 w-4 text-gray-500" />
              <span className="text-[10px] font-medium text-gray-600 leading-tight">Política de Troca</span>
            </div>
            <div className="flex flex-col items-center gap-1">
              <Shield className="h-4 w-4 text-gray-500" />
              <span className="text-[10px] font-medium text-gray-600 leading-tight">Compra Segura</span>
            </div>
          </div>
        </div>

        {/* Size Guide Modal Overlay */}
        {showSizeChart && (
          <div
            className="absolute inset-0 z-30 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-200"
            onClick={(e) => {
              e.stopPropagation();
              setShowSizeChart(false);
            }}
          >
            <div
              className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl text-gray-900 border border-gray-100"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <h4 className="font-bold text-sm">📏 Tabela de Medidas (cm)</h4>
                <button
                  type="button"
                  onClick={() => setShowSizeChart(false)}
                  className="rounded-full p-1 text-gray-400 hover:text-gray-700 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="mt-3 overflow-x-auto text-xs">
                <table className="w-full text-center">
                  <thead>
                    <tr className="border-b text-gray-400 text-[11px]">
                      <th className="py-2">Tamanho</th>
                      <th className="py-2">Busto</th>
                      <th className="py-2">Cintura</th>
                      <th className="py-2">Quadril</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 text-gray-700">
                    <tr>
                      <td className="py-2 font-bold">P (36-38)</td>
                      <td>84-88</td>
                      <td>66-70</td>
                      <td>94-98</td>
                    </tr>
                    <tr>
                      <td className="py-2 font-bold">M (40)</td>
                      <td>90-94</td>
                      <td>72-76</td>
                      <td>100-104</td>
                    </tr>
                    <tr>
                      <td className="py-2 font-bold">G (42)</td>
                      <td>96-102</td>
                      <td>78-84</td>
                      <td>106-112</td>
                    </tr>
                    <tr>
                      <td className="py-2 font-bold">GG (44-46)</td>
                      <td>104-110</td>
                      <td>86-92</td>
                      <td>114-120</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="mt-3 text-[10px] text-gray-400 text-center">
                ⚠️ Tabela de referência geral. Consulte a loja para medidas específicas de cada peça.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Cart Drawer ──────────────────────────────────────────────────
function CartDrawer({
  open,
  onClose,
  cor,
  storeName,
  whatsapp,
  storeId,
  allProducts = [],
  vitrineSettings: vs,
  storeMetadata,
  urlCupomParam,
}: {
  open: boolean;
  onClose: () => void;
  cor: string;
  storeName: string;
  whatsapp: string;
  storeId: string;
  allProducts?: ShowcaseProduct[];
  /** Configurações da loja vindas do Supabase (inclui dadosPix). Nunca leia localStorage da cliente aqui! */
  vitrineSettings?: VitrineSettings;
  storeMetadata?: Record<string, unknown> | null | undefined;
  urlCupomParam?: string | null;
}) {
  const { items, totalItems, totalPrice, remove, increment, decrement, clear } = useCart();

  // ── Busca lazy da chave Pix — APENAS quando o cliente entra na etapa de pagamento ──
  // A chavePix NÃO vem da query pública inicial (medida de segurança PII/LGPD).
  // Aqui fazemos uma query separada que inclui apenas os campos de pagamento
  // necessários para gerar o QR Code Pix manual, e somente quando o usuário
  // avança para a etapa "pagamento".
  const [pixSettingsFetched, setPixSettingsFetched] = useState(false);
  const [pixSettingsLazy, setPixSettingsLazy] = useState<{
    chavePix?: string;
    tipoChavePix?: string;
    titularPix?: string;
    estado?: string;
  } | null>(null);
  const [codigoCupom, setCodigoCupom] = useState("");
  // Armazena as regras do cupom (tipo + valor), NÃO o desconto estático
  const [cupomAplicado, setCupomAplicado] = useState<{
    codigo: string;
    tipo: "percentual" | "fixo";
    valor: number;
    valor_minimo?: number;
  } | null>(null);
  const [cupomErro, setCupomErro] = useState("");

  // ── Checkout multi-etapa ─────────────────────────────────────────────────
  type CheckoutStep = "cart" | "dados" | "pagamento";
  const [checkoutStep, setCheckoutStep] = useState<CheckoutStep>("cart");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerRua, setCustomerRua] = useState("");
  const [customerNumero, setCustomerNumero] = useState("");
  const [customerBairro, setCustomerBairro] = useState("");
  const [customerCep, setCustomerCep] = useState("");
  const [customerComplemento, setCustomerComplemento] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"pix" | "cartao" | "retirada">("pix");
  const [isSubmitting, setIsSubmitting] = useState(false);

  // ── Estado do Pix Dinâmico Asaas ────────────────────────────────────────────
  type PixAsaasStatus = "idle" | "gerando" | "aguardando" | "confirmado" | "expirado" | "erro";
  const [pixAsaasStatus, setPixAsaasStatus] = useState<PixAsaasStatus>("idle");
  const [pixChargeData, setPixChargeData] = useState<{
    chargeId: string;
    pixCode: string;
    encodedImage: string; // QR Code base64 do Asaas (sem API externa)
    expiresAt: string;
  } | null>(null);
  const [pixCountdown, setPixCountdown] = useState(0); // segundos restantes
  const [pixOrderId, setPixOrderId] = useState<string | null>(null); // UUID do pedido criado

  // Auto-preenchimento de endereço via ViaCEP quando CEP tem 8 dígitos
  const lastFetchedRuaRef = useRef<string>("");
  const lastFetchedBairroRef = useRef<string>("");

  useEffect(() => {
    const digits = customerCep.replace(/\D/g, "");
    if (digits.length !== 8) return;
    let cancelled = false;

    const timer = setTimeout(() => {
      fetch(`https://viacep.com.br/ws/${digits}/json/`)
        .then((r) => r.json())
        .then((d: { erro?: boolean | string; logradouro?: string; bairro?: string }) => {
          if (cancelled) return;
          if (d.erro === true || d.erro === "true") {
            toast.info("CEP não localizado. Por favor, preencha rua e bairro manualmente.");
            return;
          }
          if (d.logradouro) {
            setCustomerRua((prev) => {
              // Só substitui se o campo estiver vazio ou se for o logradouro anteriormente preenchido via CEP (preserva edições manuais)
              if (prev.trim() === "" || prev === lastFetchedRuaRef.current) {
                lastFetchedRuaRef.current = d.logradouro!;
                return d.logradouro!;
              }
              return prev;
            });
          }
          if (d.bairro) {
            setCustomerBairro((prev) => {
              if (prev.trim() === "" || prev === lastFetchedBairroRef.current) {
                lastFetchedBairroRef.current = d.bairro!;
                return d.bairro!;
              }
              return prev;
            });
          }
        })
        .catch(() => {
          if (!cancelled) {
            toast.info("Não foi possível consultar o CEP automaticamente. Preencha o endereço manualmente.");
          }
        });
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [customerCep]);

  function resetCheckout() {
    setCheckoutStep("cart");
    setCustomerName(""); setCustomerPhone(""); setCustomerEmail("");
    setCustomerRua(""); setCustomerNumero(""); setCustomerBairro("");
    setCustomerCep(""); setCustomerComplemento("");
    setPaymentMethod("pix"); setIsSubmitting(false);
    // Reset Pix dinâmico
    setPixAsaasStatus("idle"); setPixChargeData(null);
    setPixCountdown(0); setPixOrderId(null);
  }

  // ── Fetch lazy das configurações de Pix (somente ao entrar na etapa "pagamento") ──
  // SEGURANÇA: A query pública da vitrine NÃO retorna chavePix (PII/LGPD).
  // Este useEffect busca as configurações de Pix em uma query separada,
  // com escopo limitado a metadata->vitrineSettings, somente quando necessário.
  // Isso também reduz o payload da carga inicial da vitrine.
  useEffect(() => {
    if (checkoutStep !== "pagamento" || pixSettingsFetched) return;
    if (!storeId || storeId === "") return;
    // Marca como "em busca" imediatamente para evitar múltiplas chamadas
    setPixSettingsFetched(true);
    // 1. Verifica primeiro nos vitrineSettings do metadata já carregado (sem chavePix)
    const localVS = vs;
    if (localVS?.chavePix) {
      // Veio do localStorage do próprio dispositivo da lojista (configuração offline)
      setPixSettingsLazy({
        chavePix: localVS.chavePix,
        ...(localVS.tipoChavePix ? { tipoChavePix: localVS.tipoChavePix } : {}),
        ...(localVS.titularPix   ? { titularPix:   localVS.titularPix   } : {}),
        ...(localVS.estado       ? { estado:       localVS.estado       } : {}),
      });
      return;
    }
    // 2. Busca no Supabase apenas a sub-chave vitrineSettings (que inclui chavePix)
    //    Esta query é feita somente quando o cliente confirma que quer pagar com Pix.
    supabase
      .from("stores")
      .select("metadata->vitrineSettings")
      .eq("id", storeId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error || !data) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const vs2 = (data as Record<string, any>)["vitrineSettings"] as Record<string, unknown> | null;
        if (vs2) {
          setPixSettingsLazy({
            ...(vs2["chavePix"]     ? { chavePix:     vs2["chavePix"]     as string } : {}),
            ...(vs2["tipoChavePix"] ? { tipoChavePix: vs2["tipoChavePix"] as string } : {}),
            ...(vs2["titularPix"]   ? { titularPix:   vs2["titularPix"]   as string } : {}),
            ...(vs2["estado"]       ? { estado:       vs2["estado"]       as string } : {}),
          });
        }
      });
  }, [checkoutStep, storeId, pixSettingsFetched, vs]);

  // Fix 3: Opções de frete lidas do localStorage (mesma config do loja.frete.tsx)
  type OpcaoFrete = {
    id: string;
    label: string;
    ativa: boolean;
    valor?: number;
    gratis?: boolean;
    prazo?: string;
    freteGratisMinimoAtivo?: boolean;
    freteGratisMinimo?: number;
  };
  // Recalcula o desconto dinamicamente sempre que o carrinho ou o cupom muda
  const valorDesconto = useMemo(() => {
    if (!cupomAplicado || totalPrice <= 0) return 0;
    if (cupomAplicado.valor_minimo && totalPrice < cupomAplicado.valor_minimo) return 0;
    if (cupomAplicado.tipo === "percentual") {
      return (totalPrice * cupomAplicado.valor) / 100;
    }
    return Math.min(cupomAplicado.valor, totalPrice);
  }, [cupomAplicado, totalPrice]);

  const opcoesFreteDisponiveis = useMemo((): OpcaoFrete[] => {
    try {
      const cloudFrete = (storeMetadata as Record<string, unknown> | null)?.["frete"] as {
        opcoes?: OpcaoFrete[];
        freteGratisMinimoAtivo?: boolean;
        freteGratisMinimo?: string;
      } | undefined;

      let cfg = cloudFrete;
      if (!cfg) {
        const raw =
          localStorage.getItem(`vestui_frete_config_${storeId}`) ||
          localStorage.getItem(`vestuli_frete_config_${storeId}`);
        if (raw) {
          cfg = JSON.parse(raw);
        }
      }
      if (!cfg) return [];

      const minGratis = cfg.freteGratisMinimoAtivo
        ? parseFloat((cfg.freteGratisMinimo ?? "0").replace(",", ".")) || 0
        : 0;

      return (cfg.opcoes ?? [])
        .filter((o) => o.ativa)
        .map((o) => ({
          ...o,
          // Frete grátis por valor mínimo examina o subtotal líquido de desconto
          valor:
            o.gratis || (minGratis > 0 && totalPrice - valorDesconto >= minGratis)
              ? 0
              : (o.valor ?? 0),
        }));
    } catch {
      return [];
    }
  }, [storeMetadata, storeId, totalPrice, valorDesconto]);

  const [freteSelecionadoId, setFreteSelecionadoId] = useState<string>("");
  const freteSelecionado = opcoesFreteDisponiveis.find((o) => o.id === freteSelecionadoId) ?? null;
  const valorFrete = freteSelecionado?.valor ?? 0;

  const isRetirada = Boolean(
    paymentMethod === "retirada" ||
    /retira|busca|balc[aã]o/i.test(freteSelecionado?.label ?? "") ||
    /retira|busca|balc[aã]o/i.test(freteSelecionado?.id ?? "")
  );

  const totalFinal = Math.max(totalPrice - valorDesconto + valorFrete, 0);

  const aplicarCupom = (codigoOverride?: string | unknown) => {
    const rawCodigo = typeof codigoOverride === "string" ? codigoOverride : codigoCupom;
    // Sanitização profunda: remove espaços comuns, quebras de linha e caracteres invisíveis
    const codigo = (rawCodigo || "").replace(/[\s\u200B-\u200D\uFEFF]/g, "").toUpperCase();
    if (!codigo) return;
    try {
      // 1. Busca primeiro nos cupons centralizados na nuvem (Supabase store.metadata)
      const nuvemCupons = (storeMetadata as Record<string, unknown> | null)?.["cupons"];
      let lista: Array<{
        id: string; codigo: string; tipo: "percentual" | "fixo"; valor: number;
        usos: number; ativo: boolean; limite?: number; validade?: string; valor_minimo?: number;
      }> = [];

      if (Array.isArray(nuvemCupons) && nuvemCupons.length > 0) {
        lista = nuvemCupons as typeof lista;
      } else {
        // Fallback local caso o navegador tenha cache offline
        const raw =
          localStorage.getItem(`vestui_cupons_${storeId}`) ||
          localStorage.getItem(`vestuli_cupons_${storeId}`);
        if (raw) {
          try { lista = JSON.parse(raw); } catch { lista = []; }
        }
      }
      const cupom = lista.find((c) => c.codigo.toUpperCase() === codigo);
      if (!cupom) { setCupomErro("Cupom não encontrado."); return; }
      if (!cupom.ativo) { setCupomErro("Este cupom está inativo."); return; }
      if (cupom.validade) {
        const datePart = cupom.validade.slice(0, 10);
        if (new Date(`${datePart}T23:59:59.999`).getTime() < Date.now()) {
          setCupomErro("Este cupom expirou."); return;
        }
      }
      if (cupom.limite && cupom.usos >= cupom.limite) {
        setCupomErro("Limite de uso deste cupom atingido."); return;
      }
      if ((cupom as any).valor_minimo && totalPrice < (cupom as any).valor_minimo) {
        setCupomErro(`Este cupom é válido apenas para compras a partir de ${brl((cupom as any).valor_minimo)}.`); return;
      }
      // Salva as regras — o desconto será calculado dinamicamente
      setCupomAplicado({ codigo: cupom.codigo, tipo: cupom.tipo, valor: cupom.valor, valor_minimo: (cupom as any).valor_minimo });
      setCodigoCupom(cupom.codigo);
      setCupomErro("");
      toast.success(`Cupom ${cupom.codigo} aplicado! 🎉`);
    } catch {
      setCupomErro("Erro ao validar cupom.");
    }
  };

  // Auto-aplica cupom vindo via link promocional (?c=CODE ou ?cupom=CODE)
  useEffect(() => {
    if (!urlCupomParam || cupomAplicado) return;
    setCodigoCupom(urlCupomParam);
    if (totalPrice > 0) {
      aplicarCupom(urlCupomParam);
    }
  }, [urlCupomParam, totalPrice, cupomAplicado]);

  const removerCupom = () => {
    setCupomAplicado(null);
    setCodigoCupom("");
    setCupomErro("");
  };

  // ── Inicia o Pix Dinâmico via Edge Function Asaas ───────────────────────────
  // Chamado quando a cliente clica "Confirmar" com Pix selecionado
  // e a loja tem Vestui Pay ativo (gateway_provider = 'asaas').
  async function handlePixDinamico(orderId: string): Promise<"asaas" | "manual"> {
    setPixAsaasStatus("gerando");
    setPixOrderId(orderId);
    try {
      const supabaseUrl = (supabase as unknown as { supabaseUrl: string }).supabaseUrl
        || import.meta.env["VITE_SUPABASE_URL"]
        || "";
      const fnUrl = `${supabaseUrl}/functions/v1/asaas-create-pix`;
      const res = await fetch(fnUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId,
          orderId,
          amount: totalFinal,
          customerName: customerName.trim(),
        }),
      });
      const data = await res.json() as {
        chargeId?: string;
        pixCode?: string;
        encodedImage?: string;
        expiresAt?: string;
        error?: string;
      };

      if (!res.ok || data.error === "vestui_pay_inactive" || !data.chargeId) {
        // Vestui Pay não ativado → cai para o fluxo manual (Pix estático)
        setPixAsaasStatus("idle");
        return "manual";
      }

      setPixChargeData({
        chargeId:     data.chargeId!,
        pixCode:      data.pixCode!,
        encodedImage: data.encodedImage!,
        expiresAt:    data.expiresAt!,
      });
      const secsLeft = Math.floor(
        (new Date(data.expiresAt!).getTime() - Date.now()) / 1000
      );
      setPixCountdown(Math.max(secsLeft, 0));
      setPixAsaasStatus("aguardando");
      return "asaas";
    } catch {
      setPixAsaasStatus("idle");
      return "manual";
    }
  }

  // ── Countdown timer do Pix ───────────────────────────────────────────────────
  useEffect(() => {
    if (pixAsaasStatus !== "aguardando" || pixCountdown <= 0) return;
    const t = setInterval(() => {
      setPixCountdown((s) => {
        if (s <= 1) {
          setPixAsaasStatus("expirado");
          clearInterval(t);
          return 0;
        }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [pixAsaasStatus, pixCountdown]);

  // ── Polling de status Pix (a cada 4 segundos) ───────────────────────────────
  useEffect(() => {
    if (pixAsaasStatus !== "aguardando" || !pixChargeData?.chargeId) return;
    const supabaseUrl = (supabase as unknown as { supabaseUrl: string }).supabaseUrl
      || import.meta.env["VITE_SUPABASE_URL"]
      || "";
    const interval = setInterval(async () => {
      try {
        const res = await fetch(
          `${supabaseUrl}/functions/v1/asaas-charge-status?chargeId=${pixChargeData.chargeId}&storeId=${storeId}`,
        );
        const { status } = await res.json() as { status: string };
        if (status === "RECEIVED" || status === "CONFIRMED") {
          setPixAsaasStatus("confirmado");
          clearInterval(interval);
          // Limpa carrinho após confirmação automática
          clear();
          setCupomAplicado(null);
          setCodigoCupom("");
          setFreteSelecionadoId("");
        }
      } catch { /* polling falha silenciosamente */ }
    }, 4000);
    return () => clearInterval(interval);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pixAsaasStatus, pixChargeData?.chargeId]);

  async function handleCheckout() {
    if (isSubmitting) return;
    setIsSubmitting(true);

    try {
      const infoCupom = cupomAplicado
        ? { codigo: cupomAplicado.codigo, desconto: valorDesconto }
        : undefined;
      const infoFrete = freteSelecionado
        ? { label: freteSelecionado.label, valor: valorFrete }
        : undefined;

      // ── 1) Incrementa uso do cupom (Atômico no PostgreSQL + fallback) ────
      if (cupomAplicado) {
        try {
          // 1a. Tenta incremento atômico no PostgreSQL (FOR UPDATE — previne race conditions)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { data: rpcRes, error: rpcErr } = await (supabase.rpc as any)(
            "increment_coupon_usage",
            {
              p_store_id: storeId,
              p_coupon_code: cupomAplicado.codigo,
            },
          );

          if (!rpcErr && (rpcRes as any)?.success) {
            // Sucesso atômico! Sincroniza cache local se disponível
            const chave = `vestui_cupons_${storeId}`;
            const raw = localStorage.getItem(chave);
            if (raw) {
              try {
                const lista = JSON.parse(raw) as Array<{ codigo: string; usos: number }>;
                const atualizado = lista.map((c) =>
                  c.codigo === cupomAplicado.codigo ? { ...c, usos: ((rpcRes as any).novo_usos ?? c.usos + 1) } : c,
                );
                localStorage.setItem(chave, JSON.stringify(atualizado));
              } catch { /* silencia */ }
            }
          } else {
            // 1b. Fallback caso a RPC ainda não esteja disponível no banco
            const chave = `vestui_cupons_${storeId}`;
            const raw =
              localStorage.getItem(chave) ||
              localStorage.getItem(`vestui_cupons_${storeId}`) ||
              localStorage.getItem(`vestuli_cupons_${storeId}`);
            if (raw) {
              const lista = JSON.parse(raw) as Array<{ codigo: string; usos: number }>;
              const atualizado = lista.map((c) =>
                c.codigo === cupomAplicado.codigo ? { ...c, usos: c.usos + 1 } : c,
              );
              localStorage.setItem(chave, JSON.stringify(atualizado));
              try {
                const { data: sd } = await supabase
                  .from("stores")
                  .select("metadata")
                  .eq("id", storeId)
                  .maybeSingle();
                const cm = (sd?.metadata as Record<string, unknown>) || {};
                await supabase
                  .from("stores")
                  .update({ metadata: { ...cm, cupons: atualizado } as never })
                  .eq("id", storeId);
              } catch { /* Falha silenciosa — não bloqueia o checkout */ }
            }
          }
        } catch { /* silencia */ }
      }

      // ── 2) Calcula número sequencial do pedido via Supabase RPC ────
      let numeroPedido = `#${Date.now().toString().slice(-4)}${Math.floor(10 + Math.random() * 90)}`;
      try {
        const { data: rpcNum, error: rpcErr } = await supabase.rpc("generate_order_number", {
          p_store_id: storeId,
        });
        if (!rpcErr && rpcNum) {
          numeroPedido = rpcNum;
        }
      } catch {
        /* fallback com código único garantido */
      }

      // ── 3) Persiste no Supabase (tabela orders) ──────────────────────
      const { fee: calculatedFee, net: calculatedNet } = calculateOrderNet(totalFinal, paymentMethod);

      try {
        const { data: insertedOrder, error } = await supabase.from("orders").insert({
          store_id: storeId,
          numero: numeroPedido,
          customer_name: customerName.trim(),
          customer_phone: customerPhone.trim(),
          customer_email: customerEmail.trim() || null,
          customer_address: isRetirada
            ? { modalidade: "retirada", descricao: "Retirada presencial na loja / balcão" }
            : {
                cep: customerCep.trim(),
                rua: customerRua.trim(),
                numero: customerNumero.trim(),
                bairro: customerBairro.trim(),
                complemento: customerComplemento.trim(),
              },
          items: items.map((i) => ({
            produtoId: i.id,
            nome: i.nome,
            tamanho: i.tamanho,
            cor: i.cor,
            qtd: i.quantidade,
            preco: i.preco,
          })),
          subtotal: totalPrice,
          frete_valor: valorFrete,
          frete_tipo: freteSelecionado?.label ?? null,
          desconto: valorDesconto,
          cupom: cupomAplicado?.codigo ?? null,
          total: totalFinal,
          payment_method: paymentMethod,
          payment_fee: calculatedFee,
          net_amount: calculatedNet,
          payment_status: "pendente",
          status: "novo",
        }).select("id").maybeSingle();
        if (error) throw error;

        // ── Pix Dinâmico Asaas: tenta criar cobrança automática ────────────────
        if (paymentMethod === "pix" && insertedOrder?.id) {
          const pixMode = await handlePixDinamico(insertedOrder.id);
          if (pixMode === "asaas") {
            // Pix dinâmico ativo: a vitrine exibe QR Code + aguarda confirmação via webhook
            return;
          }
        }
      } catch (err) {
        console.error("Erro ao salvar pedido no Supabase:", err);
        // fallback: salva no localStorage para não bloquear o checkout
        try {
          const chaveOrders = `vestui_orders_${storeId}`;
          const rawOrders = localStorage.getItem(chaveOrders) || "[]";
          const existentes = JSON.parse(rawOrders) as unknown[];
          localStorage.setItem(chaveOrders, JSON.stringify([{
            id: crypto.randomUUID(),
            numero: numeroPedido,
            cliente: customerName,
            telefone: customerPhone,
            criadoEm: new Date().toISOString(),
            status: "novo",
            pagamento: paymentMethod,
            frete: valorFrete,
            desconto: valorDesconto,
            cupom: cupomAplicado?.codigo,
            itens: items.map((i) => ({
              produtoId: i.id,
              nome: i.nome,
              tamanho: i.tamanho,
              cor: i.cor,
              qtd: i.quantidade,
              preco: i.preco,
            })),
          }, ...existentes]));
        } catch { /* silencia */ }
      }

      // ── 4) Monta mensagem WhatsApp enriquecida com dados da cliente ──
      const enderecoStr = [
        customerRua, customerNumero && `nº ${customerNumero}`,
        customerBairro, customerCep && `CEP ${customerCep}`,
        customerComplemento,
      ].filter(Boolean).join(", ");

      const metodoPagamentoLabel = {
        pix: "💠 Pix",
        cartao: "💳 Cartão de Crédito",
        retirada: "🏪 Retirada na Loja",
      }[paymentMethod];

      const entregaStr = isRetirada
        ? "📍 Entrega: 🏪 Retirada no balcão da loja"
        : (enderecoStr ? `📍 Endereço de entrega: ${enderecoStr}` : null);

      const extraLines = [
        `👤 Cliente: ${customerName}`,
        `📱 WhatsApp: ${customerPhone}`,
        entregaStr,
        `💳 Pagamento: ${metodoPagamentoLabel}`,
        `🔖 Pedido: ${numeroPedido}`,
      ].filter((line): line is string => Boolean(line));

      const infoCupomWpp = infoCupom;
      const infoFreteWpp = infoFrete;
      const fullMsg = formatWhatsAppMessage(
        storeName,
        items,
        totalFinal,
        infoCupomWpp,
        infoFreteWpp,
        extraLines,
      );

      if (!whatsapp) {
        try {
          void navigator.clipboard?.writeText(fullMsg);
        } catch { /* silencia */ }
        toast.info("WhatsApp da loja não configurado", {
          description: "O resumo do pedido foi copiado! Você pode encaminhar para a loja no WhatsApp.",
        });
      }

      // Monta URL manualmente para incluir dados extras na mensagem
      const digits = (whatsapp || "").replace(/\D/g, "");
      if (digits.length >= 8) {
        const phone = digits.startsWith("55") ? digits : `55${digits}`;
        window.open(`https://wa.me/${phone}?text=${encodeURIComponent(fullMsg)}`, "_blank", "noopener,noreferrer");
      } else {
        window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(fullMsg)}`, "_blank", "noopener,noreferrer");
      }

      // ── 5) Limpa estado ──────────────────────────────────────────────
      clear();
      setCupomAplicado(null);
      setCodigoCupom("");
      setFreteSelecionadoId("");
      resetCheckout();
      onClose();
      toast.success(`Pedido ${numeroPedido} registrado!`, {
        description: "Sua mensagem foi aberta no WhatsApp da loja.",
      });
    } catch (err) {
      console.error("[handleCheckout] Erro inesperado:", err);
      toast.error("Ocorreu um erro ao finalizar o pedido. Tente novamente.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <>
      {/* Overlay */}
      {open && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      )}

      {/* Drawer */}
      <div
        className={`fixed right-0 top-0 z-50 flex h-full w-full max-w-sm flex-col bg-white shadow-2xl transition-transform duration-300 ease-out ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
          <div>
            <h2 className="font-display text-lg font-bold text-gray-900">Seu carrinho</h2>
            <p className="text-xs text-gray-400">
              {totalItems} {totalItems === 1 ? "item" : "itens"}
            </p>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 transition-colors"
            aria-label="Fechar carrinho"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Items */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-3xl bg-gray-100 text-gray-400 mb-4">
                <ShoppingBag className="h-7 w-7" />
              </div>
              <p className="font-medium text-gray-500">Carrinho vazio</p>
              <p className="mt-1 text-sm text-gray-400">Adicione produtos para continuar</p>
              <button
                onClick={onClose}
                className="mt-5 rounded-full px-5 py-2 text-sm font-medium text-white transition-all hover:opacity-90"
                style={{ backgroundColor: cor }}
              >
                Ver produtos
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {items.map((item) => (
                <div
                  key={`${item.id}::${item.tamanho}::${item.cor}`}
                  className="flex gap-3 rounded-2xl border border-gray-100 bg-gray-50/50 p-3"
                >
                  <img
                    src={item.imagem}
                    alt={item.nome}
                    className="h-20 w-20 flex-shrink-0 rounded-xl object-cover"
                  />
                  <div className="flex flex-1 flex-col justify-between min-w-0">
                    <div>
                      <p className="text-sm font-semibold text-gray-900 leading-snug line-clamp-2">
                        {item.nome}
                      </p>
                      {(item.tamanho !== "Único" || item.cor) && (
                        <p className="mt-0.5 text-xs text-gray-400">
                          {[item.tamanho !== "Único" ? item.tamanho : "", item.cor]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-bold" style={{ color: cor }}>
                        {brl(item.preco * item.quantidade)}
                      </p>
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => {
                            if (item.quantidade === 1) {
                              remove(item.id, item.tamanho, item.cor);
                            } else {
                              decrement(item.id, item.tamanho, item.cor);
                            }
                          }}
                          className="flex h-7 w-7 items-center justify-center rounded-full border border-gray-200 text-gray-600 transition-colors hover:bg-gray-100"
                        >
                          {item.quantidade === 1 ? (
                            <X className="h-3 w-3" />
                          ) : (
                            <Minus className="h-3 w-3" />
                          )}
                        </button>
                        <span className="w-6 text-center text-sm font-semibold">
                          {item.quantidade}
                        </span>
                        <button
                          onClick={() => {
                            const prod = allProducts.find((p) => p.id === item.id);
                            const sizes = (prod?.sizes ?? {}) as Record<string, number>;
                            const maxEstoque =
                              (item.tamanho && item.tamanho in sizes
                                ? sizes[item.tamanho]
                                : prod?.totalEstoque) ??
                              item.maxQuantity ??
                              99;
                            if (item.quantidade < maxEstoque) {
                              increment(item.id, item.tamanho, item.cor);
                            }
                          }}
                          className="flex h-7 w-7 items-center justify-center rounded-full border border-gray-200 text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                          disabled={(() => {
                            const prod = allProducts.find((p) => p.id === item.id);
                            const sizes = (prod?.sizes ?? {}) as Record<string, number>;
                            const maxEstoque =
                              (item.tamanho && item.tamanho in sizes
                                ? sizes[item.tamanho]
                                : prod?.totalEstoque) ??
                              item.maxQuantity ??
                              99;
                            return item.quantidade >= maxEstoque;
                          })()}
                          title={(() => {
                            const prod = allProducts.find((p) => p.id === item.id);
                            const sizes = (prod?.sizes ?? {}) as Record<string, number>;
                            const maxEstoque =
                              (item.tamanho && item.tamanho in sizes
                                ? sizes[item.tamanho]
                                : prod?.totalEstoque) ??
                              item.maxQuantity ??
                              99;
                            return item.quantidade >= maxEstoque
                              ? `Estoque máximo atingido para o tamanho ${item.tamanho} (${maxEstoque} un.)`
                              : undefined;
                          })()}
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        {items.length > 0 && (
          <div className="border-t border-gray-100 px-5 py-5">
            {/* Campo de cupom */}
            {!cupomAplicado ? (
              <div className="mb-4">
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="Cupom de desconto"
                    value={codigoCupom}
                    onChange={(e) => { setCodigoCupom(e.target.value.toUpperCase()); setCupomErro(""); }}
                    className="h-9 flex-1 rounded-xl border border-gray-200 px-3 text-sm text-gray-900 placeholder:text-gray-400 focus:border-current focus:outline-none focus:ring-2 focus:ring-current/20 uppercase"
                    style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties}
                  />
                  <button
                    onClick={() => aplicarCupom()}
                    className="h-9 rounded-xl px-3 text-xs font-semibold text-white transition-all hover:opacity-90"
                    style={{ backgroundColor: cor }}
                  >
                    Aplicar
                  </button>
                </div>
                {cupomErro && <p className="mt-1 text-xs text-red-500">{cupomErro}</p>}
              </div>
            ) : (
              <div className="mb-4 space-y-1">
                <div className={`flex items-center justify-between rounded-xl px-3 py-2 ${
                  valorDesconto > 0 ? "bg-green-50" : "bg-amber-50 border border-amber-200"
                }`}>
                  <span className={`text-xs font-semibold ${valorDesconto > 0 ? "text-green-700" : "text-amber-800"}`}>
                    Cupom <span className="font-bold">{cupomAplicado.codigo}</span> {valorDesconto > 0 ? "aplicado" : "pausado"}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-bold ${valorDesconto > 0 ? "text-green-700" : "text-amber-700"}`}>
                      {valorDesconto > 0 ? `-${brl(valorDesconto)}` : "R$ 0,00"}
                    </span>
                    <button onClick={removerCupom} className="text-gray-400 hover:text-gray-600">
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                {cupomAplicado.valor_minimo && totalPrice < cupomAplicado.valor_minimo && (
                  <p className="text-[11px] text-amber-700 px-1">
                    ⚠️ Este cupom exige compra mínima de {brl(cupomAplicado.valor_minimo)}. Adicione mais {brl(cupomAplicado.valor_minimo - totalPrice)} para reativar o desconto!
                  </p>
                )}
              </div>
            )}
            {/* Seletor de frete */}
            {opcoesFreteDisponiveis.length > 0 && (
              <div className="mb-4">
                <p className="mb-2 text-xs font-semibold text-gray-500">Entrega</p>
                <div className="space-y-1.5">
                  {opcoesFreteDisponiveis.map((opcao) => (
                    <button
                      key={opcao.id}
                      onClick={() => setFreteSelecionadoId(opcao.id)}
                      className="flex w-full items-center justify-between rounded-xl border px-3 py-2 text-sm transition-all"
                      style={
                        freteSelecionadoId === opcao.id
                          ? { borderColor: cor, backgroundColor: `${cor}12`, color: cor }
                          : { borderColor: "#e5e7eb", color: "#374151" }
                      }
                    >
                      <span className="font-medium">{opcao.label}</span>
                      <span className="font-semibold">
                        {opcao.valor === 0 ? "Grátis" : brl(opcao.valor ?? 0)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {/* Totais */}
            <div className="mb-4 space-y-1">
              <div className="flex items-center justify-between text-sm text-gray-500">
                <span>Subtotal</span><span>{brl(totalPrice)}</span>
              </div>
              {cupomAplicado && (
                <div className="flex items-center justify-between text-sm text-green-600">
                  <span>Desconto {valorDesconto === 0 && "(Abaixo do mínimo)"}</span>
                  <span>{valorDesconto > 0 ? `-${brl(valorDesconto)}` : "R$ 0,00"}</span>
                </div>
              )}
              {freteSelecionado && (
                <div className="flex items-center justify-between text-sm text-gray-500">
                  <span>Frete ({freteSelecionado.label})</span>
                  <span>{valorFrete === 0 ? "Grátis" : `+ ${brl(valorFrete)}`}</span>
                </div>
              )}
              <div className="flex items-center justify-between text-base font-bold text-gray-900">
                <span>Total</span><span>{brl(totalFinal)}</span>
              </div>
            </div>
            {!whatsapp && (
              <div className="mb-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                <p className="text-xs leading-relaxed text-amber-700">
                  Esta loja não configurou o WhatsApp. Seu pedido será copiado.
                </p>
              </div>
            )}
            <button
              onClick={() => {
                if (opcoesFreteDisponiveis.length > 0 && !freteSelecionadoId) {
                  toast.error("Por favor, selecione uma opção de entrega ou retirada para continuar.");
                  return;
                }
                setCheckoutStep("dados");
              }}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-semibold text-white transition-all hover:opacity-90"
              style={{ backgroundColor: cor }}
            >
              <User className="h-4 w-4" />
              Continuar para dados de entrega
            </button>
            <p className="mt-2 text-center text-[11px] text-gray-400">
              Informe seus dados para finalizar o pedido
            </p>
          </div>
        )}
      </div>

      {/* Checkout Overlay: Etapa Dados */}
      {checkoutStep === "dados" && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setCheckoutStep("cart")} />
          <div className="relative z-10 w-full max-w-sm rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-gray-100">
              <div>
                <h3 className="font-display text-base font-bold text-gray-900">Dados de entrega</h3>
                <p className="text-xs text-gray-400">Etapa 1 de 2</p>
              </div>
              <button onClick={() => setCheckoutStep("cart")} className="flex h-8 w-8 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="px-5 py-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-gray-600">Nome completo *</label>
                <div className="relative">
                  <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                  <input type="text" placeholder="Seu nome" value={customerName} onChange={(e) => setCustomerName(e.target.value)}
                    className="h-10 w-full rounded-xl border border-gray-200 pl-9 pr-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                    style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties} />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-gray-600">WhatsApp (com DDD) *</label>
                <div className="relative">
                  <Phone className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                  <input
                    type="tel"
                    inputMode="numeric"
                    placeholder="(99) 99999-9999"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(formatPhoneBr(e.target.value))}
                    className="h-10 w-full rounded-xl border border-gray-200 pl-9 pr-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                    style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties}
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-gray-600">E-mail (opcional)</label>
                <input type="email" placeholder="seu@email.com" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)}
                  className="h-10 w-full rounded-xl border border-gray-200 px-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                  style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties} />
              </div>

              {isRetirada ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-800 flex items-start gap-2">
                  <span className="text-base mt-0.5">🏪</span>
                  <div>
                    <p className="font-semibold">Retirada na Loja selecionada</p>
                    <p className="text-[11px] text-emerald-700 mt-0.5">
                      Você combinará a retirada diretamente no balcão. Não é necessário preencher endereço de entrega.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  <p className="pt-1 text-xs font-semibold text-gray-500 flex items-center gap-1.5">
                    <Home className="h-3.5 w-3.5" /> Endereço de entrega *
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="CEP (ex: 01310-100)"
                      value={customerCep}
                      onChange={(e) => setCustomerCep(formatCepBr(e.target.value))}
                      className="h-10 w-full rounded-xl border border-gray-200 px-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                      style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties}
                    />
                    <input type="text" placeholder="Bairro" value={customerBairro} onChange={(e) => setCustomerBairro(e.target.value)}
                      className="h-10 w-full rounded-xl border border-gray-200 px-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                      style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties} />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="col-span-2">
                      <input type="text" placeholder="Rua / Av. *" value={customerRua} onChange={(e) => setCustomerRua(e.target.value)}
                        className="h-10 w-full rounded-xl border border-gray-200 px-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                        style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties} />
                    </div>
                    <input type="text" placeholder="Nº *" value={customerNumero} onChange={(e) => setCustomerNumero(e.target.value)}
                      className="h-10 w-full rounded-xl border border-gray-200 px-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                      style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties} />
                  </div>
                  <input type="text" placeholder="Complemento (apto, bloco...)" value={customerComplemento} onChange={(e) => setCustomerComplemento(e.target.value)}
                    className="h-10 w-full rounded-xl border border-gray-200 px-3 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2"
                    style={{ "--tw-ring-color": `${cor}33` } as React.CSSProperties} />
                </>
              )}
            </div>
            <div className="px-5 pb-6">
              <button
                onClick={() => {
                  if (!customerName.trim()) {
                    toast.error("Informe seu nome completo para continuar.");
                    return;
                  }
                  const phoneDigits = customerPhone.replace(/\D/g, "");
                  if (phoneDigits.length < 10 || phoneDigits.length > 11) {
                    toast.error("Informe um WhatsApp válido com DDD (ex: 11 99999-9999).");
                    return;
                  }
                  if (customerEmail.trim()) {
                    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                    if (!emailRegex.test(customerEmail.trim())) {
                      toast.error("Informe um e-mail válido ou deixe o campo em branco.");
                      return;
                    }
                  }
                  if (!isRetirada && (!customerRua.trim() || !customerNumero.trim())) {
                    toast.error("Informe a rua e o número para a entrega.");
                    return;
                  }
                  setCheckoutStep("pagamento");
                }}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-semibold text-white transition-all hover:opacity-90"
                style={{ backgroundColor: cor }}
              >
                <CreditCard className="h-4 w-4" />
                Ir para pagamento
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Checkout Overlay: Etapa Pagamento */}
      {checkoutStep === "pagamento" && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setCheckoutStep("dados")} />
          <div className="relative z-10 w-full max-w-sm rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-gray-100">
              <div>
                <h3 className="font-display text-base font-bold text-gray-900">Forma de pagamento</h3>
                <p className="text-xs text-gray-400">Etapa 2 de 2</p>
              </div>
              <button onClick={() => setCheckoutStep("dados")} className="flex h-8 w-8 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="px-5 py-4 space-y-3">
              <div className="rounded-xl bg-gray-50 px-4 py-3 space-y-1 text-sm">
                <div className="flex justify-between text-gray-500"><span>Subtotal</span><span>{brl(totalPrice)}</span></div>
                {cupomAplicado && <div className="flex justify-between text-green-600"><span>Desconto</span><span>-{brl(valorDesconto)}</span></div>}
                {freteSelecionado && <div className="flex justify-between text-gray-500"><span>Frete</span><span>{valorFrete === 0 ? "Grátis" : `+ ${brl(valorFrete)}`}</span></div>}
                <div className="flex justify-between font-bold text-gray-900 pt-1 border-t border-gray-200"><span>Total</span><span>{brl(totalFinal)}</span></div>
              </div>
              <p className="text-xs font-semibold text-gray-500">Como deseja pagar?</p>
              {([
                { id: "pix" as const, label: "Pix", desc: "Aprovação imediata", icon: "💠" },
                { id: "cartao" as const, label: "Cartão de Crédito", desc: "Link de pagamento ou maquininha", icon: "💳" },
                { id: "retirada" as const, label: "Pagar na Retirada", desc: "Pagamento no balcão da loja", icon: "🏪" },
              ] as const).map((opt) => (
                <button key={opt.id} onClick={() => setPaymentMethod(opt.id)}
                  className="flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition-all"
                  style={paymentMethod === opt.id ? { borderColor: cor, backgroundColor: `${cor}10` } : { borderColor: "#e5e7eb" }}>
                  <span className="text-xl">{opt.icon}</span>
                  <div className="flex-1">
                    <p className="text-sm font-semibold text-gray-900">{opt.label}</p>
                    <p className="text-xs text-gray-500">{opt.desc}</p>
                  </div>
                  {paymentMethod === opt.id && <CheckCircle className="h-5 w-5 flex-shrink-0" style={{ color: cor }} />}
                </button>
              ))}

              {/* ── Bloco Pix: Dinâmico (Vestui Pay) ou Manual (fallback) ─── */}
              {paymentMethod === "pix" && (() => {
                // ── Estado: Gerando cobrança ─────────────────────────────────
                if (pixAsaasStatus === "gerando") {
                  return (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 flex flex-col items-center gap-3 text-xs">
                      <Loader2 className="h-7 w-7 animate-spin text-emerald-600" />
                      <p className="font-semibold text-emerald-800">Gerando QR Code Pix...</p>
                      <p className="text-emerald-600 text-center">Conectando com o sistema de pagamento. Aguarde um instante.</p>
                    </div>
                  );
                }

                // ── Estado: Aguardando pagamento (QR Code dinâmico ativo) ────
                if (pixAsaasStatus === "aguardando" && pixChargeData) {
                  const mins = String(Math.floor(pixCountdown / 60)).padStart(2, "0");
                  const secs = String(pixCountdown % 60).padStart(2, "0");
                  return (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5 space-y-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-emerald-800 flex items-center gap-1.5">
                          💠 Pix — Pagamento Automático
                        </span>
                        <span className="text-[10px] font-bold text-orange-600 bg-orange-50 px-2 py-0.5 rounded-full border border-orange-200">
                          ⏱ {mins}:{secs}
                        </span>
                      </div>

                      {/* QR Code base64 do Asaas — sem dependência de API externa */}
                      <div className="flex flex-col items-center gap-2">
                        {pixChargeData.encodedImage ? (
                          <img
                            src={`data:image/png;base64,${pixChargeData.encodedImage}`}
                            alt="QR Code Pix"
                            width={160}
                            height={160}
                            className="rounded-xl border-2 border-emerald-200 bg-white p-2 shadow-sm"
                          />
                        ) : null}
                        <p className="text-[10px] font-semibold text-emerald-700">
                          Valor: <span className="font-bold text-emerald-900">{brl(totalFinal)}</span>
                        </p>
                      </div>

                      {/* Pix Copia e Cola */}
                      <div>
                        <p className="text-[10px] font-semibold text-emerald-700 mb-1">Pix Copia e Cola</p>
                        <div className="flex gap-2 items-stretch">
                          <div className="flex-1 h-[52px] overflow-hidden rounded-lg border border-emerald-100 bg-white px-2 py-1.5">
                            <p className="break-all font-mono text-[9px] leading-tight text-gray-700 select-all">
                              {pixChargeData.pixCode}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(pixChargeData.pixCode);
                              toast.success("Pix Copia e Cola copiado! ✅", {
                                description: "Abra seu banco → Pix → Copia e Cola.",
                              });
                            }}
                            className="shrink-0 px-3 rounded-lg text-[11px] font-semibold text-white transition-opacity hover:opacity-90"
                            style={{ backgroundColor: "#00A857" }}
                          >
                            📋 Copiar
                          </button>
                        </div>
                      </div>

                      {/* Instrução */}
                      <div className="rounded-lg bg-emerald-100/60 px-3 py-2">
                        <p className="text-[10px] leading-relaxed text-emerald-800">
                          <strong>Como pagar:</strong> Escaneie o QR Code ou copie o código acima → abra o app do seu banco → escolha <em>Pix → Copia e Cola</em> → confirme. O pedido é confirmado <strong>automaticamente</strong> — sem precisar enviar comprovante! 🎉
                        </p>
                      </div>

                      {/* Polling indicator */}
                      <div className="flex items-center justify-center gap-2 text-[10px] text-emerald-600">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Verificando pagamento automaticamente...
                      </div>
                    </div>
                  );
                }

                // ── Estado: Pagamento Confirmado ─────────────────────────────
                if (pixAsaasStatus === "confirmado") {
                  return (
                    <div className="rounded-xl border-2 border-emerald-400 bg-emerald-50 p-5 space-y-3 text-center">
                      <div className="flex justify-center">
                        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-emerald-100">
                          <CheckCircle className="h-8 w-8 text-emerald-600" />
                        </div>
                      </div>
                      <div>
                        <p className="font-bold text-emerald-900 text-base">Pagamento confirmado! 🎉</p>
                        <p className="text-xs text-emerald-700 mt-0.5">Seu pedido foi registrado com sucesso.</p>
                      </div>
                      <div className="rounded-lg bg-white border border-emerald-200 px-3 py-2 text-xs text-left space-y-0.5">
                        <p className="text-gray-500">Valor pago:</p>
                        <p className="font-bold text-gray-900 text-base">{brl(totalFinal)}</p>
                      </div>
                      <p className="text-[11px] text-emerald-700">
                        📦 A loja foi notificada e já está separando seu pedido.
                      </p>
                      {whatsapp && (
                        <button
                          type="button"
                          onClick={() => {
                            const digits = whatsapp.replace(/\D/g, "");
                            const phone = digits.startsWith("55") ? digits : `55${digits}`;
                            window.open(`https://wa.me/${phone}`, "_blank", "noopener,noreferrer");
                          }}
                          className="flex h-10 w-full items-center justify-center gap-2 rounded-xl text-sm font-semibold text-white transition-all hover:opacity-90"
                          style={{ backgroundColor: "#25D366" }}
                        >
                          <MessageCircle className="h-4 w-4" /> Falar com a loja
                        </button>
                      )}
                    </div>
                  );
                }

                // ── Estado: Expirado ──────────────────────────────────────────
                if (pixAsaasStatus === "expirado") {
                  return (
                    <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-center space-y-2 text-xs">
                      <p className="font-semibold text-red-700">⏰ QR Code expirado</p>
                      <p className="text-red-600">O tempo de pagamento encerrou. Inicie um novo pedido.</p>
                      <button
                        type="button"
                        onClick={resetCheckout}
                        className="mt-1 px-4 py-2 rounded-lg text-white text-xs font-semibold"
                        style={{ backgroundColor: cor }}
                      >
                        Novo pedido
                      </button>
                    </div>
                  );
                }

                // ── Estado: idle — Pix Manual (fallback / Vestui Pay inativo) ─
                // Usa pixSettingsLazy (carregado lazy ao entrar na etapa de pagamento).
                // Isso garante que a chavePix NUNCA seja enviada no payload da carga
                // inicial da vitrine (proteção de PII/LGPD).
                const pixKey     = pixSettingsLazy?.chavePix ?? "";
                const pixTipo    = pixSettingsLazy?.tipoChavePix ?? "cpf";
                const pixTitular = pixSettingsLazy?.titularPix ?? "";
                const pixCidade  = pixSettingsLazy?.estado ?? "Brasil";
                const pixPayload = pixKey
                  ? generatePixPayload({ key: pixKey, amount: totalFinal,
                      merchantName: pixTitular || storeName, merchantCity: pixCidade, txId: "VESTUI" })
                  : "";
                const pixQrUrl = pixPayload ? generatePixQrCodeUrl(pixPayload, 160) : "";
                const tipoLabel: Record<string, string> = {
                  cpf: "CPF", cnpj: "CNPJ", telefone: "Celular",
                  email: "E-mail", aleatoria: "Chave Aleatória",
                };
                return (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5 space-y-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-emerald-800">💠 Pagamento via Pix</span>
                      {pixKey && (
                        <span className="text-[10px] uppercase font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
                          {tipoLabel[pixTipo] ?? "Pix"}
                        </span>
                      )}
                    </div>
                    {pixKey ? (
                      <>
                        <div>
                          <p className="text-[10px] font-semibold text-emerald-700 mb-1">Chave Pix</p>
                          <div className="flex items-center justify-between bg-white rounded-lg p-2 border border-emerald-100 font-mono text-gray-800">
                            <span className="truncate mr-2 font-semibold text-[12px]">{pixKey}</span>
                            <button type="button"
                              onClick={() => { void navigator.clipboard?.writeText(pixKey); toast.success("Chave Pix copiada! ✅"); }}
                              className="shrink-0 px-2.5 py-1 rounded-md text-[11px] font-semibold text-white"
                              style={{ backgroundColor: cor }}>Copiar chave</button>
                          </div>
                          {pixTitular && <p className="mt-1 text-[11px] text-emerald-700">Favorecido: <span className="font-semibold">{pixTitular}</span></p>}
                        </div>
                        {pixPayload && (
                          <div className="flex gap-2">
                            <img src={pixQrUrl} alt="QR Code Pix" width={80} height={80}
                              className="rounded-lg border border-emerald-100 bg-white p-1 shrink-0" />
                            <div className="flex flex-1 flex-col justify-between">
                              <div className="h-[60px] overflow-hidden rounded-lg border border-emerald-100 bg-white px-2 py-1.5">
                                <p className="break-all font-mono text-[9px] leading-tight text-gray-700 select-all">{pixPayload}</p>
                              </div>
                              <button type="button"
                                onClick={() => { void navigator.clipboard?.writeText(pixPayload); toast.success("Pix Copia e Cola copiado! ✅"); }}
                                className="mt-1 flex h-8 w-full items-center justify-center gap-1 rounded-lg text-[11px] font-semibold text-white"
                                style={{ backgroundColor: "#00A857" }}>📋 Copiar Pix Copia e Cola</button>
                            </div>
                          </div>
                        )}
                        <div className="rounded-lg bg-emerald-100/60 px-3 py-2">
                          <p className="text-[10px] leading-relaxed text-emerald-800">
                            <strong>Como pagar:</strong> Copie a chave ou código → abra seu banco → Pix Copia e Cola → confirme → clique em <em>"Confirmar e abrir WhatsApp"</em> para enviar o comprovante à loja.
                          </p>
                        </div>
                      </>
                    ) : (
                      <p className="text-[11px] text-emerald-700">A chave Pix será enviada no WhatsApp da boutique após você confirmar o pedido.</p>
                    )}
                  </div>
                );
              })()}


              {paymentMethod === "cartao" && (
                <div className="rounded-xl border border-blue-100 bg-blue-50 px-4 py-3 space-y-2 text-xs">
                  <p className="font-semibold text-blue-800 flex items-center gap-1.5">
                    <CreditCard className="h-3.5 w-3.5" /> Pagamento com Cartão de Crédito
                  </p>
                  <p className="text-[11px] text-blue-700">
                    Total do pedido: <strong className="text-blue-900">{brl(totalFinal)}</strong>
                  </p>
                  <div className="rounded-lg border border-blue-200 bg-white/70 px-3 py-2">
                    <p className="text-[10px] leading-relaxed text-blue-700">
                      <strong>Como pagar:</strong> Clique em <em>"Confirmar e abrir WhatsApp"</em> → a loja enviará um link de pagamento seguro ou combinará o pagamento na maquininha.
                    </p>
                  </div>
                </div>
              )}
            </div>
            <div className="px-5 pb-6">
              <button
                onClick={() => { void handleCheckout(); }}
                disabled={isSubmitting}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-semibold text-white transition-all hover:opacity-90 disabled:opacity-60"
                style={{ backgroundColor: "#25D366" }}
              >
                {isSubmitting
                  ? <><Loader2 className="h-4 w-4 animate-spin" /> Registrando pedido...</>
                  : <><MessageCircle className="h-4 w-4" /> Confirmar e abrir WhatsApp</>
                }
              </button>
              <p className="mt-2 text-center text-[11px] text-gray-400">
                Pedido de {customerName || "você"} será enviado para a loja
              </p>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ─── Info Card ────────────────────────────────────────────────────
function InfoCard({
  icon,
  title,
  text,
  cor,
}: {
  icon: React.ReactNode;
  title: string;
  text: string;
  cor: string;
}) {
  return (
    <div className="flex gap-3">
      <div
        className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-2xl text-white"
        style={{ backgroundColor: `${cor}20`, color: cor }}
      >
        {icon}
      </div>
      <div>
        <p className="text-sm font-semibold text-gray-900">{title}</p>
        <p className="mt-0.5 text-xs text-gray-500 leading-relaxed">{text}</p>
      </div>
    </div>
  );
}
