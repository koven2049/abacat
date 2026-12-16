const root = document.documentElement;
let language = /^zh\b/i.test(navigator.language) ? "zh-CN" : "en";
let theme;
try {
  const saved = localStorage.getItem("aiusage.language");
  if (saved === "zh-CN" || saved === "en") language = saved;
  theme = localStorage.getItem("aiusage.theme");
} catch {}
root.lang = language;
if (language === "en") {
  for (const element of document.querySelectorAll("[data-en]")) element.textContent = element.dataset.en;
}
root.dataset.theme = theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches)
  ? "dark" : "light";

function reconnect() {
  if (location.pathname === "/") location.reload();
  else location.replace("/");
}

document.getElementById("offline-retry").addEventListener("click", reconnect);
window.addEventListener("online", reconnect);
