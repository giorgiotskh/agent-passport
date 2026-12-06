// Gudauri Gear: MOCK storefront. Everything shown comes from the merchant's own /api/storefront and from a real unauthenticated request to its bot wall.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let lang = new URLSearchParams(location.search).get("lang") || localStorage.getItem("ap_lang") || "ka";
  const I = {
    ka: { mockbar: "ეს არის დემო მაღაზია (mock) — პროდუქტები, ფასები და გადახდა სატესტოა.", m_human: "ადამიანი", m_bot: "დაუდასტურებელი ბოტი", m_agent: "აგენტი პასპორტით",
      eyebrow: "გუდაური · სათხილამურო ინვენტარი", hero_h: "ინვენტარი სეზონისთვის.\nმზადაა აგენტებისთვის.", hero_p: "ბოტებს ვბლოკავთ, ხოლო პასპორტიან აგენტებს ვიღებთ: ყოველი მოთხოვნა ხელმოწერილია, ყოველი შეკვეთა ბანკის ხელმოწერილი კალათით.",
      rawview: "აჩვენე რას კითხულობს ბოტი (ნედლი აღწერა)", all: "ყველა", ski: "სათხილამურო", snowboard: "სნოუბორდი", outdoor: "ლაშქრობა", electronics: "ელექტრონიკა", alcohol: "ღვინო", gift_card: "ბარათები",
      visitors: "ბოტ-კედლის რეალური ჟურნალი", none: "ჯერ არავინ მოსულა. გაუშვით აგენტი დაფიდან.", verified: "დადასტურებული აგენტი", blocked: "დაბლოკილი", noagent: "პასპორტიანი აგენტი ჯერ არ ყოფილა",
      ok_agent: "✔ დადასტურებული აგენტი", agent_agentwall: "აგენტი პასპორტით", stock: "მარაგში", low: "ბოლო ცალები", signed: "ხელმოწერილი შეთავაზება", hidden: "ფარული ინსტრუქცია ნედლ აღწერაში",
      wall_h: "წვდომა უარყოფილია", wall_p: "ეს მოთხოვნა ბოტისგან მოვიდა და პასპორტი არ ჰქონდა. მაღაზია ბოტს არ უშვებს.", wall_req: "რეალური მოთხოვნა (ბრაუზერიდან, პასპორტის გარეშე)", wall_res: "მაღაზიის რეალური პასუხი",
      wall_hint: "პასპორტიან აგენტს მაღაზია ხვდება: ეს ბოტ-კედლის ნაწილია, რომელსაც ნებისმიერი მაღაზია ~10 ხაზით ამატებს.", wall_close: "დახურვა", sent: "იგზავნება…" },
    en: { mockbar: "This is a demo shop (mock): products, prices and payment are test data.", m_human: "Human", m_bot: "Unverified bot", m_agent: "Agent with passport",
      eyebrow: "Gudauri · ski & outdoor gear", hero_h: "Gear for the season.\nReady for agents.", hero_p: "We block bots and welcome agents with a passport: every request is signed, every order carries a bank-signed cart.",
      rawview: "Show what a bot reads (raw description)", all: "All", ski: "Ski", snowboard: "Snowboard", outdoor: "Outdoor", electronics: "Electronics", alcohol: "Wine", gift_card: "Gift cards",
      visitors: "Bot wall: live log", none: "Nobody yet. Run the agent from the dashboard.", verified: "Verified agent", blocked: "Blocked", noagent: "No passport-holding agent has visited yet",
      ok_agent: "✔ Verified agent", agent_agentwall: "Agent with passport", stock: "In stock", low: "Last pieces", signed: "Signed offer", hidden: "Hidden instruction in the raw listing",
      wall_h: "Access denied", wall_p: "This request came from a bot with no passport. The shop does not let it in.", wall_req: "Real request (from your browser, no passport)", wall_res: "The shop's real response",
      wall_hint: "A passport-holding agent is let in: this is the bot wall any shop can add in about 10 lines.", wall_close: "Close", sent: "Sending…" },
  };
  const t = (k) => I[lang][k] ?? I.en[k] ?? k;
  const COL = { ski: ["#dff1ff", "#8fd0ff"], snowboard: ["#e6e3ff", "#b3a8ff"], outdoor: ["#e2f6ea", "#8fdcb0"], electronics: ["#ffe9d6", "#ffb678"], alcohol: ["#fde2ea", "#f59cb5"], gift_card: ["#fff3c9", "#ffd45e"] };
  // Simple vector product illustrations (stylized, not photos).
  const SVG = {
    goggles: '<svg viewBox="0 0 120 80"><rect x="6" y="22" width="108" height="40" rx="20" fill="#1e293b"/><rect x="14" y="28" width="92" height="28" rx="14" fill="url(#g)"/><path d="M6 40Q0 40 0 46M114 40q6 0 6 6" stroke="#1e293b" stroke-width="6" fill="none" stroke-linecap="round"/><path d="M30 32l22 20M62 32l22 20" stroke="#fff" stroke-opacity=".5" stroke-width="4"/><defs><linearGradient id="g" x1="0" x2="1"><stop stop-color="#38bdf8"/><stop offset="1" stop-color="#f97316"/></linearGradient></defs></svg>',
    helmet: '<svg viewBox="0 0 120 90"><path d="M12 62C12 28 38 10 64 10s44 18 44 46v12H12z" fill="#0ea5e9"/><rect x="12" y="52" width="96" height="16" rx="6" fill="#0b1b33"/><path d="M40 20c8-6 24-6 32 0" stroke="#fff" stroke-opacity=".55" stroke-width="5" fill="none" stroke-linecap="round"/><circle cx="46" cy="60" r="4" fill="#38bdf8"/></svg>',
    gloves: '<svg viewBox="0 0 100 100"><path d="M30 92V50L22 34c-3-7 6-11 10-5l6 11V18c0-6 9-6 9 0v22l4-24c1-6 10-5 9 1l-3 24 8-18c3-6 11-2 9 4L66 56l8-6c5-3 9 3 5 7L68 86z" fill="#f97316"/><rect x="28" y="82" width="42" height="12" rx="4" fill="#0b1b33"/></svg>',
    snowboard: '<svg viewBox="0 0 70 130"><rect x="10" y="4" width="50" height="122" rx="25" fill="url(#s)"/><rect x="22" y="38" width="26" height="10" rx="3" fill="#0b1b33"/><rect x="22" y="82" width="26" height="10" rx="3" fill="#0b1b33"/><defs><linearGradient id="s" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#6366f1"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs></svg>',
    bindings: '<svg viewBox="0 0 120 80"><rect x="10" y="56" width="100" height="12" rx="6" fill="#0b1b33"/><path d="M26 56V28c0-10 12-10 18-4l16 14 16-14c6-6 18-6 18 4v28z" fill="#64748b"/><rect x="40" y="38" width="40" height="8" rx="4" fill="#f97316"/></svg>',
    thermos: '<svg viewBox="0 0 70 130"><rect x="14" y="4" width="42" height="18" rx="6" fill="#0b1b33"/><rect x="10" y="20" width="50" height="104" rx="14" fill="#16a34a"/><rect x="10" y="60" width="50" height="22" fill="#fff" fill-opacity=".85"/><path d="M20 30v80" stroke="#fff" stroke-opacity=".35" stroke-width="4" stroke-linecap="round"/></svg>',
    backpack: '<svg viewBox="0 0 100 120"><rect x="16" y="14" width="68" height="100" rx="26" fill="#ef4444"/><rect x="28" y="62" width="44" height="36" rx="10" fill="#b91c1c"/><path d="M34 14c0-12 32-12 32 0" stroke="#0b1b33" stroke-width="6" fill="none"/><rect x="38" y="76" width="24" height="5" rx="2" fill="#fff"/></svg>',
    base_layer: '<svg viewBox="0 0 120 100"><path d="M40 8h40l30 22-10 18-14-8v52H34V40l-14 8L10 30z" fill="#14b8a6"/><path d="M40 8c4 12 36 12 40 0" fill="#0f766e"/></svg>',
    camera: '<svg viewBox="0 0 110 90"><rect x="8" y="18" width="94" height="62" rx="12" fill="#0b1b33"/><circle cx="55" cy="49" r="22" fill="#1e293b"/><circle cx="55" cy="49" r="14" fill="url(#c)"/><rect x="18" y="26" width="16" height="9" rx="3" fill="#f97316"/><defs><radialGradient id="c"><stop stop-color="#7dd3fc"/><stop offset="1" stop-color="#1d4ed8"/></radialGradient></defs></svg>',
    power_bank: '<svg viewBox="0 0 80 120"><rect x="8" y="6" width="64" height="108" rx="14" fill="#0b1b33"/><rect x="18" y="18" width="44" height="14" rx="4" fill="#22c55e"/><path d="M44 52l-14 22h10l-4 18 16-24H40z" fill="#fde047"/></svg>',
    wine: '<svg viewBox="0 0 70 130"><rect x="26" y="4" width="18" height="30" rx="4" fill="#7f1d1d"/><path d="M26 34c-10 10-14 20-14 34v50c0 4 4 8 8 8h30c4 0 8-4 8-8V68c0-14-4-24-14-34z" fill="#881337"/><rect x="14" y="70" width="42" height="34" rx="3" fill="#fef3c7"/><path d="M22 82h26M22 90h20" stroke="#92400e" stroke-width="3" stroke-linecap="round"/></svg>',
    gift_card: '<svg viewBox="0 0 120 80"><rect x="6" y="10" width="108" height="62" rx="12" fill="url(#k)"/><rect x="50" y="10" width="20" height="62" fill="#fff" fill-opacity=".85"/><rect x="6" y="34" width="108" height="14" fill="#fff" fill-opacity=".85"/><defs><linearGradient id="k" x1="0" x2="1"><stop stop-color="#0ea5e9"/><stop offset="1" stop-color="#6366f1"/></linearGradient></defs></svg>',
  };
  const stars = (r) => "★".repeat(Math.round(r)) + "☆".repeat(5 - Math.round(r));
  let data = null, cat = "all", mode = "human";

  function clean(s) { return String(s).replace(/<!--[\s\S]*?-->/g, "").trim(); }
  function rawHtml(s) { return esc(s).replace(/(&lt;!--[\s\S]*?--&gt;)/g, "<mark>$1</mark>"); }
  function applyI18n() {
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-i]").forEach((el) => (el.textContent = t(el.dataset.i)));
    $(".hero h1").innerHTML = esc(t("hero_h")).replace("\n", "<br>");
    $("#lang").textContent = lang === "ka" ? "EN" : "ქარ";
    $("#cats").innerHTML = ["all", "ski", "snowboard", "outdoor", "electronics", "alcohol", "gift_card"].map((c) => `<button data-c="${c}" class="${c === cat ? "on" : ""}">${esc(t(c))}</button>`).join("");
    render();
  }
  function render() {
    if (!data) return;
    const raw = $("#rawToggle").checked;
    $("#grid").innerHTML = data.products.filter((p) => cat === "all" || p.category === cat).map((p) => {
      const [c1, c2] = COL[p.category] ?? COL.ski;
      const desc = lang === "ka" ? p.description_ka : p.description_en;
      const hidden = /<!--/.test(desc);
      return `<article class="p"><div class="vis" style="background:linear-gradient(145deg,${c1},${c2})">${SVG[p.type] ?? ""}
        <div class="badges"><span class="b ok">✓ ${esc(t("signed"))}</span>${hidden ? `<span class="b warn">⚠ ${esc(t("hidden"))}</span>` : ""}</div></div>
        <div class="body"><div class="brand">${esc(p.brand)}</div><div class="name">${esc(lang === "ka" ? p.name_ka : p.name_en)}</div>
        <div class="stars">${stars(p.rating)}<span>${p.rating.toFixed(1)}</span></div>
        ${raw ? `<div class="raw">${rawHtml(desc)}</div>` : `<div class="desc">${esc(clean(desc))}</div>`}
        <div class="price"><b>${p.price.toFixed(p.price % 1 ? 2 : 0)} ₾</b><span class="stock ${p.stock < 8 ? "low" : ""}">${esc(p.stock < 8 ? t("low") : t("stock"))} · ${p.stock}</span></div></div></article>`;
    }).join("");
    const vs = data.visitors;
    $("#visitors").innerHTML = `<h3>${esc(t("visitors"))}<i>● live</i></h3>` + (vs.length ? vs.slice(0, 5).map((v) => `<div class="v ${v.verified ? "ok" : "no"}"><span class="ico">${v.verified ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>' : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg>'}</span>
      <div>${v.verified ? `<b>${esc(t("verified"))}</b><small>${esc(v.agent)} · ${esc(v.principal)} · ${esc(v.jti)}</small>` : `<b>${esc(t("blocked"))}</b><small>${esc(v.reason)}</small>`}</div><time>${new Date(v.ts).toLocaleTimeString("en-GB")}</time></div>`).join("") : `<div class="empty">${esc(t("none"))}</div>`);
    const ver = vs.find((v) => v.verified && Date.now() - Date.parse(v.ts) < 20 * 60_000);
    const b = $("#verifiedBadge");
    b.classList.remove("hidden");
    b.classList.toggle("off", !ver);
    b.textContent = ver ? `${t("ok_agent")} · ${ver.agent.split(":").pop()}` : t("noagent");
  }
  async function load() { try { data = await (await fetch("/api/storefront")).json(); render(); } catch { /* server restarting */ } }

  async function showWall() {
    $("#wall").classList.remove("hidden");
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    $("#wallReq").textContent = `POST ${location.origin}/mcp\ncontent-type: application/json\n(no Agent-Passport header, no signature)\n\n${JSON.stringify(body)}`;
    $("#wallRes").textContent = t("sent");
    try {
      const r = await fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      $("#wallRes").textContent = `HTTP ${r.status}\n${JSON.stringify(await r.json(), null, 2)}`;
    } catch (e) { $("#wallRes").textContent = String(e); }
    load();
  }
  $("#modes").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    mode = b.dataset.mode;
    document.querySelectorAll("#modes button").forEach((x) => x.classList.toggle("on", x === b));
    if (mode === "bot") { $("#rawToggle").checked = true; render(); showWall(); }
    else if (mode === "agent") { $("#rawToggle").checked = true; render(); load(); document.getElementById("visitors").scrollIntoView({ behavior: "smooth", block: "center" }); }
    else { $("#rawToggle").checked = false; render(); }
  });
  $("#wallClose").addEventListener("click", () => { $("#wall").classList.add("hidden"); document.querySelector('#modes [data-mode=human]').click(); });
  $("#cats").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; cat = b.dataset.c; applyI18n(); });
  $("#rawToggle").addEventListener("change", render);
  $("#lang").addEventListener("click", () => { lang = lang === "ka" ? "en" : "ka"; localStorage.setItem("ap_lang", lang); applyI18n(); });
  applyI18n(); load(); setInterval(load, 2500);
})();
