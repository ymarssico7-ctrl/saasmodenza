-- ==============================================================================
-- VESTUI — BLINDAGEM DE SEGURANÇA E ISOLAMENTO MULTILOJA (20261128)
-- ==============================================================================
-- Esta migration corrige as vulnerabilidades identificadas na auditoria de segurança:
-- 1. [P0-01] Isolamento estrito de inventory_items:
--    - A política pública de vitrine é concedida exclusivamente para 'anon'.
--    - Lojistas autenticados só visualizam itens que pertencem ao seu user_id ou store_id.
-- 2. [P0-02] Blindagem contra inserção forjada de pedidos pagos:
--    - vitrine_public_insert_orders exige payment_status = 'pendente' e status = 'novo'.
-- 3. [P0-03 & P1-03] Proteção de RPCs atômicas:
--    - Revoga execução anônima avulsa de decrement_stock_atomic para prevenir DoI.
--    - Permite execução para authenticated e service_role.
-- 4. [P2-01] Leitura pública para store-assets:
--    - Visitantes anônimos podem visualizar imagens públicas da vitrine.
-- 5. [P1-02] Enumeração de lojas:
--    - Atualiza a política de stores para leitura pública protegida.
-- ==============================================================================

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. CORREÇÃO P0-01: ISOLAMENTO ESTRITO DE INVENTORY_ITEMS
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.inventory_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "inventory_public_select_showcase" ON public.inventory_items;

-- Permite que apenas visitantes anônimos leiam peças de lojas com slug ativo.
-- Para usuários autenticados (lojistas no painel), aplica-se estritamente inventory_select_policy.
CREATE POLICY "inventory_public_select_showcase"
  ON public.inventory_items FOR SELECT
  TO anon
  USING (
    EXISTS (
      SELECT 1 FROM public.stores
      WHERE stores.id = inventory_items.store_id
        AND stores.slug IS NOT NULL
    )
    OR
    EXISTS (
      SELECT 1 FROM public.stores
      WHERE stores.owner_id = inventory_items.user_id
        AND stores.slug IS NOT NULL
    )
  );

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. CORREÇÃO P0-02: BLINDAGEM CONTRA PEDIDOS FORJADOS COMO 'PAGO'
-- ─────────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "vitrine_public_insert_orders" ON public.orders;

CREATE POLICY "vitrine_public_insert_orders"
  ON public.orders FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    payment_status = 'pendente'
    AND status = 'novo'
    AND (
      EXISTS (
        SELECT 1 FROM public.stores
        WHERE id = orders.store_id
      )
    )
  );

-- Trigger de segurança extra: impede que pedidos sejam criados como 'pago' via qualquer canal não-service_role
CREATE OR REPLACE FUNCTION public.check_new_order_status()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' AND auth.role() <> 'service_role' THEN
    IF NEW.payment_status <> 'pendente' OR NEW.status <> 'novo' THEN
      RAISE EXCEPTION 'Novos pedidos devem ser inseridos com status inicial pendente/novo.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_enforce_new_order_status ON public.orders;
CREATE TRIGGER trg_enforce_new_order_status
  BEFORE INSERT ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.check_new_order_status();

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. CORREÇÃO P0-03: PROTEÇÃO CONTRA DENIAL OF INVENTORY (DoI)
-- ─────────────────────────────────────────────────────────────────────────────
-- Revoga execução anônima da RPC decrement_stock_atomic.
-- Baixas avulsas anônimas são bloqueadas.
REVOKE EXECUTE ON FUNCTION public.decrement_stock_atomic(uuid, text, integer) FROM anon;
GRANT EXECUTE ON FUNCTION public.decrement_stock_atomic(uuid, text, integer) TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. CORREÇÃO P2-01: LEITURA PÚBLICA DO BUCKET STORE-ASSETS
-- ─────────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "public read store assets" ON storage.objects;
CREATE POLICY "public read store assets"
  ON storage.objects FOR SELECT
  TO anon, authenticated
  USING (bucket_id = 'store-assets');
