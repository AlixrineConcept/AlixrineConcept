-- ALIXRINE CONCEPT
-- Poids des produits en grammes.
-- Les produits existants commencent à 0 g : renseigner leur poids depuis l'administration.
ALTER TABLE public.products
ADD COLUMN IF NOT EXISTS weight_g integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'products_weight_g_nonnegative'
      AND conrelid = 'public.products'::regclass
  ) THEN
    ALTER TABLE public.products
    ADD CONSTRAINT products_weight_g_nonnegative CHECK (weight_g >= 0);
  END IF;
END $$;
