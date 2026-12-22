-- ALIXRINE CONCEPT
-- Poids des produits en grammes.
-- Les produits existants commencent à 0 g : renseigner leur poids depuis l'administration.
ALTER TABLE public.products
ADD COLUMN IF NOT EXISTS weight_g integer NOT NULL DEFAULT 0;

ALTER TABLE public.products
ADD CONSTRAINT products_weight_g_nonnegative
CHECK (weight_g >= 0);
