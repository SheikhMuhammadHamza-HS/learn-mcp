-- The messy spreadsheet Stockroom's customers actually hand us: one row per
-- order line, with the customer's own details and the product's own
-- details repeated on every line that mentions them. Nothing here is
-- tenant-scoped (org_id) yet -- it's raw, pre-normalization input, loaded
-- once into a holding schema before prompt 5 turns it into the real
-- design. A few rows below also cram several products into one cell, a
-- separate (1NF) problem the normalization walkthrough calls out too.

create schema if not exists staging;

create table staging.flat_sales (
  id serial primary key,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  product_category text not null,
  product_price numeric(10, 2) not null
);

-- A year of ordinary single-product order lines, built from six repeat
-- customers and eight catalog products so the same facts repeat across
-- many rows on purpose -- that repetition is what makes the anomalies
-- below possible, and exactly what normalization removes.
insert into staging.flat_sales
  (order_date, customer_name, customer_email, customer_city, product_name, product_category, product_price)
select
  date '2026-01-01' + (n * 3),
  (array['Ayesha Raza', 'Bilal Ahmed', 'Sana Khan', 'Usman Tariq', 'Mehak Fatima', 'Danish Iqbal'])[1 + n % 6],
  (array['ayesha.raza@example.com', 'bilal.ahmed@example.com', 'sana.khan@example.com',
         'usman.tariq@example.com', 'mehak.fatima@example.com', 'danish.iqbal@example.com'])[1 + n % 6],
  (array['Lahore', 'Karachi', 'Islamabad', 'Lahore', 'Faisalabad', 'Karachi'])[1 + n % 6],
  (array['Notebook', 'Ballpoint Pen', 'Stapler', 'Desk Organizer',
         'Sticky Notes', 'Whiteboard Marker', 'Binder Clip', 'Highlighter'])[1 + n % 8],
  (array['Stationery', 'Stationery', 'Office Supplies', 'Office Supplies',
         'Stationery', 'Stationery', 'Office Supplies', 'Stationery'])[1 + n % 8],
  (array[120.00, 35.00, 450.00, 899.00, 60.00, 75.00, 25.00, 55.00])[1 + n % 8]
from generate_series(0, 121) as n;

-- A few order lines where the clerk recorded several products as one
-- bundled line -- one cell holding more than one value, a first normal
-- form problem (a different kind of anomaly from the three below).
insert into staging.flat_sales
  (order_date, customer_name, customer_email, customer_city, product_name, product_category, product_price)
values
  ('2026-02-14', 'Ayesha Raza', 'ayesha.raza@example.com', 'Lahore',
   'Notebook, Ballpoint Pen, Stapler', 'Stationery, Stationery, Office Supplies', 605.00),
  ('2026-05-03', 'Sana Khan', 'sana.khan@example.com', 'Islamabad',
   'Desk Organizer, Sticky Notes', 'Office Supplies, Stationery', 959.00),
  ('2026-08-19', 'Usman Tariq', 'usman.tariq@example.com', 'Lahore',
   'Whiteboard Marker, Binder Clip, Highlighter', 'Stationery, Office Supplies, Stationery', 155.00),
  ('2026-10-11', 'Mehak Fatima', 'mehak.fatima@example.com', 'Faisalabad',
   'Notebook, Highlighter', 'Stationery, Stationery', 175.00),
  ('2026-11-27', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Karachi',
   'Stapler, Desk Organizer, Binder Clip', 'Office Supplies, Office Supplies, Office Supplies', 1374.00);

-- A customer who bought exactly once all year -- set up for the delete
-- anomaly: this row is the only place their details exist anywhere.
insert into staging.flat_sales
  (order_date, customer_name, customer_email, customer_city, product_name, product_category, product_price)
values
  ('2026-07-04', 'Imran Qureshi', 'imran.qureshi@example.com', 'Multan',
   'Whiteboard Marker', 'Stationery', 75.00);
