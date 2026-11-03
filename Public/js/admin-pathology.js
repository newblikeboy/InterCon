(() => {
  const $ = selector => document.querySelector(selector);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  const form = $("[data-pathology-form]"), dialog = $("[data-pathology-dialog]");
  let rows = [], cursor = null, editId = null, version = 0;
  function status(selector, message, error = false) {
    const host = $(selector); host.textContent = message; host.classList.toggle("error", error);
  }
  async function request(path, options = {}) {
    const response = await fetch("/api/admin/pathology/users" + path, { credentials: "include", headers: { "Content-Type": "application/json" }, ...options });
    if (response.status === 401) { window.location.replace("/admin/login"); throw new Error("Sign in again."); }
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Could not complete the request.");
    return data;
  }
  function render() {
    $("[data-pathology-users]").innerHTML = rows.length ? `<table><thead><tr><th>User ID</th><th>Name / laboratory</th><th>Duration</th><th>Status</th><th>Last login (India time)</th><th>Actions</th></tr></thead><tbody>${rows.map(row => `<tr><td>${escape(row.userId)}</td><td>${escape(row.name)}</td><td>${escape(row.durationMinutes)} minutes</td><td><span class="badge ${escape(row.status)}">${escape(row.status)}</span></td><td>${escape(row.lastLoginAt ? new Date(row.lastLoginAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "Never")}</td><td><div class="row-actions"><button type="button" data-pathology-edit="${escape(row._id)}">Edit / reset password</button><button type="button" data-pathology-revoke="${escape(row._id)}">Sign out</button></div></td></tr>`).join("")}</tbody></table>` : '<div class="empty-state">No pathology users found. Create a user to enable software login.</div>';
    $("[data-pathology-count]").textContent = `${rows.length} users loaded`;
    $("[data-pathology-more]").hidden = !cursor;
  }
  async function load(append = false) {
    const current = ++version, parameters = new URLSearchParams(new FormData($("[data-pathology-filters]")));
    if (append && cursor) parameters.set("after", cursor);
    $("[data-pathology-more]").disabled = true;
    $("[data-pathology-users]").setAttribute("aria-busy", "true");
    status("[data-pathology-status]", "Loading pathology users...");
    if (!append) { rows = []; cursor = null; render(); }
    try {
      const data = await request("?" + parameters);
      if (version !== current) return;
      rows = append ? rows.concat(data.users) : data.users; cursor = data.nextCursor; render();
      status("[data-pathology-status]", "");
    } catch (error) { if (version === current) status("[data-pathology-status]", error.message, true); }
    finally {
      if (version === current) { $("[data-pathology-more]").disabled = false; $("[data-pathology-users]").setAttribute("aria-busy", "false"); }
    }
  }
  function edit(row = null, revoke = false) {
    form.reset(); editId = row?._id || null;
    $("#pathology-dialog-title").textContent = row ? "Edit pathology user" : "Create pathology user";
    form.elements.userId.value = row?.userId || ""; form.elements.userId.disabled = !!row;
    form.elements.name.value = row?.name || "";
    form.elements.durationMinutes.value = row?.durationMinutes || 60;
    form.elements.status.value = row?.status || "active";
    form.elements.password.required = !row;
    form.elements.revokeSessions.checked = revoke;
    $("[data-pathology-password-label]").textContent = row ? "New password (leave blank to keep current)" : "Password";
    $("[data-pathology-revoke-label]").hidden = !row; $("[data-pathology-edit-note]").hidden = !row;
    status("[data-pathology-save-status]", ""); dialog.showModal();
    (revoke ? form.elements.reason : row ? form.elements.name : form.elements.userId).focus();
  }
  function close() {
    if ($("[data-pathology-save]").disabled) return;
    form.elements.password.value = ""; dialog.close();
  }
  document.addEventListener("admin:pathology", () => load());
  $("[data-pathology-create]").addEventListener("click", () => edit());
  $("[data-pathology-users]").addEventListener("click", event => {
    const button = event.target.closest("[data-pathology-edit], [data-pathology-revoke]");
    if (!button) return;
    const row = rows.find(user => user._id === (button.dataset.pathologyEdit || button.dataset.pathologyRevoke));
    if (row) edit(row, !!button.dataset.pathologyRevoke);
  });
  document.querySelectorAll("[data-pathology-close]").forEach(button => button.addEventListener("click", close));
  dialog.addEventListener("cancel", event => { if ($("[data-pathology-save]").disabled) event.preventDefault(); else form.elements.password.value = ""; });
  dialog.addEventListener("close", () => { form.elements.password.value = ""; });
  $("[data-pathology-filters]").addEventListener("submit", event => { event.preventDefault(); load(); });
  $("[data-pathology-more]").addEventListener("click", () => load(true));
  form.addEventListener("submit", async event => {
    event.preventDefault(); const button = $("[data-pathology-save]"); button.disabled = true;
    const body = Object.fromEntries(new FormData(form)); body.durationMinutes = Number(body.durationMinutes);
    if (editId && !body.password) delete body.password;
    if (body.revokeSessions) body.revokeSessions = true;
    status("[data-pathology-save-status]", "Saving user...");
    try {
      const data = await request(editId ? "/" + encodeURIComponent(editId) : "", { method: editId ? "PATCH" : "POST", body: JSON.stringify(body) });
      form.elements.password.value = ""; dialog.close(); await load(); status("[data-pathology-status]", data.message);
    } catch (error) { status("[data-pathology-save-status]", error.message, true); }
    finally { button.disabled = false; }
  });
})();
