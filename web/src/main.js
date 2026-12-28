import { chinese, locale, t } from "./shared/i18n.js";
import { createApp } from "vue";
import App from "./App.vue";
import { loadDiagnostics } from "./diagnostics/index.js";
import "./style.css";

document.documentElement.lang = locale;
document.querySelector(".boot").setAttribute("aria-label", t("正在加载"));
for (const meta of document.querySelectorAll('meta[name="application-name"], meta[name="apple-mobile-web-app-title"]')) {
  meta.content = t("电话");
}
document.querySelector('link[rel="manifest"]').href = chinese ? "/manifest.webmanifest" : "/manifest.en.webmanifest";

if (["/diagnose", "/diagnose/"].includes(location.pathname)) history.replaceState(null, "", "/debug");
const diagnostic = ["/debug", "/debug/"].includes(location.pathname);
const styles = [...document.querySelectorAll('link[rel="preload"][as="style"]')];
const ready = styles.map(link => new Promise((resolve, reject) => {
  link.onload = resolve;
  link.onerror = reject;
  link.rel = "stylesheet";
}));
Promise.all([diagnostic ? loadDiagnostics() : App, ...ready]).then(([root]) => {
  createApp(root, diagnostic ? { standalone: true } : null).component("TestCall", App).mount("#app");
}, () => {
  document.querySelector(".boot").textContent = t("加载失败，请刷新重试");
});
