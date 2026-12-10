-- ALIXRINE CONCEPT : champs de statut vendu et prix promotionnel
alter table public.products
  add column if not exists sold boolean not null default false,
  add column if not exists promo_price numeric(10,2);

alter table public.products
  add constraint products_promo_price_nonnegative
  check (promo_price is null or promo_price >= 0);
