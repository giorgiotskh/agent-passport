(() => {
  const root = document.documentElement;
  const q = new URLSearchParams(location.search).get("lang");
  let lang = q === "en" || q === "ka" ? q : localStorage.getItem("ap_site_lang") || "ka";
  const btn = document.getElementById("lang");
  const apply = () => {
    root.dataset.lang = lang;
    root.lang = lang;
    btn.textContent = lang === "ka" ? "EN" : "ქარ";
    if (root.dataset.titleKa) { document.title = lang === "ka" ? root.dataset.titleKa : root.dataset.titleEn; return; }
    document.title = lang === "ka" ? "Agent Passport · AI აგენტების ნდობის ფენა საქართველოსთვის" : "Agent Passport · Trust layer for AI agents in Georgia";
  };
  btn.addEventListener("click", () => { lang = lang === "ka" ? "en" : "ka"; localStorage.setItem("ap_site_lang", lang); apply(); });
  apply();
})();
