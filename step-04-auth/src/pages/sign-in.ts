/**
 * Better Auth's mcp() plugin redirects an unauthenticated browser here when
 * it hits /oauth2/authorize, appending the original authorize request as a
 * signed query string (client_id, redirect_uri, scope, state, exp, sig,
 * ...). This page doesn't need to understand any of those fields: after a
 * successful sign-in or sign-up, it just re-submits the exact same query
 * string back to /oauth2/authorize, which re-evaluates the request now that
 * a session cookie exists (and continues to the consent page, or straight to
 * the client's redirect_uri, from there).
 *
 * Someone can also open /sign-in directly, with no query string and so no
 * OAuth request to resume — there's nothing to redirect back into, so that
 * case ends in a plain confirmation instead.
 */
export function signInPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in — Stockroom notes</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 360px; margin: 4rem auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; }
  label { display: block; margin-top: 1rem; font-size: 0.875rem; }
  input { width: 100%; padding: 0.5rem; margin-top: 0.25rem; box-sizing: border-box; }
  button { margin-top: 1.5rem; width: 100%; padding: 0.6rem; cursor: pointer; }
  #error { color: #b00020; margin-top: 1rem; font-size: 0.875rem; }
  #toggle { margin-top: 1rem; font-size: 0.875rem; text-align: center; }
  #toggle a { cursor: pointer; }
</style>
</head>
<body>
<h1 id="heading">Sign in</h1>
<form id="form">
  <label>Email<input type="email" id="email" required autocomplete="email"></label>
  <label>Password<input type="password" id="password" required autocomplete="current-password" minlength="8"></label>
  <button type="submit" id="submit">Sign in</button>
</form>
<p id="toggle"><span id="toggle-lead">New here? </span><a id="toggle-link">Create an account</a></p>
<p id="error"></p>
<p id="success" style="display:none">You're signed in. Connect this server from Claude or ChatGPT to continue.</p>
<script>
  let mode = "sign-in";
  const heading = document.getElementById("heading");
  const submit = document.getElementById("submit");
  const toggleLink = document.getElementById("toggle-link");
  const toggleLead = document.getElementById("toggle-lead");
  const errorEl = document.getElementById("error");

  toggleLink.addEventListener("click", () => {
    mode = mode === "sign-in" ? "sign-up" : "sign-in";
    heading.textContent = mode === "sign-in" ? "Sign in" : "Create an account";
    submit.textContent = mode === "sign-in" ? "Sign in" : "Sign up";
    toggleLead.textContent = mode === "sign-in" ? "New here? " : "Already have an account? ";
    toggleLink.textContent = mode === "sign-in" ? "Create an account" : "Sign in";
    errorEl.textContent = "";
  });

  document.getElementById("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.textContent = "";
    submit.disabled = true;
    const email = document.getElementById("email").value;
    const password = document.getElementById("password").value;
    const path = mode === "sign-in" ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email";
    const body = mode === "sign-in" ? { email, password } : { email, password, name: email };
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.message || "Sign in failed.");
      }
      if (window.location.search) {
        // Resume the OAuth flow with the exact signed query this page
        // was loaded with.
        window.location.href = "/api/auth/oauth2/authorize" + window.location.search;
      } else {
        // Opened directly (no client_id in the query string): nothing to
        // resume, so just confirm instead of redirecting anywhere.
        document.getElementById("form").style.display = "none";
        document.getElementById("toggle").style.display = "none";
        document.getElementById("success").style.display = "block";
      }
    } catch (error) {
      errorEl.textContent = error instanceof Error ? error.message : "Something went wrong.";
      submit.disabled = false;
    }
  });
</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Same reasoning as consent.ts: a framed sign-in page could be used
      // to phish credentials or hijack the session it creates.
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}
