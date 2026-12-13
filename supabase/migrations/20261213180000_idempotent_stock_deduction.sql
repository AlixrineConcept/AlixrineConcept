-- ALIXRINE CONCEPT
-- Decrement product stock exactly once after a Stripe payment is confirmed.
-- Apply this migration in Supabase SQL Editor before wiring the webhook to call
-- public.fulfill_paid_order(order_id).

alter table public.orders
  add column if not exists stock_deducted_at timestamptz;

create or replace function public.fulfill_paid_order(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_stock_deducted_at timestamptz;
  v_expected integer;
  v_updated integer;
begin
  -- Serialize webhook retries for the same order.
  select status, stock_deducted_at
    into v_status, v_stock_deducted_at
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'Order not found: %', p_order_id;
  end if;

  if v_status <> 'paid' then
    raise exception 'Order % is not paid (status: %)', p_order_id, v_status;
  end if;

  -- Stripe may retry the same event; never decrement twice.
  if v_stock_deducted_at is not null then
    return jsonb_build_object(
      'success', true,
      'already_processed', true,
      'order_id', p_order_id
    );
  end if;

  if exists (
    select 1
    from public.order_items
    where order_id = p_order_id
      and product_id is null
  ) then
    raise exception 'Order % contains an item without a product_id', p_order_id;
  end if;

  select count(*)
    into v_expected
  from (
    select product_id
    from public.order_items
    where order_id = p_order_id
    group by product_id
  ) item_products;

  if v_expected = 0 then
    raise exception 'Order % has no order items', p_order_id;
  end if;

  -- Aggregate duplicate lines for the same product and decrement atomically.
  update public.products as p
  set quantity = p.quantity - item_totals.ordered_quantity
  from (
    select product_id, sum(quantity)::integer as ordered_quantity
    from public.order_items
    where order_id = p_order_id
    group by product_id
  ) as item_totals
  where p.id = item_totals.product_id
    and p.quantity >= item_totals.ordered_quantity;

  get diagnostics v_updated = row_count;

  -- Raising rolls back every stock update in this function call.
  if v_updated <> v_expected then
    raise exception
      'Stock deduction incomplete for order %: expected % products, updated % (missing product or insufficient stock)',
      p_order_id, v_expected, v_updated;
  end if;

  update public.orders
  set stock_deducted_at = now()
  where id = p_order_id;

  return jsonb_build_object(
    'success', true,
    'already_processed', false,
    'order_id', p_order_id,
    'products_updated', v_updated
  );
end;
$$;

revoke all on function public.fulfill_paid_order(uuid) from public;
revoke all on function public.fulfill_paid_order(uuid) from anon;
revoke all on function public.fulfill_paid_order(uuid) from authenticated;
grant execute on function public.fulfill_paid_order(uuid) to service_role;
