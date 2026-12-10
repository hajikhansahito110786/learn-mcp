const head = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:sans-serif;max-width:360px;margin:40px auto;padding:0 16px}input,button{width:100%;padding:10px;margin:6px 0;box-sizing:border-box}</style>`;

export const loginHtml = `${head}<title>Sign in</title>
<h2>Stockroom notes: sign in</h2>
<input id="name" placeholder="Name (new account only)">
<input id="email" type="email" placeholder="Email">
<input id="password" type="password" placeholder="Password (8+ characters)">
<button id="in">Sign in</button><button id="up">Create account</button>
<p id="msg"></p>
<script>
const q = location.search.slice(1);
const msg = document.getElementById("msg");
async function go(path, body) {
  const res = await fetch("/api/auth/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, oauth_query: q }) });
  const data = await res.json().catch(() => ({}));
  if (data.url) { location.href = data.url; return; }
  msg.textContent = res.ok ? "Signed in." : (data.message || "Failed");
}
const v = (id) => document.getElementById(id).value;
document.getElementById("in").onclick = () => go("sign-in/email", { email: v("email"), password: v("password") });
document.getElementById("up").onclick = () => go("sign-up/email", { name: v("name") || v("email"), email: v("email"), password: v("password") });
</script>`;

export const consentHtml = `${head}<title>Allow access</title>
<h2>Allow access?</h2>
<p>An app wants to use your Stockroom notes.</p>
<button id="yes">Allow</button><button id="no">Deny</button>
<p id="msg"></p>
<script>
const q = location.search.slice(1);
async function answer(accept) {
  const res = await fetch("/api/auth/oauth2/consent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accept, oauth_query: q }) });
  const data = await res.json().catch(() => ({}));
  if (data.url) { location.href = data.url; return; }
  document.getElementById("msg").textContent = data.message || "Failed";
}
document.getElementById("yes").onclick = () => answer(true);
document.getElementById("no").onclick = () => answer(false);
</script>`;
