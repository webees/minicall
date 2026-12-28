import { defineAsyncComponent, h } from "vue";
import { t } from "../shared/i18n.js";

export const loadDiagnostics = () => import("./Diagnostics.vue").then(module => module.default);

export default defineAsyncComponent({
  loader: loadDiagnostics,
  loadingComponent: () => h("p", { role: "status" }, t("正在加载")),
  errorComponent: () => h("p", { role: "alert" }, t("加载失败，请刷新重试"))
});
