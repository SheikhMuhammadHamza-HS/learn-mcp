/**
 * Shown between sign-in and consent, only to a user who belongs to more
 * than one company (see postLogin in src/auth.ts). The user picks the
 * company this connection will speak for. The page sets it as the session's
 * active company with Better Auth's own endpoint, then asks the OAuth flow
 * to continue; the token is then issued for that company only.
 *
 * Better Auth checks on the server that the user belongs to the company
 * they pick, and src/auth.ts checks again when the token is issued.
 */
export function selectCompanyPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Choose a company — Stockroom sales</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 360px; margin: 4rem auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; }
  p { font-size: 0.9rem; color: #444; }
  ul { list-style: none; padding: 0; }
  li button { width: 100%; padding: 0.7rem; margin-bottom: 0.5rem; cursor: pointer; text-align: left; }
  #error { color: #b00020; font-size: 0.875rem; }
</style>
</head>
<body>
<h1>Which company?</h1>
<p>This connection will work in one company only. To use another one later, connect again.</p>
<ul id="companies"></ul>
<p id="error"></p>
<script>
  const errorEl = document.getElementById("error");
  const list = document.getElementById("companies");

  async function choose(organizationId) {
    errorEl.textContent = "";
    try {
      const set = await fetch("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ organizationId }),
      });
      if (!set.ok) throw new Error("Could not choose that company.");
      const next = await fetch("/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ postLogin: true, oauth_query: window.location.search.slice(1) }),
      });
      const data = await next.json().catch(() => ({}));
      if (!next.ok || !data.url) throw new Error(data.message || "Could not continue.");
      window.location.href = data.url;
    } catch (error) {
      errorEl.textContent = error instanceof Error ? error.message : "Something went wrong.";
    }
  }

  async function start() {
    try {
      const response = await fetch("/api/auth/organization/list", { credentials: "include" });
      const companies = response.ok ? await response.json() : [];
      if (!Array.isArray(companies) || companies.length === 0) {
        errorEl.textContent = "You are not signed in, or you belong to no company.";
        return;
      }
      for (const company of companies) {
        const li = document.createElement("li");
        const button = document.createElement("button");
        button.textContent = company.name;
        button.addEventListener("click", () => choose(company.id));
        li.appendChild(button);
        list.appendChild(li);
      }
    } catch {
      errorEl.textContent = "Could not load your companies.";
    }
  }
  start();
</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}
