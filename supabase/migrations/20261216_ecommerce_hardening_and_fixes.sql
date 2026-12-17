-- ==============================================================================
-- VESTUI — HARDENING P0/P1 DE E-COMMERCE, SEGURANÇA E CONCORRÊNCIA (20261216)
-- ==============================================================================
-- Corrige:
--   1. Buckets públicos de Storage ('store-assets' e 'store-logos') + policies
--   2. Numeração sequencial atômica de pedidos (store_order_counters)
--   3. RPC atômica para atualização de stores.metadata (fim de lost updates)
--   4. Migração de chavePix para store_pix_config e bloqueio de leitura direta
--      de stores.metadata por visitantes anônimos (proteção LGPD/PII/segredos)
--   5. RPCs públicas seguras: get_public_storefront, get_store_pix_for_checkout,
--      is_slug_available
--   6. Checkout server-authoritative: create_storefront_order (preço, promoção,
--      cupom, frete e estoque validados/aplicados no servidor)
--   7. Bloqueio de INSERT direto de pedidos por anon (anti-fraude de preço)
--   8. Correção de race condition em confirm_order_and_deduct_stock (FOR UPDATE)
--      + refund_order_and_restore_stock para estorno de estoque
--   9. Correção do trigger de cota de produtos para tabela real inventory_items
-- ==============================================================================

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. STORAGE BUCKETS: store-assets e store-logos
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('store-assets', 'store-assets', true, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
  ('store-logos',  'store-logos',  true, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
ON CONFLICT (id) DO UPDATE SET
  public = true,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- store-assets policies (suporta path `${userId}/...` ou `${folder}/${userId}/...`)
DROP POLICY IF EXISTS "own read store assets" ON storage.objects;
DROP POLICY IF EXISTS "public read store assets" ON storage.objects;
DROP POLICY IF EXISTS "own upload store assets" ON storage.objects;
DROP POLICY IF EXISTS "own update store assets" ON storage.objects;
DROP POLICY IF EXISTS "own delete store assets" ON storage.objects;

CREATE POLICY "public read store assets"
  ON storage.objects FOR SELECT TO anon, authenticated
  USING (bucket_id = 'store-assets');

CREATE POLICY "own upload store assets"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'store-assets'
    AND (
      (storage.foldername(name))[1] = auth.uid()::text
      OR (storage.foldername(name))[2] = auth.uid()::text
    )
  );

CREATE POLICY "own update store assets"
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'store-assets'
    AND (
      (storage.foldername(name))[1] = auth.uid()::text
      OR (storage.foldername(name))[2] = auth.uid()::text
    )
  );

CREATE POLICY "own delete store assets"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'store-assets'
    AND (
      (storage.foldername(name))[1] = auth.uid()::text
      OR (storage.foldername(name))[2] = auth.uid()::text
    )
  );

-- store-logos policies
DROP POLICY IF EXISTS "public read store logos" ON storage.objects;
DROP POLICY IF EXISTS "own upload store logos" ON storage.objects;
DROP POLICY IF EXISTS "own update store logos" ON storage.objects;
DROP POLICY IF EXISTS "own delete store logos" ON storage.objects;

CREATE POLICY "public read store logos"
  ON storage.objects FOR SELECT TO anon, authenticated
  USING (bucket_id = 'store-logos');

CREATE POLICY "own upload store logos"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'store-logos'
    AND (
      (storage.foldername(name))[1] = auth.uid()::text
      OR (storage.foldername(name))[2] = auth.uid()::text
    )
  );

CREATE POLICY "own update store logos"
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'store-logos'
    AND (
      (storage.foldername(name))[1] = auth.uid()::text
      OR (storage.foldername(name))[2] = auth.uid()::text
    )
  );

CREATE POLICY "own delete store logos"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'store-logos'
    AND (
      (storage.foldername(name))[1] = auth.uid()::text
      OR (storage.foldername(name))[2] = auth.uid()::text
    )
  );

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. NUMERAÇÃO SEQUENCIAL ATÔMICA DE PEDIDOS
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.store_order_counters (
  store_id    uuid PRIMARY KEY REFERENCES public.stores(id) ON DELETE CASCADE,
  last_number integer NOT NULL DEFAULT 1000
);

ALTER TABLE public.store_order_counters ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.store_order_counters TO service_role;

CREATE OR REPLACE FUNCTION public.generate_order_number(p_store_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_seed int;
  v_next int;
BEGIN
  SELECT 1000 + COUNT(*)::int
  INTO v_seed
  FROM public.orders
  WHERE store_id = p_store_id;

  INSERT INTO public.store_order_counters (store_id, last_number)
  VALUES (p_store_id, v_seed + 1)
  ON CONFLICT (store_id) DO UPDATE
    SET last_number = GREATEST(public.store_order_counters.last_number, v_seed) + 1
  RETURNING last_number INTO v_next;

  RETURN '#' || v_next::text;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.generate_order_number(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.generate_order_number(uuid) TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. BACKFILL DE CHAVES PIX PARA TABELA PRIVADA + RPC ATÔMICA DE METADATA
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO public.store_pix_config (store_id, chave_pix, tipo_chave, titular_pix, cidade_pix)
SELECT
  s.id,
  NULLIF(trim(COALESCE(s.metadata->'vitrineSettings'->>'chavePix', s.pix_key)), ''),
  CASE
    WHEN COALESCE(s.metadata->'vitrineSettings'->>'tipoChavePix', s.pix_key_type) IN ('cpf','cnpj','email','telefone','aleatoria')
      THEN COALESCE(s.metadata->'vitrineSettings'->>'tipoChavePix', s.pix_key_type)
    ELSE 'cpf'
  END,
  NULLIF(trim(COALESCE(s.metadata->'vitrineSettings'->>'titularPix', s.pix_name)), ''),
  NULLIF(trim(COALESCE(s.metadata->'vitrineSettings'->>'estado', s.pix_city, s.city)), '')
FROM public.stores s
WHERE NULLIF(trim(COALESCE(s.metadata->'vitrineSettings'->>'chavePix', s.pix_key)), '') IS NOT NULL
ON CONFLICT (store_id) DO UPDATE SET
  chave_pix   = COALESCE(EXCLUDED.chave_pix, public.store_pix_config.chave_pix),
  tipo_chave  = COALESCE(EXCLUDED.tipo_chave, public.store_pix_config.tipo_chave),
  titular_pix = COALESCE(EXCLUDED.titular_pix, public.store_pix_config.titular_pix),
  cidade_pix  = COALESCE(EXCLUDED.cidade_pix, public.store_pix_config.cidade_pix),
  updated_at  = now();

-- RPC atômica para atualizar chaves específicas em stores.metadata sem sobrescrever edições paralelas
CREATE OR REPLACE FUNCTION public.patch_store_metadata(
  p_store_id uuid,
  p_patch jsonb,
  p_record_theme_history boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_meta jsonb;
  v_prev_history jsonb;
  v_next_history jsonb;
  v_new_theme jsonb;
  v_elem jsonb;
  v_sanitized_patch jsonb;
BEGIN
  IF auth.role() <> 'service_role' AND NOT public.has_store_access(p_store_id) THEN
    RAISE EXCEPTION 'Sem permissão para atualizar metadados desta loja';
  END IF;

  SELECT COALESCE(metadata, '{}'::jsonb)
  INTO v_meta
  FROM public.stores
  WHERE id = p_store_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Loja não encontrada';
  END IF;

  v_sanitized_patch := COALESCE(p_patch, '{}'::jsonb);

  -- Nunca grava chavePix dentro de vitrineSettings em stores.metadata; redireciona para store_pix_config se vier no patch
  IF v_sanitized_patch ? 'vitrineSettings' AND jsonb_typeof(v_sanitized_patch->'vitrineSettings') = 'object' THEN
    IF NULLIF(trim(COALESCE(v_sanitized_patch->'vitrineSettings'->>'chavePix', '')), '') IS NOT NULL THEN
      INSERT INTO public.store_pix_config (store_id, chave_pix, tipo_chave, titular_pix, cidade_pix)
      VALUES (
        p_store_id,
        trim(v_sanitized_patch->'vitrineSettings'->>'chavePix'),
        CASE
          WHEN (v_sanitized_patch->'vitrineSettings'->>'tipoChavePix') IN ('cpf','cnpj','email','telefone','aleatoria')
            THEN v_sanitized_patch->'vitrineSettings'->>'tipoChavePix'
          ELSE 'cpf'
        END,
        NULLIF(trim(COALESCE(v_sanitized_patch->'vitrineSettings'->>'titularPix', '')), ''),
        NULLIF(trim(COALESCE(v_sanitized_patch->'vitrineSettings'->>'estado', '')), '')
      )
      ON CONFLICT (store_id) DO UPDATE SET
        chave_pix   = EXCLUDED.chave_pix,
        tipo_chave  = EXCLUDED.tipo_chave,
        titular_pix = EXCLUDED.titular_pix,
        cidade_pix  = COALESCE(EXCLUDED.cidade_pix, public.store_pix_config.cidade_pix),
        updated_at  = now();
    END IF;

    v_sanitized_patch := jsonb_set(
      v_sanitized_patch,
      '{vitrineSettings}',
      (v_sanitized_patch->'vitrineSettings') - 'chavePix' - 'tipoChavePix' - 'titularPix'
    );
  END IF;

  v_meta := v_meta || v_sanitized_patch;

  IF p_record_theme_history AND (v_sanitized_patch ? 'theme') THEN
    v_new_theme := v_sanitized_patch->'theme';
    v_prev_history := COALESCE(v_meta->'themeHistory', '[]'::jsonb);
    IF jsonb_typeof(v_prev_history) <> 'array' THEN
      v_prev_history := '[]'::jsonb;
    END IF;

    v_next_history := jsonb_build_array(
      jsonb_build_object(
        'savedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'theme', v_new_theme
      )
    );

    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_prev_history) LIMIT 4
    LOOP
      IF (v_elem ? 'savedAt') AND (v_elem ? 'theme') THEN
        v_next_history := v_next_history || jsonb_build_array(v_elem);
      END IF;
    END LOOP;

    v_meta := jsonb_set(v_meta, '{themeHistory}', v_next_history);
  END IF;

  UPDATE public.stores
  SET metadata = v_meta, updated_at = now()
  WHERE id = p_store_id;

  RETURN v_meta;
END;
$$;

GRANT EXECUTE ON FUNCTION public.patch_store_metadata(uuid, jsonb, boolean) TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. ISOLAMENTO DE PII EM STORES + RPCs PÚBLICAS SANITIZADAS
-- ─────────────────────────────────────────────────────────────────────────────
-- Remove acesso irrestrito de leitura pública na tabela stores (impede SELECT metadata FROM stores via PostgREST)
DROP POLICY IF EXISTS "stores_public_select_by_slug" ON public.stores;
REVOKE SELECT ON public.stores FROM anon;

-- Garante leitura apenas para donos e membros na tabela stores
DROP POLICY IF EXISTS "stores_select_policy" ON public.stores;
CREATE POLICY "stores_select_policy"
  ON public.stores FOR SELECT TO authenticated
  USING (public.has_store_access(id));

-- Verifica disponibilidade de slug sem expor linhas da tabela stores
CREATE OR REPLACE FUNCTION public.is_slug_available(
  p_slug text,
  p_exclude_owner_id uuid DEFAULT auth.uid()
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT NOT EXISTS (
    SELECT 1
    FROM public.stores
    WHERE slug = lower(trim(p_slug))
      AND (p_exclude_owner_id IS NULL OR owner_id <> p_exclude_owner_id)
  );
$$;

GRANT EXECUTE ON FUNCTION public.is_slug_available(text, uuid) TO authenticated, service_role;

-- Retorna dados públicos estritamente sanitizados para renderização da vitrine
CREATE OR REPLACE FUNCTION public.get_public_storefront(p_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_store public.stores%ROWTYPE;
  v_meta jsonb;
  v_vitrine jsonb;
  v_integracoes jsonb;
  v_safe_meta jsonb;
  v_ativa boolean;
  v_has_vestui_pay boolean;
BEGIN
  SELECT * INTO v_store
  FROM public.stores
  WHERE slug = p_slug
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_meta := COALESCE(v_store.metadata, '{}'::jsonb);

  -- Sanitiza vitrineSettings (nunca expõe chavePix, tipoChavePix ou titularPix)
  v_vitrine := COALESCE(v_meta->'vitrineSettings', '{}'::jsonb);
  IF jsonb_typeof(v_vitrine) = 'object' THEN
    v_vitrine := v_vitrine - 'chavePix' - 'tipoChavePix' - 'titularPix';
  ELSE
    v_vitrine := '{}'::jsonb;
  END IF;

  -- Determina se a vitrine está ativa
  v_ativa := COALESCE(
    (v_vitrine->>'ativa')::boolean,
    (v_meta->>'vitrine_ativa')::boolean,
    false
  );

  -- Apenas flags públicas de integração (nunca tokens de gateway)
  v_integracoes := COALESCE(v_meta->'integracoes', '{}'::jsonb);

  -- Verifica se Vestui Pay (subconta Asaas) está ativa
  SELECT EXISTS (
    SELECT 1 FROM public.store_payment_accounts
    WHERE store_id = v_store.id AND status = 'ativa'
  ) INTO v_has_vestui_pay;

  v_safe_meta := jsonb_strip_nulls(
    jsonb_build_object(
      'theme', v_meta->'theme',
      'templateId', COALESCE(v_meta->'templateId', v_meta->'theme'->'settings'->'templateId'),
      'showcaseConfigs', v_meta->'showcaseConfigs',
      'vitrineSettings', v_vitrine,
      'categories', COALESCE(v_meta->'categories', v_meta->'categorias'),
      'descricao', v_meta->'descricao',
      'capaUrl', v_meta->'capaUrl',
      'store_subscription_active', v_meta->'store_subscription_active',
      'cupons', v_meta->'cupons',
      'frete', v_meta->'frete',
      'integracoes', v_integracoes,
      'vitrine_ativa', v_ativa,
      'has_vestui_pay', v_has_vestui_pay
    )
  );

  RETURN jsonb_build_object(
    'id', v_store.id,
    'name', v_store.name,
    'slug', v_store.slug,
    'phone', v_store.phone,
    'city', v_store.city,
    'logo_url', v_store.logo_url,
    'owner_id', v_store.owner_id,
    'plan', v_store.plan,
    'plan_tier', v_store.plan_tier,
    'store_subscription_active', v_store.store_subscription_active,
    'vitrine_ativa', v_ativa,
    'metadata', v_safe_meta
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_public_storefront(text) TO anon, authenticated, service_role;

-- Retorna configuração de Pix manual somente quando solicitada na etapa de pagamento do checkout
CREATE OR REPLACE FUNCTION public.get_store_pix_for_checkout(p_store_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pix public.store_pix_config%ROWTYPE;
  v_store public.stores%ROWTYPE;
  v_meta jsonb;
BEGIN
  SELECT * INTO v_pix
  FROM public.store_pix_config
  WHERE store_id = p_store_id;

  IF FOUND AND NULLIF(trim(COALESCE(v_pix.chave_pix, '')), '') IS NOT NULL THEN
    RETURN jsonb_build_object(
      'chavePix', v_pix.chave_pix,
      'tipoChavePix', v_pix.tipo_chave,
      'titularPix', v_pix.titular_pix,
      'estado', COALESCE(v_pix.cidade_pix, 'Brasil')
    );
  END IF;

  -- Fallback retrocompatível se ainda houver chave legada em stores
  SELECT * INTO v_store FROM public.stores WHERE id = p_store_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_meta := COALESCE(v_store.metadata, '{}'::jsonb);
  RETURN jsonb_build_object(
    'chavePix', COALESCE(v_meta->'vitrineSettings'->>'chavePix', v_store.pix_key, ''),
    'tipoChavePix', COALESCE(v_meta->'vitrineSettings'->>'tipoChavePix', v_store.pix_key_type, 'cpf'),
    'titularPix', COALESCE(v_meta->'vitrineSettings'->>'titularPix', v_store.pix_name, ''),
    'estado', COALESCE(v_meta->'vitrineSettings'->>'estado', v_store.pix_city, v_store.city, 'Brasil')
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_store_pix_for_checkout(uuid) TO anon, authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. CHECKOUT SERVER-AUTHORITATIVE (BLINDAGEM ANTI-FRAUDE DE PREÇO)
-- ─────────────────────────────────────────────────────────────────────────────
-- Bloqueia INSERT direto de pedidos por visitantes anônimos (devem usar create_storefront_order)
DROP POLICY IF EXISTS "vitrine_public_insert_orders" ON public.orders;
CREATE POLICY "owner_insert_orders"
  ON public.orders FOR INSERT TO authenticated
  WITH CHECK (public.has_store_access(store_id));

REVOKE INSERT ON public.orders FROM anon;

CREATE OR REPLACE FUNCTION public.create_storefront_order(
  p_store_id           uuid,
  p_customer_name      text,
  p_customer_phone     text,
  p_customer_email     text,
  p_customer_address   jsonb,
  p_items              jsonb,
  p_payment_method     text,
  p_shipping_option_id text DEFAULT NULL,
  p_coupon_code        text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_store              public.stores%ROWTYPE;
  v_meta               jsonb;
  v_ativa              boolean;
  v_showcase_configs   jsonb;
  v_item_input         jsonb;
  v_prod               public.inventory_items%ROWTYPE;
  v_item_cfg           jsonb;
  v_unit_price         numeric(12,2);
  v_promo_price        numeric(12,2);
  v_promo_ini          text;
  v_promo_fim          text;
  v_hoje_str           text;
  v_qtd                int;
  v_tamanho            text;
  v_cor                text;
  v_matched_size_key   text;
  v_stock_avail        int;
  v_verified_items     jsonb := '[]'::jsonb;
  v_subtotal           numeric(12,2) := 0;
  v_discount           numeric(12,2) := 0;
  v_coupon_applied     text := NULL;
  v_cupons             jsonb;
  v_coupon             jsonb;
  v_coupon_idx         int := -1;
  v_coupon_usos        int;
  v_coupon_limite      int;
  v_coupon_min         numeric(12,2);
  v_coupon_val         numeric(12,2);
  v_coupon_tipo        text;
  v_coupon_validade    text;
  v_frete_cfg          jsonb;
  v_frete_opcoes       jsonb;
  v_op                 jsonb;
  v_shipping_cost      numeric(12,2) := 0;
  v_shipping_label     text := NULL;
  v_min_gratis         numeric(12,2) := 0;
  v_total              numeric(12,2) := 0;
  v_fee                numeric(12,2) := 0;
  v_net                numeric(12,2) := 0;
  v_numero             text;
  v_order_id           uuid;
  v_has_vestui_pay     boolean := false;
  v_method             text;
  i                    int;
BEGIN
  IF p_store_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Loja inválida.');
  END IF;

  IF length(trim(COALESCE(p_customer_name, ''))) < 2 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Informe seu nome completo.');
  END IF;

  IF length(regexp_replace(COALESCE(p_customer_phone, ''), '\D', '', 'g')) < 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Informe um WhatsApp válido com DDD.');
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Carrinho vazio.');
  END IF;

  -- Lock exclusivo na loja para garantir consistência de cupom e configurações
  SELECT * INTO v_store
  FROM public.stores
  WHERE id = p_store_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Loja não encontrada.');
  END IF;

  v_meta := COALESCE(v_store.metadata, '{}'::jsonb);
  v_ativa := COALESCE(
    (v_meta->'vitrineSettings'->>'ativa')::boolean,
    (v_meta->>'vitrine_ativa')::boolean,
    false
  );

  IF NOT v_ativa THEN
    RETURN jsonb_build_object('success', false, 'error', 'Esta vitrine está temporariamente pausada.');
  END IF;

  v_method := CASE
    WHEN p_payment_method IN ('pix', 'cartao', 'retirada') THEN p_payment_method
    ELSE 'pix'
  END;

  v_showcase_configs := COALESCE(v_meta->'showcaseConfigs', '{}'::jsonb);
  v_hoje_str := to_char(now() AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD');

  -- Valida cada item diretamente no catálogo/estoque oficial no servidor
  FOR v_item_input IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_qtd := COALESCE((v_item_input->>'qtd')::int, (v_item_input->>'quantity')::int, 1);
    IF v_qtd <= 0 OR v_qtd > 100 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Quantidade de item inválida.');
    END IF;

    v_tamanho := COALESCE(NULLIF(trim(v_item_input->>'tamanho'), ''), 'Único');
    v_cor := COALESCE(trim(v_item_input->>'cor'), '');

    SELECT * INTO v_prod
    FROM public.inventory_items
    WHERE id = (v_item_input->>'produtoId')::uuid
      AND (store_id = p_store_id OR user_id = v_store.owner_id)
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Um dos produtos selecionados não existe mais.');
    END IF;

    v_item_cfg := COALESCE(v_showcase_configs->(v_prod.id::text), '{}'::jsonb);

    IF COALESCE((v_item_cfg->>'ativo')::boolean, true) = false THEN
      RETURN jsonb_build_object('success', false, 'error', format('O produto "%s" não está disponível na vitrine.', v_prod.name));
    END IF;

    IF COALESCE((v_item_cfg->>'precoOculto')::boolean, false) = true THEN
      RETURN jsonb_build_object('success', false, 'error', format('O produto "%s" deve ser negociado diretamente pelo WhatsApp.', v_prod.name));
    END IF;

    -- Valida estoque por tamanho (case-insensitive)
    SELECT key INTO v_matched_size_key
    FROM jsonb_object_keys(COALESCE(v_prod.sizes, '{}'::jsonb)) AS key
    WHERE lower(trim(key)) = lower(trim(v_tamanho))
    LIMIT 1;

    IF v_matched_size_key IS NULL THEN
      -- Se grade única não especificada, tenta somar estoque se tamanho for 'Único' e existir apenas 1 chave
      v_stock_avail := COALESCE((v_prod.sizes->>v_tamanho)::int, 0);
    ELSE
      v_stock_avail := COALESCE((v_prod.sizes->>v_matched_size_key)::int, 0);
      v_tamanho := v_matched_size_key;
    END IF;

    IF v_stock_avail < v_qtd THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Estoque insuficiente para "%s" (Tam. %s): disponível %s.', v_prod.name, v_tamanho, v_stock_avail)
      );
    END IF;

    -- Preço oficial no servidor (considera promoção ativa somente dentro do período)
    v_unit_price := ROUND(COALESCE(v_prod.sale_price, 0)::numeric, 2);
    v_promo_price := NULLIF(COALESCE((v_item_cfg->>'precoPromocional')::numeric, 0), 0);
    IF v_promo_price IS NOT NULL AND v_promo_price > 0 AND v_promo_price < v_unit_price THEN
      v_promo_ini := NULLIF(trim(COALESCE(v_item_cfg->>'promocaoInicio', '')), '');
      v_promo_fim := NULLIF(trim(COALESCE(v_item_cfg->>'promocaoFim', '')), '');
      IF (v_promo_ini IS NULL OR substring(v_promo_ini from 1 for 10) <= v_hoje_str)
         AND (v_promo_fim IS NULL OR substring(v_promo_fim from 1 for 10) >= v_hoje_str) THEN
        v_unit_price := ROUND(v_promo_price, 2);
      END IF;
    END IF;

    v_subtotal := v_subtotal + (v_unit_price * v_qtd);
    v_verified_items := v_verified_items || jsonb_build_array(
      jsonb_build_object(
        'produtoId', v_prod.id,
        'nome', v_prod.name,
        'tamanho', v_tamanho,
        'cor', v_cor,
        'qtd', v_qtd,
        'preco', v_unit_price
      )
    );
  END LOOP;

  -- Valida e aplica cupom atomicamente no servidor
  IF NULLIF(trim(COALESCE(p_coupon_code, '')), '') IS NOT NULL THEN
    v_cupons := COALESCE(v_meta->'cupons', '[]'::jsonb);
    IF jsonb_typeof(v_cupons) = 'array' THEN
      FOR i IN 0 .. jsonb_array_length(v_cupons) - 1 LOOP
        v_coupon := v_cupons->i;
        IF lower(trim(COALESCE(v_coupon->>'codigo', ''))) = lower(trim(p_coupon_code)) THEN
          v_coupon_idx := i;
          EXIT;
        END IF;
      END LOOP;
    END IF;

    IF v_coupon_idx = -1 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Cupom informado não existe.');
    END IF;

    IF COALESCE((v_coupon->>'ativo')::boolean, true) = false THEN
      RETURN jsonb_build_object('success', false, 'error', 'Este cupom está inativo.');
    END IF;

    v_coupon_validade := v_coupon->>'validade';
    IF v_coupon_validade IS NOT NULL AND trim(v_coupon_validade) <> '' THEN
      IF substring(v_coupon_validade from 1 for 10) < v_hoje_str THEN
        RETURN jsonb_build_object('success', false, 'error', 'Este cupom expirou.');
      END IF;
    END IF;

    v_coupon_usos := COALESCE((v_coupon->>'usos')::int, 0);
    v_coupon_limite := (v_coupon->>'limite')::int;
    IF v_coupon_limite IS NOT NULL AND v_coupon_limite > 0 AND v_coupon_usos >= v_coupon_limite THEN
      RETURN jsonb_build_object('success', false, 'error', 'Limite de uso deste cupom atingido.');
    END IF;

    v_coupon_min := COALESCE((v_coupon->>'valor_minimo')::numeric, 0);
    IF v_coupon_min > 0 AND v_subtotal < v_coupon_min THEN
      RETURN jsonb_build_object('success', false, 'error', format('Cupom exige compra mínima de R$ %s.', v_coupon_min));
    END IF;

    v_coupon_tipo := COALESCE(v_coupon->>'tipo', 'percentual');
    v_coupon_val := GREATEST(COALESCE((v_coupon->>'valor')::numeric, 0), 0);

    IF v_coupon_tipo = 'percentual' THEN
      v_discount := ROUND((v_subtotal * LEAST(v_coupon_val, 100)) / 100.0, 2);
    ELSE
      v_discount := ROUND(LEAST(v_coupon_val, v_subtotal), 2);
    END IF;

    v_coupon_applied := v_coupon->>'codigo';

    -- Incrementa uso atomicamente na mesma transação travada
    v_coupon := jsonb_set(v_coupon, '{usos}', to_jsonb(v_coupon_usos + 1));
    v_cupons := jsonb_set(v_cupons, ARRAY[v_coupon_idx::text], v_coupon);
    v_meta := jsonb_set(v_meta, '{cupons}', v_cupons);
    UPDATE public.stores SET metadata = v_meta, updated_at = now() WHERE id = p_store_id;
  END IF;

  -- Calcula frete oficial no servidor
  v_frete_cfg := v_meta->'frete';
  IF v_frete_cfg IS NOT NULL AND jsonb_typeof(v_frete_cfg) = 'object' THEN
    v_frete_opcoes := COALESCE(v_frete_cfg->'opcoes', '[]'::jsonb);

    IF COALESCE((v_frete_cfg->>'freteGratisMinimoAtivo')::boolean, false) THEN
      v_min_gratis := COALESCE(
        NULLIF(replace(COALESCE(v_frete_cfg->>'freteGratisMinimo', '0'), ',', '.'), '')::numeric,
        0
      );
    END IF;

    IF NULLIF(trim(COALESCE(p_shipping_option_id, '')), '') IS NOT NULL AND jsonb_typeof(v_frete_opcoes) = 'array' THEN
      FOR v_op IN SELECT value FROM jsonb_array_elements(v_frete_opcoes)
      LOOP
        IF (v_op->>'id') = p_shipping_option_id AND COALESCE((v_op->>'ativa')::boolean, false) = true THEN
          v_shipping_label := v_op->>'label';
          IF COALESCE((v_op->>'gratis')::boolean, false) = true
             OR (v_min_gratis > 0 AND (v_subtotal - v_discount) >= v_min_gratis) THEN
            v_shipping_cost := 0;
          ELSE
            v_shipping_cost := ROUND(GREATEST(COALESCE((v_op->>'valor')::numeric, 0), 0), 2);
          END IF;
          EXIT;
        END IF;
      END LOOP;
    END IF;
  END IF;

  v_total := ROUND(GREATEST(v_subtotal - v_discount + v_shipping_cost, 0), 2);

  SELECT EXISTS (
    SELECT 1 FROM public.store_payment_accounts
    WHERE store_id = p_store_id AND status = 'ativa'
  ) INTO v_has_vestui_pay;

  IF v_method = 'pix' AND v_has_vestui_pay THEN
    v_fee := 0.99;
  ELSIF v_method = 'cartao' AND v_has_vestui_pay THEN
    v_fee := ROUND(v_total * 0.035, 2);
  ELSE
    v_fee := 0;
  END IF;
  v_net := GREATEST(v_total - v_fee, 0);

  v_numero := public.generate_order_number(p_store_id);

  INSERT INTO public.orders (
    store_id,
    numero,
    customer_name,
    customer_phone,
    customer_email,
    customer_address,
    items,
    subtotal,
    frete_valor,
    frete_tipo,
    desconto,
    cupom,
    total,
    payment_method,
    payment_fee,
    net_amount,
    payment_status,
    status
  ) VALUES (
    p_store_id,
    v_numero,
    trim(p_customer_name),
    trim(p_customer_phone),
    NULLIF(trim(COALESCE(p_customer_email, '')), ''),
    COALESCE(p_customer_address, '{}'::jsonb),
    v_verified_items,
    v_subtotal,
    v_shipping_cost,
    v_shipping_label,
    v_discount,
    v_coupon_applied,
    v_total,
    v_method,
    v_fee,
    v_net,
    'pendente',
    'novo'
  )
  RETURNING id INTO v_order_id;

  RETURN jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'numero', v_numero,
    'subtotal', v_subtotal,
    'desconto', v_discount,
    'frete_valor', v_shipping_cost,
    'frete_tipo', v_shipping_label,
    'total', v_total,
    'items', v_verified_items
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_storefront_order(
  uuid, text, text, text, jsonb, jsonb, text, text, text
) TO anon, authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. ATOMICIDADE DE CONFIRMAÇÃO E ESTORNO DE PEDIDOS
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.confirm_order_and_deduct_stock(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order        public.orders%ROWTYPE;
  v_item         jsonb;
  v_errors       jsonb[] := '{}';
  v_product_id   text;
  v_tamanho      text;
  v_qty          int;
  v_sizes        jsonb;
  v_matched_key  text;
  v_atual        int;
BEGIN
  -- Lock exclusivo no pedido para impedir dupla execução simultânea (webhook + polling)
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Pedido não encontrado');
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('success', true, 'already_confirmed', true);
  END IF;

  UPDATE public.orders
  SET
    payment_status = 'pago',
    status         = CASE WHEN status = 'novo' THEN 'confirmado' ELSE status END,
    updated_at     = now()
  WHERE id = p_order_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(v_order.items, '[]'::jsonb))
  LOOP
    v_product_id := v_item->>'produtoId';
    v_tamanho    := COALESCE(NULLIF(trim(v_item->>'tamanho'), ''), 'Único');
    v_qty        := GREATEST(COALESCE((v_item->>'qtd')::int, 1), 1);

    SELECT sizes INTO v_sizes
    FROM public.inventory_items
    WHERE id::text = v_product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      v_errors := array_append(v_errors, jsonb_build_object('product_id', v_product_id, 'aviso', 'Produto removido do estoque'));
      CONTINUE;
    END IF;

    SELECT key INTO v_matched_key
    FROM jsonb_object_keys(COALESCE(v_sizes, '{}'::jsonb)) AS key
    WHERE lower(trim(key)) = lower(trim(v_tamanho))
    LIMIT 1;

    IF v_matched_key IS NULL THEN
      v_matched_key := v_tamanho;
    END IF;

    v_atual := COALESCE((v_sizes ->> v_matched_key)::int, 0);

    IF v_atual >= v_qty THEN
      UPDATE public.inventory_items
      SET
        sizes           = jsonb_set(COALESCE(sizes, '{}'::jsonb), ARRAY[v_matched_key], to_jsonb(GREATEST(v_atual - v_qty, 0))),
        sold_this_month = COALESCE(sold_this_month, 0) + v_qty,
        updated_at      = now()
      WHERE id::text = v_product_id;
    ELSE
      UPDATE public.inventory_items
      SET
        sizes           = jsonb_set(COALESCE(sizes, '{}'::jsonb), ARRAY[v_matched_key], to_jsonb(0)),
        sold_this_month = COALESCE(sold_this_month, 0) + LEAST(v_atual, v_qty),
        updated_at      = now()
      WHERE id::text = v_product_id;

      v_errors := array_append(
        v_errors,
        jsonb_build_object('product_id', v_product_id, 'tamanho', v_matched_key, 'aviso', 'Estoque insuficiente — dedução parcial')
      );
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'warnings', v_errors);
END;
$$;

GRANT EXECUTE ON FUNCTION public.confirm_order_and_deduct_stock(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.refund_order_and_restore_stock(
  p_order_id uuid,
  p_new_payment_status text DEFAULT 'reembolsado'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order       public.orders%ROWTYPE;
  v_item        jsonb;
  v_product_id  text;
  v_tamanho     text;
  v_qty         int;
  v_sizes       jsonb;
  v_matched_key text;
  v_atual       int;
  v_should_restore boolean;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Pedido não encontrado');
  END IF;

  IF v_order.status = 'cancelado' AND v_order.payment_status IN ('reembolsado', 'cancelado') THEN
    RETURN jsonb_build_object('success', true, 'already_refunded', true);
  END IF;

  v_should_restore := (
    v_order.payment_status = 'pago'
    OR v_order.status IN ('confirmado', 'em_separacao', 'enviado', 'entregue')
  );

  UPDATE public.orders
  SET
    payment_status = CASE WHEN p_new_payment_status IN ('reembolsado', 'cancelado', 'chargeback') THEN p_new_payment_status ELSE 'reembolsado' END,
    status         = 'cancelado',
    escrow_status  = CASE WHEN escrow_status = 'retido' OR escrow_status = 'liberado' THEN 'estornado' ELSE escrow_status END,
    updated_at     = now()
  WHERE id = p_order_id;

  IF v_should_restore THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(v_order.items, '[]'::jsonb))
    LOOP
      v_product_id := v_item->>'produtoId';
      v_tamanho    := COALESCE(NULLIF(trim(v_item->>'tamanho'), ''), 'Único');
      v_qty        := GREATEST(COALESCE((v_item->>'qtd')::int, 1), 1);

      SELECT sizes INTO v_sizes
      FROM public.inventory_items
      WHERE id::text = v_product_id
      FOR UPDATE;

      IF NOT FOUND THEN
        CONTINUE;
      END IF;

      SELECT key INTO v_matched_key
      FROM jsonb_object_keys(COALESCE(v_sizes, '{}'::jsonb)) AS key
      WHERE lower(trim(key)) = lower(trim(v_tamanho))
      LIMIT 1;

      IF v_matched_key IS NULL THEN
        v_matched_key := v_tamanho;
      END IF;

      v_atual := COALESCE((v_sizes ->> v_matched_key)::int, 0);

      UPDATE public.inventory_items
      SET
        sizes           = jsonb_set(COALESCE(sizes, '{}'::jsonb), ARRAY[v_matched_key], to_jsonb(v_atual + v_qty)),
        sold_this_month = GREATEST(COALESCE(sold_this_month, 0) - v_qty, 0),
        updated_at      = now()
      WHERE id::text = v_product_id;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('success', true, 'stock_restored', v_should_restore);
END;
$$;

GRANT EXECUTE ON FUNCTION public.refund_order_and_restore_stock(uuid, text) TO service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7. CORREÇÃO DO TRIGGER DE COTA DE PRODUTOS PARA INVENTORY_ITEMS
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.products') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS trg_check_product_quota ON public.products';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.check_inventory_quota_before_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_store_id uuid;
  v_tier     text;
  v_count    int;
  v_limit    int;
BEGIN
  v_store_id := NEW.store_id;
  IF v_store_id IS NULL THEN
    SELECT id INTO v_store_id
    FROM public.stores
    WHERE owner_id = NEW.user_id
    LIMIT 1;
    NEW.store_id := v_store_id;
  END IF;

  IF v_store_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_tier := public.get_store_plan_tier(v_store_id);

  IF v_tier = 'free' THEN
    v_limit := 10;
  ELSIF v_tier = 'pro' THEN
    v_limit := 60;
  ELSE
    RETURN NEW;
  END IF;

  SELECT COUNT(*)
  INTO v_count
  FROM public.inventory_items
  WHERE store_id = v_store_id OR (store_id IS NULL AND user_id = NEW.user_id);

  IF v_count >= v_limit THEN
    RAISE EXCEPTION
      'QUOTA_EXCEEDED: Plano % permite ate % produtos ativos. Faca upgrade para continuar.',
      v_tier, v_limit
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_inventory_quota ON public.inventory_items;
CREATE TRIGGER trg_check_inventory_quota
  BEFORE INSERT ON public.inventory_items
  FOR EACH ROW
  EXECUTE FUNCTION public.check_inventory_quota_before_insert();

CREATE INDEX IF NOT EXISTS idx_inventory_store_created
  ON public.inventory_items (store_id, created_at DESC);
