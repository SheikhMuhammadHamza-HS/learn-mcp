-- Second normal form: every non-key column depends on the WHOLE key, not
-- just part of it. Once an order can have several products, a line
-- item's natural key is (order_id, product_name). Checked against that
-- whole key:
--   - product_category depends only on product_name (part of the key) --
--     a product's category never varies by which order it's on. Moves
--     out to products_2nf.
--   - customer_name/email/city depend only on order_id (the other part
--     of the key). Moves out to orders_2nf.
--   - product_price is a fact about THIS sale (what was charged, for
--     this product, on this order) -- it depends on the whole key, so it
--     correctly stays on the line-item table, even though every value in
--     our sample happens to match the catalog price today.

create table staging.orders_2nf (
  order_id integer primary key,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null
);

insert into staging.orders_2nf (order_id, order_date, customer_name, customer_email, customer_city)
select distinct order_id, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf;

create table staging.products_2nf (
  product_name text primary key,
  product_category text not null
);

insert into staging.products_2nf (product_name, product_category)
select distinct product_name, product_category
from staging.sales_1nf;

create table staging.order_items_2nf (
  order_id integer not null references staging.orders_2nf (order_id),
  product_name text not null references staging.products_2nf (product_name),
  product_price numeric(10, 2) not null,
  primary key (order_id, product_name)
);

insert into staging.order_items_2nf (order_id, product_name, product_price)
select order_id, product_name, product_price
from staging.sales_1nf;
