-- Migration: Criação e configuração de segurança do bucket product-photos
-- Armazenamento oficial de fotos de produtos e catálogo dos lojistas da Vestui.

-- 1. Garante a criação do bucket product-photos
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'product-photos',
  'product-photos',
  true,
  5242880,  -- Limite de 5 MB por imagem
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
ON CONFLICT (id) DO UPDATE SET
  public = true,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- 2. Políticas RLS de Storage para product-photos

-- Upload permitido para usuários autenticados na sua própria pasta (userId)
CREATE POLICY "product_photos_authenticated_insert"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'product-photos'
  AND (
    (storage.foldername(name))[1] = auth.uid()::text
    OR (storage.foldername(name))[2] = auth.uid()::text
  )
);

-- Leitura pública para visitantes anônimos e autenticados (vitrine pública)
CREATE POLICY "product_photos_public_select"
ON storage.objects FOR SELECT
TO anon, authenticated
USING (bucket_id = 'product-photos');

-- Atualização restrita ao dono da imagem
CREATE POLICY "product_photos_owner_update"
ON storage.objects FOR UPDATE
TO authenticated
USING (
  bucket_id = 'product-photos'
  AND (
    (storage.foldername(name))[1] = auth.uid()::text
    OR (storage.foldername(name))[2] = auth.uid()::text
  )
);

-- Exclusão restrita ao dono da imagem
CREATE POLICY "product_photos_owner_delete"
ON storage.objects FOR DELETE
TO authenticated
USING (
  bucket_id = 'product-photos'
  AND (
    (storage.foldername(name))[1] = auth.uid()::text
    OR (storage.foldername(name))[2] = auth.uid()::text
  )
);
