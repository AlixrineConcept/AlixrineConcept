-- ALIXRINE CONCEPT : catégories et sous-catégories
-- À exécuter une seule fois dans Supabase > SQL Editor.
-- Les produits existants et leurs catégories sont conservés.

alter table public.products
  add column if not exists subcategory text not null default '';

create table if not exists public.shop_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.shop_subcategories (
  id uuid primary key default gen_random_uuid(),
  category_id uuid not null references public.shop_categories(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  unique (category_id, name)
);

-- Pré-remplit les catégories déjà utilisées dans les produits, sans doublons.
insert into public.shop_categories (name)
select distinct trim(category)
from public.products
where category is not null and trim(category) <> ''
on conflict (name) do nothing;

alter table public.shop_categories enable row level security;
alter table public.shop_subcategories enable row level security;

-- Consultation publique pour afficher les catégories dans la vitrine.
drop policy if exists "Public can read shop categories" on public.shop_categories;
create policy "Public can read shop categories"
  on public.shop_categories for select using (true);

drop policy if exists "Authenticated admins manage shop categories" on public.shop_categories;
create policy "Authenticated admins manage shop categories"
  on public.shop_categories for all to authenticated
  using (true) with check (true);

drop policy if exists "Public can read shop subcategories" on public.shop_subcategories;
create policy "Public can read shop subcategories"
  on public.shop_subcategories for select using (true);

drop policy if exists "Authenticated admins manage shop subcategories" on public.shop_subcategories;
create policy "Authenticated admins manage shop subcategories"
  on public.shop_subcategories for all to authenticated
  using (true) with check (true);
