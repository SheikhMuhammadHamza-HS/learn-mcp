Live /mcp URL: https://learn-mcp-step-05.hamza-mcp.workers.dev/mcp

# Step 05 notes

## Normalizing the flat spreadsheet: a walkthrough

Starting point: `staging.flat_sales` (migration `0001`), a year of order lines (128 rows) with the customer's and product's details repeated on every line, and five lines that crammed several products into one cell.

### 1NF — one value per cell, no repeating groups

**Rule:** every cell holds exactly one value; no comma-separated lists, no "product1, product2" columns.

**What broke it:** `product_name` and `product_category` on the five bundle rows (e.g. `"Notebook, Ballpoint Pen, Stapler"`).

**Fix** (migration `0002_sales_1nf.sql`): explode each bundle row into one row per product. The bundle line never recorded a price per product — only one combined total — so each exploded row's price and category come from the catalog, not from splitting that total. Exploding also means saying which original order a new row came from, so an `order_id` column was added (several 1NF rows can share one).

**Result:** 136 rows (123 unchanged + 13 from exploding 5 bundles), zero cells left holding a comma.

### 2NF — every column depends on the whole key, not part of it

**Rule:** once a row's key has more than one part, every other column must depend on *all* of it, not just one piece.

**What broke it:** a line item's natural key is `(order_id, product_name)`. `product_category` depends only on `product_name` (a product's category never changes depending on which order it's part of) — a partial-key dependency. `customer_name`/`email`/`city` depend only on `order_id` — the same problem, the other half of the key.

**Fix** (migration `0003_sales_2nf.sql`): split into `orders_2nf` (order_id, date, customer fields), `products_2nf` (product_name, category), and `order_items_2nf` (order_id, product_name, price).

**What correctly stayed:** `product_price` — it's a fact about *this sale* (what was charged, that day, for that product), which depends on the whole key, even though in this sample data every value happens to equal the catalog price.

**Result:** 128 orders, 8 products, 136 order items.

### 3NF — no column depends on another non-key column

**Rule:** no transitive dependency — a non-key column shouldn't depend on another non-key column, which itself depends on the key.

**What broke it:** in `orders_2nf`, `customer_city` depends on `customer_email` (the same customer always has the same city), not directly on `order_id` — a transitive dependency routed through "which customer."

**Fix** (migration `0004_sales_3nf.sql`): give customers their own table, with `orders` pointing to it by `customer_id`. The same move applies to `product_category`, pulled into its own `categories` table (the step's five-table design asks for this, and it stops a typo from quietly creating a second "Office Supplies").

**A wrinkle that turned out not to persist:** the update anomaly demonstrated on `staging.flat_sales` in prompt 4 (changing one of Ayesha Raza's rows to "Karachi") was a one-off SQL statement run directly against the table, not part of any migration — so it never survives a reset. With the migrations run on clean data, every customer's name, email and city agree across every one of their orders, so a plain `select distinct` for `customers` is enough; no conflict-resolution logic is needed. (If real dirty data ever did disagree, `unique (org_id, email)` below would catch it immediately, by failing the migration outright — the right behavior for a data problem a migration shouldn't silently paper over.)

**Tenancy, added in this same migration:** every final table carries `org_id`; every primary key is `(org_id, local_id)`; every foreign key matches `org_id` on both sides (book lesson 19.7) — so no row can ever point at another company's row. `NOT NULL` throughout; `UNIQUE (org_id, email)` on customers and `UNIQUE (org_id, name)` on categories and products stop duplicates within a company; `CHECK (price > 0)`, `CHECK (unit_price > 0)` and `CHECK (quantity > 0)` stop nonsense values.

**`unit_price` on `order_items`, kept as a copy on purpose:** it's a fact about the sale (what was actually charged that day), while `products.price` is the catalog's *current* price. They match today because this is seed data, but `products.price` can change later without rewriting history — an old order must keep showing what the customer actually paid then, not what the catalog says now.

**Final counts**, all under one fixed demo company (`11111111-1111-1111-1111-111111111111`): 7 customers, 2 categories, 8 products, 128 orders, 136 order items, totalling 29,283.00 in `unit_price * quantity`.

### Loading it into a real company

`scripts/seed-company.ts` (`TARGET_ORG_ID=<company-id> npm run db:seed-company`) copies every demo-company row into a real company's `org_id`, reusing the same local ids (safe, since every primary key is `(org_id, local_id)`) and skipping rows that already exist (`on conflict do nothing`), so it's safe to run more than once. Tested against a throwaway company id (all five tables' counts matched the demo company's, then cleaned up) — running it for real, against this server's own signed-in company, is prompt 7's job, once there's an actual company to seed.

## ER diagram

```mermaid
erDiagram
    CUSTOMERS {
        text org_id
        int customer_id
        text name
        text email
        text city
    }
    CATEGORIES {
        text org_id
        int category_id
        text name
    }
    PRODUCTS {
        text org_id
        int product_id
        int category_id
        text name
        numeric price
    }
    ORDERS {
        text org_id
        int order_id
        int customer_id
        date order_date
    }
    ORDER_ITEMS {
        text org_id
        int order_id
        int product_id
        int quantity
        numeric unit_price
    }

    CUSTOMERS ||--o{ ORDERS : places
    CATEGORIES ||--o{ PRODUCTS : groups
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"
    ORDERS ||--o{ ORDER_ITEMS : contains
```

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A

## Reflection (after the step is finished)  in your own words:
    - In the spreadsheet, a customer's city is repeated in every row, but after normalization, it appears only once in the Customers table. You personally saw which column violated which rule in 1NF, 2NF, and 3NF.
    - db:migrate returned "No pending migrations." The reason was that the string belonged to dev, not step-05. You caught this by checking the compute activity in Neon.
    - WStep 06 should be in the Neon database and multi-tenancy block, but I don't have its exact title in front of me. Check the first heading of step-06-*/README.md. If it differs, swap in its topic, for example "pgvector search with citations".

