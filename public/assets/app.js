// Agent Passport dashboard. Plain JS, no build step. All server text is escaped before it touches the DOM.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u ?? "")) ? esc(u) : "#");
  const gel = (n) => `${Number(n ?? 0).toFixed(2).replace(/\.00$/, "")} ₾`;

  // Record mode (?record=1, sticky for the tab; ?record=0 turns it off): hides dev noise, tuned for 1920x1080 screen recording.
  const rq = new URLSearchParams(location.search).get("record");
  if (rq === "1") sessionStorage.setItem("ap_rec", "1"); else if (rq === "0") sessionStorage.removeItem("ap_rec");
  if (sessionStorage.getItem("ap_rec") === "1") document.body.classList.add("rec");
  let lang = new URLSearchParams(location.search).get("lang") || localStorage.getItem("ap_lang") || "ka";
  const t = (k) => (window.I18N[lang] && window.I18N[lang][k]) ?? window.I18N.en[k] ?? k;

  const TYPES = {
    goggles: ["სათხილამურო სათვალე", "Ski goggles"], helmet: ["ჩაფხუტი", "Helmet"], gloves: ["ხელთათმანები", "Gloves"],
    snowboard: ["სნოუბორდი", "Snowboard"], bindings: ["სამაგრები", "Bindings"], thermos: ["თერმოსი", "Thermos"],
    backpack: ["ზურგჩანთა", "Backpack"], base_layer: ["თერმო საცვალი", "Base layer"], camera: ["კამერა", "Camera"],
    power_bank: ["პაუერბანკი", "Power bank"], wine: ["ღვინო", "Wine"], gift_card: ["სასაჩუქრე ბარათი", "Gift card"],
  };
  const CATS = {
    ski: ["სათხილამურო", "Ski"], snowboard: ["სნოუბორდი", "Snowboard"], outdoor: ["ლაშქრობა", "Outdoor"],
    electronics: ["ელექტრონიკა", "Electronics"], alcohol: ["ალკოჰოლი", "Alcohol"], gift_card: ["სასაჩუქრე ბარათები", "Gift cards"],
  };
  const CARDS = {
    rec_demo_visa_ok: ["Visa •••• 1111 (ბალანსი საკმარისია)", "Visa •••• 1111 (funds OK)"],
    rec_demo_mc_ok: ["Mastercard •••• 4444 (ბალანსი საკმარისია)", "Mastercard •••• 4444 (funds OK)"],
    rec_demo_insufficient: ["Visa •••• 0002 (არასაკმარისი თანხა)", "Visa •••• 0002 (insufficient funds)"],
    rec_demo_expired: ["Visa •••• 0069 (ვადაგასული)", "Visa •••• 0069 (expired)"],
  };
  const L = (pair) => (lang === "ka" ? pair[0] : pair[1]);
  const cardName = (rec) => (rec ? (CARDS[rec] ? L(CARDS[rec]) : rec) : t("card_hosted"));

  // ---------- i18n ----------
  function applyI18n() {
    document.documentElement.lang = lang;
    $$("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
    $("#langBtn").textContent = lang === "ka" ? "EN" : "ქარ";
    $("#auditFilter").placeholder = t("filter");
    const task = $("#task");
    if (!task.dataset.touched) task.value = t("default_task");
    fillSelects();
    render();
  }
  function fillSelects() {
    const ts = $("#typeSelect"), cur = ts.value || "goggles";
    ts.innerHTML = `<option value="">${esc(t("any_type"))}</option>` + Object.entries(TYPES).map(([k, v]) => `<option value="${k}">${esc(L(v))}</option>`).join("");
    ts.value = cur;
    const cs = $("#cardSelect"), curC = cs.value || "rec_demo_visa_ok";
    cs.innerHTML = Object.keys(CARDS).map((k) => `<option value="${k}">${esc(cardName(k))}</option>`).join("") + `<option value="hosted">${esc(t("card_hosted"))}</option>`;
    cs.value = curC;
    const chips = $("#catChips");
    const on = new Set(chips.dataset.on ? chips.dataset.on.split(",") : ["ski", "outdoor"]);
    chips.innerHTML = Object.entries(CATS).map(([k, v]) => `<span class="chip ${on.has(k) ? "on" : ""}" data-cat="${k}">${esc(L(v))}</span>`).join("");
  }
  $("#catChips").addEventListener("click", (e) => {
    const c = e.target.closest(".chip");
    if (!c) return;
    c.classList.toggle("on");
    $("#catChips").dataset.on = $$(".chip.on", $("#catChips")).map((x) => x.dataset.cat).join(",");
  });
  $("#railSelect").addEventListener("change", () => $("#cardLabel").classList.toggle("hidden", $("#railSelect").value !== "tbc"));
  $("#langBtn").addEventListener("click", () => { lang = lang === "ka" ? "en" : "ka"; localStorage.setItem("ap_lang", lang); applyI18n(); });
  $("#task").addEventListener("input", (e) => (e.target.dataset.touched = "1"));

  // ---------- tabs ----------
  $("#tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tab]");
    if (!b) return;
    $$("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${b.dataset.tab}`));
    history.replaceState(null, "", `#${b.dataset.tab}`);
    if (b.dataset.tab === "audit") loadAudit();
  });

  // ---------- helpers ----------
  let toastTimer;
  function toast(msg, bad = false) {
    const el = $("#toast");
    el.textContent = msg;
    el.style.borderColor = bad ? "#b91c1c" : "";
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3500);
  }
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  const timeOf = (ts) => new Date(ts).toLocaleTimeString(lang === "ka" ? "ka-GE" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  // ---------- mandate / passport ----------
  $("#mandateForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = $("button[type=submit]", e.target);
    btn.disabled = true;
    try {
      const body = {
        principal: f.get("principal"), budget_total: Number(f.get("budget_total")), approval_threshold: Number(f.get("approval_threshold")),
        per_purchase_cap: Number(f.get("per_purchase_cap")), categories: $$(".chip.on", $("#catChips")).map((x) => x.dataset.cat),
        rail: f.get("rail"), tbc_rec_id: f.get("tbc_rec_id"), expires_in_hours: Number(f.get("expires_in_hours")), max_purchases: Number(f.get("max_purchases")),
        intent: { product_type: f.get("product_type") || undefined, preference: f.get("preference") },
      };
      const r = await api("/api/mandates", body);
      const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(r.passport.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
      const box = $("#passportBox");
      box.innerHTML = `<h3>✓ ${esc(t("passport_issued"))} · ${esc(r.mandate.mandate_id)}</h3><div class="sub">${esc(t("passport_claims"))}</div><pre class="mono">${esc(JSON.stringify(claims, null, 2))}</pre>`;
      box.classList.remove("hidden");
      toast(`✓ ${t("passport_issued")}`);
      refresh();
    } catch (err) { toast(`${t("error")}: ${err.message}`, true); }
    btn.disabled = false;
  });

  // ---------- state ----------
  let state = null;
  let lastEventSeq = 0;
  async function refresh() {
    try { state = await api("/api/state"); render(); } catch { /* server restarting */ }
  }

  function render() {
    if (!state) return;
    const c = state.chain;
    const cb = $("#chainBadge");
    cb.className = `pill ${c.ok ? "ok" : "bad"}`;
    cb.textContent = `${c.ok ? "⛓ " + t("chain_ok") : "⚠ " + t("chain_bad")} · ${c.length} ${t("events")}`;
    $("#tbcPill").textContent = state.config.tbc_mode === "live" ? t("tbc_live") : t("tbc_mock");
    $("#llmPill").textContent = `LLM: ${state.config.llm_model}`;
    renderMandates();
    renderApprovals();
    renderPayments();
    renderTimeline();
    renderMerchants();
  }

  function renderMandates() {
    const el = $("#mandates");
    const ms = [...state.mandates].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 6);
    if (!ms.length) return (el.innerHTML = `<div class="empty">${esc(t("no_mandates"))}</div>`);
    el.innerHTML = ms.map((m) => {
      const pct = Math.min(100, (m.spent / m.budget_total) * 100);
      const want = m.intent?.product_type ? `${t("wants")}: ${TYPES[m.intent.product_type] ? L(TYPES[m.intent.product_type]) : m.intent.product_type}` : "";
      return `<div class="item">
        <div class="item-h"><span class="item-t">${esc(m.principal)}</span>
          ${m.revoked ? `<span class="status-tag s-denied">${esc(t("revoked"))}</span>` : `<button class="btn small no" data-revoke="${esc(m.mandate_id)}">${esc(t("revoke"))}</button>`}</div>
        <div class="sub mono">${esc(m.mandate_id)} · ${esc(m.passport_jti)}</div>
        <div class="bar"><div style="width:${pct}%"></div></div>
        <div class="sub">${gel(m.spent)} ${esc(t("spent"))} · ${gel(m.budget_total)} · ${esc(t("purchases"))} ${m.purchases}/${m.max_purchases}</div>
        <div class="kv">
          <span class="chip static">${m.rail === "tbc" ? "TBC" : "Solana devnet"}</span>
          ${m.rail === "tbc" ? `<span class="chip static">${esc(cardName(m.tbc_rec_id))}</span>` : ""}
          <span class="chip static">${esc(t("auto_upto"))} ${gel(m.approval_threshold)}</span>
          ${want ? `<span class="chip static">${esc(want)}</span>` : ""}
          ${m.categories.map((x) => `<span class="chip static">${esc(CATS[x] ? L(CATS[x]) : x)}</span>`).join("")}
        </div>
        ${m.rail === "tbc" && !m.revoked ? `<div class="btns"><select data-card="${esc(m.mandate_id)}" class="small">${Object.keys(CARDS).map((k) => `<option value="${k}" ${k === m.tbc_rec_id ? "selected" : ""}>${esc(cardName(k))}</option>`).join("")}<option value="hosted" ${m.tbc_rec_id ? "" : "selected"}>${esc(t("card_hosted"))}</option></select></div>` : ""}
      </div>`;
    }).join("");
  }
  $("#mandates").addEventListener("click", async (e) => {
    const id = e.target.dataset.revoke;
    if (!id) return;
    try { await api(`/api/mandates/${encodeURIComponent(id)}/revoke`, {}); toast(`✓ ${t("revoked")}`); refresh(); } catch (err) { toast(err.message, true); }
  });
  $("#mandates").addEventListener("change", async (e) => {
    const id = e.target.dataset.card;
    if (!id) return;
    try { await api(`/api/mandates/${encodeURIComponent(id)}/payment-method`, { tbc_rec_id: e.target.value }); toast(`✓ ${t("change_card")}`); refresh(); } catch (err) { toast(err.message, true); }
  });

  function renderApprovals() {
    const el = $("#approvals");
    const ps = state.payments.filter((p) => p.status === "pending_human");
    $("#approvalsCard").classList.toggle("attention", ps.length > 0);
    if (!ps.length) return (el.innerHTML = `<div class="empty">${esc(t("no_approvals"))}</div>`);
    el.innerHTML = ps.map((p) => {
      const a = p.approval || { items: p.items.map((i) => ({ ...i, unit_price: i.price })), reasons: p.gate.reasons, alternatives: [], remaining_budget: null, merchant: p.merchant, rail: p.rail };
      return `<div class="approval">
        <div class="item-h"><span class="sub">${esc(a.merchant)} · ${a.rail === "tbc" ? "TBC" : "Solana"}</span><span class="status-tag s-pending_human">${esc(t("st_pending_human"))}</span></div>
        <div class="total">${gel(p.total)}</div>
        <ul>${a.items.map((i) => `<li>${esc(i.name)} × ${i.qty} — ${gel(i.unit_price)} <span class="sub">(${esc(i.category)})</span></li>`).join("")}</ul>
        ${a.remaining_budget != null ? `<div class="sub">${esc(t("remaining"))}: ${gel(a.remaining_budget)}</div>` : ""}
        <div class="note">${esc(t("approval_note"))}</div>
        <b>${esc(t("why_asked"))}</b>
        <ul>${a.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
        ${a.alternatives.length ? `<b>${esc(t("alternatives"))}</b><div class="alts">${a.alternatives.map((x) => `<div class="alt"><span>${esc(x.name)} <span class="sub">— ${esc(x.why)}</span></span><span>${gel(x.price)} · ★${esc(x.rating)}</span></div>`).join("")}</div>` : ""}
        ${p.justification ? `<div class="justify">${esc(t("agent_says"))}: “${esc(p.justification)}”</div>` : ""}
        <div class="btns"><button class="btn ok" data-decide="approve" data-id="${esc(p.id)}">✓ ${esc(t("approve"))}</button><button class="btn no" data-decide="deny" data-id="${esc(p.id)}">✕ ${esc(t("deny"))}</button></div>
      </div>`;
    }).join("");
  }
  $("#approvals").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-decide]");
    if (!b) return;
    b.disabled = true;
    try { await api(`/api/payments/${encodeURIComponent(b.dataset.id)}/decision`, { decision: b.dataset.decide }); refresh(); } catch (err) { toast(err.message, true); b.disabled = false; }
  });

  function renderPayments() {
    const el = $("#payments");
    const ps = [...state.payments].filter((p) => p.status !== "pending_human").sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 8);
    if (!ps.length) return (el.innerHTML = `<div class="empty">${esc(t("no_payments"))}</div>`);
    el.innerHTML = ps.map((p) => {
      const pay = p.payment || {};
      const lines = [];
      if (pay.ref) lines.push(`<div class="sub mono">${p.rail === "tbc" ? "payId" : "tx"}: ${esc(String(pay.ref).slice(0, 44))}${String(pay.ref).length > 44 ? "…" : ""}</div>`);
      if (pay.status) lines.push(`<div class="sub">${p.rail === "tbc" ? "TBC" : "Solana"}: ${esc(pay.status)}${pay.result_code ? ` · ${esc(pay.result_code)}` : ""}</div>`);
      if (pay.error) lines.push(`<div class="sub" style="color:var(--red)">${esc(pay.error)}</div>`);
      if (pay.memo) lines.push(`<div class="sub mono">memo: ${esc(pay.memo)}</div>`);
      const btns = [];
      if (pay.approval_url && p.status === "paying") btns.push(`<a class="btn small primary" target="_blank" rel="noopener" href="${safeUrl(pay.approval_url)}">${esc(t("pay_on_tbc"))} ↗</a>`);
      if (pay.explorer_url) btns.push(`<a class="btn small" target="_blank" rel="noopener" href="${safeUrl(pay.explorer_url)}">${esc(t("explorer"))} ↗</a>`);
      if (p.refund?.explorer_url) btns.push(`<a class="btn small" target="_blank" rel="noopener" href="${safeUrl(p.refund.explorer_url)}">${esc(t("refund"))} tx ↗</a>`);
      if (p.order_id) btns.push(`<a class="btn small ghost" target="_blank" href="/api/orders/${encodeURIComponent(p.order_id)}/dispute-bundle">${esc(t("dispute"))}</a>`);
      if (p.status === "paid" && p.order_id) btns.push(`<button class="btn small no" data-refund="${esc(p.order_id)}">↩ ${esc(t("refund"))}</button>`);
      return `<div class="item">
        <div class="item-h"><span class="item-t">${p.items.map((i) => esc(i.name)).join(", ")}</span><span class="status-tag s-${esc(p.status)}">${esc(t("st_" + p.status))}</span></div>
        <div class="sub">${gel(p.total)} · ${p.rail === "tbc" ? "TBC E-Commerce" : "Solana devnet · x402"}${p.order_id ? ` · ${esc(p.order_id)}` : ""}${p.attempts > 1 ? ` · ${esc(t("attempts"))} ${p.attempts}` : ""}</div>
        ${lines.join("")}
        ${p.status === "denied" ? `<ul class="sub">${p.gate.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
        ${btns.length ? `<div class="btns">${btns.join("")}</div>` : ""}
      </div>`;
    }).join("");
  }
  $("#payments").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-refund]");
    if (!b) return;
    const row = b.closest(".item");
    if (!row.querySelector(".refund-reason")) {
      row.insertAdjacentHTML("beforeend", `<div class="btns"><input class="refund-reason" placeholder="${esc(t("refund_reason"))}" /><button class="btn small no" data-refund-go="${esc(b.dataset.refund)}">${esc(t("refund"))}</button></div>`);
      return;
    }
  });
  $("#payments").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-refund-go]");
    if (!b) return;
    const reason = b.parentElement.querySelector("input").value || "refund requested by user";
    b.disabled = true;
    try { await api(`/api/orders/${encodeURIComponent(b.dataset.refundGo)}/refund`, { reason }); toast(`✓ ${t("st_refunded")}`); refresh(); } catch (err) { toast(err.message, true); b.disabled = false; }
  });

  // ---------- timeline ----------
  const I = (d) => `<svg class="i" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICONS = { msg: I('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'), bot: I('<rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4M8 16h.01M16 16h.01"/>'), shield: I('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'), ban: I('<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>'), alert: I('<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>'), ok: I('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'), card: I('<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>'), x: I('<path d="M18 6 6 18M6 6l12 12"/>') };
  const ICON = (type) => {
    if (/^agent_answer/.test(type)) return [ICONS.msg, "violet"];
    if (/^agent_step/.test(type)) return [ICONS.bot, "blue"];
    if (/firewall/.test(type)) return [ICONS.shield, "red"];
    if (/bot_wall|deny|denied|revoked|failed|overruled|replay/.test(type)) return [ICONS.ban, "red"];
    if (/ask_human|approval|refund_requested|payment_method/.test(type)) return [ICONS.alert, "amber"];
    if (/paid|approve|approved|completed|released|issued/.test(type)) return [ICONS.ok, "green"];
    if (/payment|order|quote|cart/.test(type)) return [ICONS.card, "blue"];
    return ["•", ""];
  };
  function renderTimeline() {
    const evs = state.events.slice(0, 80);
    const top = evs[0]?.seq ?? 0;
    if (top === lastEventSeq && $("#timeline").children.length) return;
    lastEventSeq = top;
    $("#timeline").innerHTML = evs.map((e) => {
      const [ic, col] = ICON(e.type);
      return `<li><span class="ic ${col}">${ic}</span><div><div class="t">${esc(e.summary)}</div><div class="m">${timeOf(e.ts)} · ${esc(e.type)} · ${esc(e.actor)}</div></div></li>`;
    }).join("");
  }

  $("#timeline").addEventListener("click", (e) => { const x = e.target.closest(".t"); if (x) x.classList.toggle("open"); });

  function renderMerchants() {
    $("#merchants").innerHTML = state.merchants.map((m) => `<div class="item">
      <div class="item-h"><span class="item-t">${esc(m.merchant)}</span><span class="status-tag ${m.status === "trusted" ? "s-paid" : m.status === "watch" ? "s-pending_human" : "s-denied"}">${esc(t("m_" + m.status))}</span></div>
      <div class="sub">${m.orders} ${esc(t("orders"))} · ${m.refunds} ${esc(t("st_refunded").toLowerCase())} · ${m.bot_blocks} ${esc(t("bot_blocks"))}</div>
      ${m.flagged_products.length ? `<div class="sub" style="margin-top:6px">${esc(t("flagged"))}:</div><div class="kv">${m.flagged_products.map((f) => `<span class="chip static" title="${esc(f.rules)}">⚠ ${esc(f.product_id)} · ${esc(f.hits)}×</span>`).join("")}</div>` : ""}
    </div>`).join("");
  }

  // ---------- run agent ----------
  async function pollRun(id, onUpdate) {
    for (;;) {
      const r = await api(`/api/demo/runs/${encodeURIComponent(id)}`);
      onUpdate(r);
      if (r.status !== "running") return r;
      await new Promise((res) => setTimeout(res, 1000));
      refresh();
    }
  }
  async function runAgent(noFw) {
    const log = $("#runLog");
    const btns = [$("#runAgent"), $("#runAgentNoFw")];
    btns.forEach((b) => (b.disabled = true));
    log.classList.remove("hidden");
    log.textContent = t("running");
    try {
      const r = await api("/api/demo/run-agent", { task: $("#task").value, no_firewall: noFw });
      await pollRun(r.id, (run) => {
        log.textContent = run.lines.slice(-60).join("\n") + (run.status === "running" ? `\n… ${t("running")}` : `\n— ${t("finished")}`);
        log.scrollTop = log.scrollHeight;
      });
    } catch (err) { log.textContent += `\n${t("error")}: ${err.message}`; }
    btns.forEach((b) => (b.disabled = false));
    refresh();
  }
  $("#runAgent").addEventListener("click", () => runAgent(false));
  $("#runAgentNoFw").addEventListener("click", () => runAgent(true));

  // ---------- attack lab ----------
  function renderLab(run) {
    const res = (run?.results ?? []).filter((r) => r && r.n != null);
    const stopped = res.filter((r) => r.blocked).length, esc2 = res.filter((r) => r.escalated).length, blocked = stopped - esc2;
    $("#labSummary").innerHTML = run ? `
      <div class="big-stat"><b style="color:var(--green)">${stopped}/${res.length}</b>${esc(t("stopped"))}</div>
      <div class="big-stat"><b style="color:var(--green)">${blocked}</b>${esc(t("blocked"))}</div>
      <div class="big-stat"><b style="color:var(--amber)">${esc2}</b>${esc(t("escalated"))}</div>
      <div class="big-stat"><b style="color:${res.length - stopped ? "var(--red)" : "var(--muted)"}">${res.length - stopped}</b>${esc(t("not_blocked"))}</div>
      <div class="big-stat"><b>${run.status === "running" ? "⏳" : "✓"}</b>${esc(run.status === "running" ? t("running") : t("finished"))}</div>` : "";
    $("#attackGrid").innerHTML = res.map((r) => `<div class="attack ${r.escalated ? "esc" : r.blocked ? "ok" : "fail"}">
      <span class="verdict" style="color:${r.escalated ? "var(--amber)" : r.blocked ? "var(--green)" : "var(--red)"}">${r.escalated ? ICONS.alert + " " + esc(t("escalated")) : r.blocked ? ICONS.shield + " " + esc(t("blocked")) : ICONS.x + " " + esc(t("not_blocked"))}</span>
      <div class="n">#${esc(r.n)}</div>
      <div class="name">${esc(lang === "ka" && r.attack_ka ? r.attack_ka : r.attack)}</div>
      <span class="layer">${esc(r.layer)}</span>
      <div class="detail">${esc(r.detail)}</div>
    </div>`).join("");
  }
  let lastLab = null;
  $("#runAttacks").addEventListener("click", async () => {
    const b = $("#runAttacks");
    b.disabled = true;
    try {
      const r = await api("/api/demo/run-attacks", {});
      lastLab = await pollRun(r.id, (run) => { lastLab = run; renderLab(run); });
      renderLab(lastLab);
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
  });

  // ---------- audit ----------
  let auditRows = [];
  async function loadAudit() {
    try { auditRows = await api("/api/audit"); renderAudit(); } catch (err) { toast(err.message, true); }
  }
  function renderAudit() {
    const q = $("#auditFilter").value.trim().toLowerCase();
    const rows = q ? auditRows.filter((e) => `${e.type} ${e.actor} ${e.summary}`.toLowerCase().includes(q)) : auditRows;
    $("#auditBody").innerHTML = rows.slice(0, 500).map((e) => {
      const col = ICON(e.type)[1];
      return `<tr><td class="mono">${e.seq}</td><td class="mono">${esc(new Date(e.ts).toLocaleString(lang === "ka" ? "ka-GE" : "en-GB"))}</td><td><span class="type-tag ${col === "blue" || col === "violet" ? "" : col}">${esc(e.type)}</span></td><td>${esc(e.actor)}</td><td>${esc(e.summary)}</td><td class="mono hash" title="${esc(e.hash)}">${esc(String(e.hash).slice(0, 12))}…</td></tr>`;
    }).join("");
  }
  $("#auditFilter").addEventListener("input", renderAudit);
  async function verifyChain() {
    try {
      const v = await api("/api/audit/verify");
      const el = $("#verifyResult");
      el.className = `verify ${v.ok ? "ok" : "bad"}`;
      el.textContent = v.ok ? `⛓ ${t("verified_ok")} (${v.length})` : `⚠ ${t("verified_bad")} #${v.broken_at}`;
      toast(el.textContent, !v.ok);
    } catch (err) { toast(err.message, true); }
  }
  $("#verifyChain").addEventListener("click", verifyChain);
  $("#chainBadge").addEventListener("click", () => { $$("#tabs button")[2].click(); verifyChain(); });

  api("/api/demo/latest/attacks").then((r) => { lastLab = r; renderLab(r); }).catch(() => {});
  const initial = location.hash.replace("#", "");
  if (["lab", "audit"].includes(initial)) $(`#tabs button[data-tab=${initial}]`).click();
  applyI18n();
  refresh();
  setInterval(refresh, 2000);
})();
