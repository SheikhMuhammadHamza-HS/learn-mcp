/**
 * The page an invited person opens (the link invite_member returns). It
 * needs a signed-in browser session: it asks Better Auth who is signed in,
 * shows the email address, and on a click POSTs to /accept-invitation, where
 * the server checks that the invitation was sent to that verified address.
 * Nothing on this page decides anything; the server does.
 */
export function acceptInvitationPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join a company — Stockroom sales</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 400px; margin: 4rem auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; }
  p { font-size: 0.9rem; color: #444; }
  button { padding: 0.6rem 1rem; cursor: pointer; }
  #message { margin-top: 1rem; font-size: 0.9rem; }
  .error { color: #b00020; }
  .ok { color: #1b6e2d; }
</style>
</head>
<body>
<h1>Join a company</h1>
<p id="who">Checking who is signed in...</p>
<button id="accept" hidden>Accept invitation</button>
<p id="message"></p>
<script>
  const invitationId = new URLSearchParams(window.location.search).get("id") || "";
  const who = document.getElementById("who");
  const button = document.getElementById("accept");
  const message = document.getElementById("message");

  function show(text, cls) {
    message.textContent = text;
    message.className = cls || "";
  }

  async function start() {
    if (!invitationId) {
      who.textContent = "This link has no invitation in it.";
      return;
    }
    try {
      const response = await fetch("/api/auth/get-session", { credentials: "include" });
      const session = response.ok ? await response.json() : null;
      if (!session || !session.user) {
        who.textContent = "You are not signed in. Sign in with the email address the invitation was sent to, then open this link again.";
        const link = document.createElement("a");
        link.href = "/sign-in";
        link.textContent = "Sign in";
        message.appendChild(link);
        return;
      }
      who.textContent = "Signed in as " + session.user.email + ". Accept the invitation with this account?";
      button.hidden = false;
    } catch {
      who.textContent = "Could not check your sign-in. Try again.";
    }
  }

  button.addEventListener("click", async () => {
    button.disabled = true;
    show("");
    try {
      const response = await fetch("/accept-invitation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ invitationId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Could not accept the invitation.");
      show("You joined " + data.organizationName + ". Disconnect and connect your connector again, and choose that company at sign-in.", "ok");
    } catch (error) {
      show(error instanceof Error ? error.message : "Something went wrong.", "error");
      button.disabled = false;
    }
  });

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
