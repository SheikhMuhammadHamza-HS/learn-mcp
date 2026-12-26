/**
 * Better Auth's mcp() plugin redirects a signed-in browser here when the
 * client requests consent, appending the authorize request's signed query
 * string plus `client_id`, `scope`, `claims` and `code` (see
 * oauth-provider's consentPage docs). After the user accepts or denies, this
 * page POSTs to /api/auth/oauth2/consent with that same query string as
 * `oauth_query`, and the response names the URL to redirect to next.
 */
export function consentPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access — Stockroom sales</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 360px; margin: 4rem auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; }
  p { font-size: 0.9rem; color: #444; }
  ul { font-size: 0.875rem; padding-left: 1.25rem; }
  .buttons { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
  button { flex: 1; padding: 0.6rem; cursor: pointer; }
  #error { color: #b00020; margin-top: 1rem; font-size: 0.875rem; }
</style>
</head>
<body>
<h1>Allow access?</h1>
<p id="client-line">An app wants to connect to your sales data.</p>
<p>It is asking for:</p>
<ul id="scope-list"></ul>
<div class="buttons">
  <button id="deny">Deny</button>
  <button id="allow">Allow</button>
</div>
<p id="error"></p>
<script>
  const params = new URLSearchParams(window.location.search);
  const clientId = params.get("client_id") || "An app";
  let redirectHost = "";
  const redirectUri = params.get("redirect_uri");
  if (redirectUri) {
    try {
      redirectHost = " It will send you back to " + new URL(redirectUri).host + ".";
    } catch {
      // Malformed redirect_uri: say nothing rather than show a broken URL.
    }
  }
  document.getElementById("client-line").textContent =
    clientId + " wants to connect to your sales data." + redirectHost;

  const scopeList = document.getElementById("scope-list");
  const scopes = (params.get("scope") || "").split(" ").filter(Boolean);
  if (scopes.length === 0) {
    const li = document.createElement("li");
    li.textContent = "Basic access";
    scopeList.appendChild(li);
  } else {
    for (const scope of scopes) {
      const li = document.createElement("li");
      li.textContent = scope;
      scopeList.appendChild(li);
    }
  }

  const errorEl = document.getElementById("error");

  async function respond(accept) {
    errorEl.textContent = "";
    document.getElementById("allow").disabled = true;
    document.getElementById("deny").disabled = true;
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          accept,
          oauth_query: window.location.search.slice(1),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) {
        throw new Error(data.message || "Could not complete consent.");
      }
      window.location.href = data.url;
    } catch (error) {
      errorEl.textContent = error instanceof Error ? error.message : "Something went wrong.";
      document.getElementById("allow").disabled = false;
      document.getElementById("deny").disabled = false;
    }
  }

  document.getElementById("allow").addEventListener("click", () => respond(true));
  document.getElementById("deny").addEventListener("click", () => respond(false));
</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The consent page grants an OAuth client access to the signed-in
      // user's company's sales data — never let it be framed, or a
      // malicious site could trick a user into clicking "Allow" for a
      // client they never meant to approve (clickjacking).
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}
