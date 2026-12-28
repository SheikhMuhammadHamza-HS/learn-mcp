-- First normal form: one value per cell, no repeating groups.
-- staging.flat_sales breaks this in its bundle rows, where product_name
-- and product_category each hold several comma-separated values in one
-- cell. The fix is one row per product. Splitting a bundle line also
-- means saying which original order each new row came from -- so every
-- row here gets an order_id, and several rows can share one when they
-- came from the same bundled line.

create table staging.sales_1nf (
  id serial primary key,
  order_id integer not null,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  product_category text not null,
  product_price numeric(10, 2) not null
);

-- Ordinary rows: already one product per row, so order_id is just the
-- original flat_sales row -- each is its own one-item order.
insert into staging.sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, product_price)
select id, order_date, customer_name, customer_email, customer_city,
       product_name, product_category, product_price
from staging.flat_sales
where product_name not like '%,%';

-- Bundle rows: explode "A, B, C" into one row per product. The bundle
-- line never recorded a price per product -- only one combined total --
-- so each product's real price and category come from the catalog
-- below, not from splitting that total.
insert into staging.sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, product_price)
select
  f.id,
  f.order_date, f.customer_name, f.customer_email, f.customer_city,
  trim(one_product.name),
  catalog.category,
  catalog.price
from staging.flat_sales f
cross join lateral unnest(string_to_array(f.product_name, ',')) as one_product(name)
join (
  values
    ('Notebook', 'Stationery', 120.00),
    ('Ballpoint Pen', 'Stationery', 35.00),
    ('Stapler', 'Office Supplies', 450.00),
    ('Desk Organizer', 'Office Supplies', 899.00),
    ('Sticky Notes', 'Stationery', 60.00),
    ('Whiteboard Marker', 'Stationery', 75.00),
    ('Binder Clip', 'Office Supplies', 25.00),
    ('Highlighter', 'Stationery', 55.00)
) as catalog(name, category, price) on catalog.name = trim(one_product.name)
where f.product_name like '%,%';
