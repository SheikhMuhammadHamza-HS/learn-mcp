-- Third normal form: no non-key column depends on another non-key
-- column. In orders_2nf, customer_city depends on customer_email (the
-- same customer always has the same city) -- not directly on order_id.
-- That's a transitive dependency, routed through "which customer", not
-- through the key itself. The fix is the same move as before: give
-- customers their own table, and have orders point to it. The same
-- split applies to product_category -- pulling it into its own
-- categories table (rather than a bare text column on products) is
-- what the step's five-table design asks for, and it stops a typo from
-- quietly creating a second "Office Supplies".
--
-- This migration also moves the normalized data into the real,
-- tenant-scoped design every later tool queries: every table carries
-- org_id, every primary key is (org_id, <local id>), and every foreign
-- key matches org_id on both sides, so one company's row can never
-- link to another's (AGENTS.md's multi-tenancy rule; book lesson 19.7).
-- It is loaded under one fixed, obviously-fake demo company for now;
-- scripts/seed-company.ts copies it into a real signed-in company.
--
-- unit_price on order_items is kept as a deliberate 3NF-breaking copy:
-- it is a fact about the SALE (what was charged, that day), while
-- products.price is the catalog's current price. They happen to match
-- in this seed data, but products.price can change later without
-- rewriting history -- an old order must keep showing what the
-- customer actually paid.

create table customers (
  org_id text not null,
  customer_id integer not null,
  name text not null,
  email text not null,
  city text not null,
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table categories (
  org_id text not null,
  category_id integer not null,
  name text not null,
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table products (
  org_id text not null,
  product_id integer not null,
  category_id integer not null,
  name text not null,
  price numeric(10, 2) not null check (price > 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references categories (org_id, category_id)
);

create table orders (
  org_id text not null,
  order_id integer not null,
  customer_id integer not null,
  order_date date not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id) references customers (org_id, customer_id)
);

create table order_items (
  org_id text not null,
  order_id integer not null,
  product_id integer not null,
  quantity integer not null default 1 check (quantity > 0),
  unit_price numeric(10, 2) not null check (unit_price > 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references orders (org_id, order_id),
  foreign key (org_id, product_id) references products (org_id, product_id)
);

-- A fixed, obviously-fake company id for the bundled sample data.
--
-- set_config here is defensive, not currently load-bearing: migrations
-- always apply in filename order within one run, and 0006 (which turns
-- on row-level security) hasn't run yet at this point in that order, so
-- these inserts work either way today. It's set anyway so this file
-- stays correct on its own, without depending on staying ahead of
-- 0006 in the numbering.
select set_config('app.tenant_id', '11111111-1111-1111-1111-111111111111', true);

insert into customers (org_id, customer_id, name, email, city)
select
  '11111111-1111-1111-1111-111111111111',
  row_number() over (order by customer_email),
  customer_name,
  customer_email,
  customer_city
from (select distinct customer_name, customer_email, customer_city from staging.orders_2nf) c;

insert into categories (org_id, category_id, name)
select
  '11111111-1111-1111-1111-111111111111',
  row_number() over (order by product_category),
  product_category
from (select distinct product_category from staging.products_2nf) c;

insert into products (org_id, product_id, category_id, name, price)
select
  '11111111-1111-1111-1111-111111111111',
  row_number() over (order by p.product_name),
  cat.category_id,
  p.product_name,
  price_lookup.price
from staging.products_2nf p
join categories cat
  on cat.org_id = '11111111-1111-1111-1111-111111111111' and cat.name = p.product_category
join (
  select product_name, min(product_price) as price
  from staging.order_items_2nf
  group by product_name
) price_lookup on price_lookup.product_name = p.product_name;

insert into orders (org_id, order_id, customer_id, order_date)
select
  '11111111-1111-1111-1111-111111111111',
  o.order_id,
  cust.customer_id,
  o.order_date
from staging.orders_2nf o
join customers cust
  on cust.org_id = '11111111-1111-1111-1111-111111111111' and cust.email = o.customer_email;

insert into order_items (org_id, order_id, product_id, quantity, unit_price)
select
  '11111111-1111-1111-1111-111111111111',
  oi.order_id,
  prod.product_id,
  1,
  oi.product_price
from staging.order_items_2nf oi
join products prod
  on prod.org_id = '11111111-1111-1111-1111-111111111111' and prod.name = oi.product_name;
