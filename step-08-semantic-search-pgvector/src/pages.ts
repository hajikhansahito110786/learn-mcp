const head = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:sans-serif;max-width:360px;margin:40px auto;padding:0 16px}input,button{width:100%;padding:10px;margin:6px 0;box-sizing:border-box}</style>`;

export const loginHtml = `${head}<title>Sign in</title>
<h2>Stockroom: sign in</h2>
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

// Shown after sign-in to anyone in more than one company (postLogin in auth.ts). The choice
// belongs to this connection: the token will speak for this company until the user reconnects.
// Company names are user-supplied, so they are written with textContent, never innerHTML.
export const selectCompanyHtml = `${head}<title>Choose a company</title>
<h2>Which company is this connection for?</h2>
<p>The app will work in this company only. To work in another one later, disconnect and connect again.</p>
<div id="list">Loading your companies…</div>
<p id="msg"></p>
<script>
const q = location.search.slice(1);
const list = document.getElementById("list");
const msg = document.getElementById("msg");
async function post(path, body) {
  const res = await fetch("/api/auth/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { res, data: await res.json().catch(() => ({})) };
}
async function choose(orgId) {
  msg.textContent = "";
  // set-active checks that the signed-in user is a member of this company.
  const set = await post("organization/set-active", { organizationId: orgId });
  if (!set.res.ok) { msg.textContent = set.data.message || "Could not choose that company."; return; }
  // Resume the sign-in. The server re-checks the choice before it issues a token.
  const go = await post("oauth2/continue", { postLogin: true, oauth_query: q });
  if (go.data.url) { location.href = go.data.url; return; }
  msg.textContent = go.data.message || go.data.error_description || "Could not continue.";
}
(async () => {
  const res = await fetch("/api/auth/organization/list");
  const orgs = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(orgs)) { list.textContent = "Could not load your companies. Sign in again."; return; }
  list.textContent = "";
  for (const org of orgs) {
    const b = document.createElement("button");
    b.textContent = org.name;
    b.onclick = () => choose(org.id);
    list.appendChild(b);
  }
})();
</script>`;

// The link invite_member returns: /accept-invitation?id=<invitation ID>. For a signed-in person;
// if they aren't, it shows a sign-in form first. The server (POST /accept-invitation in
// index.ts, acceptInvitation in company.ts) does every check: signed in, invited email equals
// theirs, email verified, invitation pending and unexpired. Text is written with textContent.
export const acceptInvitationHtml = `${head}<title>Join a company</title>
<h2>Stockroom: join a company</h2>
<p>You were invited to a company on Stockroom. Sign in with the email address the invitation was sent to.</p>
<button id="accept">Accept invitation</button>
<div id="signin" hidden>
<input id="email" type="email" placeholder="Email">
<input id="password" type="password" placeholder="Password">
<button id="in">Sign in and accept</button>
</div>
<p id="msg"></p>
<script>
const id = new URLSearchParams(location.search).get("id") || "";
const msg = document.getElementById("msg");
const v = (x) => document.getElementById(x).value;
async function accept() {
  msg.textContent = "";
  const res = await fetch("/accept-invitation", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { document.getElementById("signin").hidden = false; msg.textContent = data.message || "Sign in first."; return; }
  msg.textContent = data.message || (res.ok ? "Done." : "Could not accept the invitation.");
  if (res.ok) document.getElementById("accept").hidden = true;
}
async function signInThenAccept() {
  const res = await fetch("/api/auth/sign-in/email", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: v("email"), password: v("password") }) });
  if (!res.ok) { const d = await res.json().catch(() => ({})); msg.textContent = d.message || "Sign-in failed."; return; }
  document.getElementById("signin").hidden = true;
  await accept();
}
if (!id) { msg.textContent = "This link has no invitation in it. Ask your admin for the full link."; document.getElementById("accept").hidden = true; }
document.getElementById("accept").onclick = accept;
document.getElementById("in").onclick = signInThenAccept;
</script>`;

export const consentHtml =`${head}<title>Allow access</title>
<h2>Allow access?</h2>
<p>An app wants to use your Stockroom sales data, for the company you chose.</p>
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
