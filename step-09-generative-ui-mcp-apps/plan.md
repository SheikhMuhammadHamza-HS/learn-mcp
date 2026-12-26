# Step 9 plan: MCP Apps widgets (prompt 2)

Yeh plan step 9 ke prompt 2 ka jawab hai. Is ke liye `build-mcp-app` skill, step-09 ka README aur `@modelcontextprotocol/ext-apps` ke docs parhe gaye. Abhi koi code nahi likha aur kuch install nahi kiya.

**Version check:** `@modelcontextprotocol/ext-apps` ka latest version 2.2.0 hai. Us ki peer dependencies SDK v2 (`@modelcontextprotocol/server ^2`) aur `zod ^4` hain, jo is server se mel khati hain (`server 2.4.0`, `zod 4.6.7`). Baaqi packages ke versions setup ke waqt check karke exact pin honge.

## 1. Teen widgets, har ek ek tool se juda

| Widget | Tool | Kya dikhata hai | Widget se tool call |
| --- | --- | --- | --- |
| **OrdersTable** | `list_orders` (pehle se hai) | Orders ki table: date, customer, total | "Load more" par `list_orders` ko `nextCursor` ke saath call karta hai |
| **SalesChart** | `get_sales_summary` (pehle se hai) | Month, product ya customer ke hisaab se bar chart | Grouping badalne par `get_sales_summary` dobara call karta hai |
| **OrderForm** | `open_order_form` (**naya**, read-only) | Customer aur products chun kar quantity bharne ka form | Submit par `create_order` call karta hai |

- **Naya tool kyun:** form ko customers aur products ki list chahiye, lekin abhi koi tool customers ki list nahi deta. `open_order_form` sirf caller ki company ke customers aur products deta hai (har ek ki ek had ke saath, jaise 200), aur form dikhata hai.
- **Double order se bachao:** OrderForm ka submit button click hote hi disable ho jata hai aur "Creating order…" dikhata hai. `create_order` ka jawab aane par form naya order number aur total, ya error ka saaf message dikhata hai. Error par hi button dobara khulta hai, kamyabi par nahi, taake ek click se do orders na banein.
- **List ki had dikhana:** `open_order_form` apne result mein batata hai ke customers ya products ki list had (jaise 200) par kaati gayi ya nahi (`customersCapped`, `productsCapped`). Kaati gayi ho to form mein likha aata hai, jaise "Showing the first 200 products. Ask in chat to find others.".
- **Agar host widget na dikhaye:** har tool pehle ki tarah text summary aur `structuredContent` bhi lautata rahega. Jo host widget nahi dikhate, wahan model wahi data text mein padh lega (book lesson 20.9).

## 2. Sirf standard APIs, taake Claude aur ChatGPT dono mein chale

- **Widget ke andar:** sirf `@modelcontextprotocol/ext-apps/react` ke hooks, `useApp` aur `useHostStyles`. Data `ontoolresult` ke `structuredContent` se aata hai. Tool `app.callServerTool` se call hote hain.
- **Server par:** `registerAppResource` aur `RESOURCE_MIME_TYPE` (`text/html;profile=mcp-app`). Tool `_meta.ui.resourceUri` se apne `ui://` resource ki taraf ishara karta hai.
- **Kya bilkul nahi hoga:** na `window.openai`, na Claude-only keys, na koi CDN, na widget se seedha network call.
- **Theme:** host ka theme aur CSS variables (`useHostStyles`), aur `safeAreaInsets` ka khayal. Iframe ki height content ke saath badlegi (`autoResize`).
- **Security:** naam aur data React ke normal tareeqe se sirf text ki tarah dikhenge, kabhi `dangerouslySetInnerHTML` nahi (XSS se bachne ke liye). Links sirf `app.openLink` se khulenge.

## 3. Tenant isolation

- **HTML mein koi data nahi:** widget ka HTML har company ke liye ek jaisa hai. Data sirf tool result mein aata hai, jo pehle se tenant-scoped hai.
- **Har call ka dobara check:** widget jab tool call karta hai to request host ke zariye user ke apne token ke saath `/mcp` par aati hai. Wahan `resolveTenant` har call par company aur role dobara check karta hai. Koi naya ya chhota raasta nahi banega.
- **Naya test:** cross-tenant test jo dikhaye ke company B ke `open_order_form` mein company A ke customers ya products nahi aate.

## 4. Build setup

```
step-09-generative-ui-mcp-apps/
  widgets/
    tsconfig.json          # DOM lib + react-jsx, Worker tsconfig se alag
    vite.config.ts         # React plugin + vite-plugin-singlefile
    orders-table/index.html, main.tsx
    sales-chart/index.html, main.tsx
    order-form/index.html,  main.tsx
    shared/                # theme, formatters, ek chhota useToolData hook
  scripts/build-widgets.ts # har widget ka vite build, phir generated module likhta hai
  src/widgets.ts           # ui:// resources register karta hai
  src/widgets/bundles.generated.ts   # git-ignored, build se banta hai
```

- **Bundler:** Vite, `@vitejs/plugin-react` aur `vite-plugin-singlefile` ke saath (ext-apps ka apna recommended tareeqa). Har widget ek akeli self-contained HTML file banta hai, jis mein React, ext-apps aur CSS sab andar hote hain. Is liye iframe ki CSP mein kisi domain ki ijazat nahi deni padti.
- **Worker tak HTML kaise pahunche:** Worker ke paas file system nahi hota. `build-widgets.ts` teeno HTML files ko `bundles.generated.ts` mein strings ki tarah likh deta hai. Ye TS module Wrangler, `tsc` aur Vitest teeno mein baghair kisi extra rule ke chalta hai.
  - Doosra raasta: Wrangler ka `Text` module rule laga kar `.html` seedha import karna. Generated module behtar hai, kyun ke Vitest aur `tsc` mein extra setup nahi lagta.
- **Chart:** koi chart library nahi. Banate waqt SVG ki jagah CSS bars ki ek list li gayi (prompt 5): har figure asal text hai, jo screen reader padh leta hai, aur dependencies phir bhi kam rehti hain.
- **Resource URIs mein version:** jaise `ui://stockroom/orders-table-v1.html`. Hosts widgets ko zor se cache karte hain, is liye badalne par `v2` kar denge.
- **Scripts:**

  | Script | Kya karega |
  | --- | --- |
  | `build:widgets` | `node scripts/build-widgets.ts` |
  | `deploy` | `npm run build:widgets && wrangler deploy` |
  | `dev`, `test`, `typecheck` | Pehle `build:widgets`, taake generated file hamesha maujood ho |

- **Naye packages (exact versions setup ke waqt):**
  - dependencies: `@modelcontextprotocol/ext-apps`, `react`, `react-dom`
  - devDependencies: `vite`, `@vitejs/plugin-react`, `vite-plugin-singlefile`, `@types/react`, `@types/react-dom`
- **Payload:** mojooda hadein kaafi hain. `list_orders` ek page mein zyada se zyada 50 orders deta hai, aur `get_sales_summary` zyada se zyada 25 rows.

## 5. Testing

- **Workers test:**
  - `resources/list` mein teeno `ui://` resources sahi mime type ke saath hon.
  - `tools/list` mein teeno tools ka `_meta.ui.resourceUri` ho.
  - Text fallback ab bhi aaye.
- **Widget preview:** Vite dev server par ek preview page, jis mein ek fake `App` sample result deta hai. Is se widget normal browser mein bana kar dekha ja sakta hai, aur Worker mein koi public route nahi banta.
- **Clients:** aakhir mein Claude aur ChatGPT dono mein haath se test (prompt 7).

## Agle prompts

| Prompt | Kaam |
| --- | --- |
| 3 | Widget build setup (Vite, `build-widgets.ts`, scripts) |
| 4 | OrdersTable widget, `list_orders` se juda |
| 5 | SalesChart aur OrderForm (`open_order_form`, `create_order` callback) |
| 6 | Tool aur widget descriptions behtar, har widget ke liye test prompts |
| 7 | Deploy aur Claude/ChatGPT checklist |
