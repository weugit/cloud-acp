// Browser-side stand-in for the Wails bindings (window.go.main.App) used by ui-flow.mjs.
// window.__scenario selects the case; window.__calls records every call for assertions.
(() => {
  const scenario = window.__scenario || "happy";
  const calls = (window.__calls = []);
  const settingsPath = "C:\\Users\\tester\\.t3\\userdata\\settings.json";
  const installDir = "C:\\Users\\tester\\AppData\\Local\\cloud-acp";
  const providers = { acpRegistry_cloud_acp: { driver: "acpRegistry" }, acpRegistry_cloud_acp_zero_dep: { driver: "acpRegistry" } };
  if (scenario === "happy") providers.acpRegistry_cloud_acp_local = { driver: "acpRegistry", displayName: "old cloud-acp", config: { commandPath: "D:\\old\\node.exe" } };
  window.__providers = providers;
  let installed = false;
  const entry = {
    driver: "acpRegistry", displayName: "cloud-acp", enabled: true,
    config: { source: "local", commandPath: installDir + "\\node.exe", commandArgs: [installDir + "\\dist\\src\\cli.js", "--vendor", "smart-router"] },
  };
  const node = () => installed
    ? { ok: true, kind: "portable", commandPath: installDir + "\\node.exe", reason: "T3 没有自带独立的 node.exe，改用 cloud-acp 便携包内的 Node 22（已在 T3 自检中跑通）。" }
    : { ok: false, message: "没有找到可用的 Node" };
  const pkgInfo = () => ({ installed, dir: installDir, version: installed ? "0.1.1" : "", scriptPath: installDir + "\\dist\\src\\cli.js", ours: installed });
  const delay = (v) => new Promise((r) => setTimeout(() => r(v), 30));
  const rec = (name, args, v) => { calls.push({ name, args }); return delay(v); };
  window.go = { main: { App: {
    Checks: () => rec("Checks", [], scenario === "missing-t3"
      ? { version: "0.1.1", installDir, t3: { ok: false, settingsPath, source: "home", message: "没有找到 T3（缺少 " + settingsPath + "）。请先安装并启动一次 T3 Code，再重新检测。" },
          node: node(), network: { ok: true, probes: [{ name: "api.github.com", ok: true }, { name: "github.com", ok: true }] }, package: pkgInfo(), localZip: "", blocking: "t3" }
      : { version: "0.1.1", installDir, t3: { ok: true, settingsPath, source: "home", message: "已找到 T3 设置文件。" },
          node: node(), network: { ok: true, probes: [{ name: "api.github.com", ok: true }, { name: "github.com", ok: true }] }, package: pkgInfo(), localZip: "", blocking: "" }),
    InstallPackage: () => { installed = true; return rec("InstallPackage", [], { ok: true, source: "GitHub Releases", package: pkgInfo(), node: node(), message: "已安装到 " + installDir }); },
    Providers: () => rec("Providers", [], [
      { id: "kiro-cloud", name: "Kiro（Google / GitHub 登录）", kind: "cloud-acp-cli", enabled: true, note: "由 cloud-acp 登录中心调用 Kiro 官方 CLI 打开浏览器授权。", tested: "已接线" },
      { id: "antigravity-cloud", name: "Antigravity（Google 登录）", kind: "cloud-acp-cli", enabled: true, note: "ACP 浏览器授权。", tested: "已接线，未实测" },
      { id: "codex-cloud", name: "Codex Cloud（ChatGPT 登录）", kind: "cloud-acp-cli", enabled: true, note: "codex login。", tested: "已接线，未实测" },
      { id: "github", name: "GitHub OAuth（PKCE）", kind: "oauth-pkce", enabled: false, note: "尚未配置 OAuth client id，暂不可用。", tested: "仅模拟测试" },
      { id: "google", name: "Google OAuth（PKCE）", kind: "oauth-pkce", enabled: false, note: "尚未配置 OAuth client id，暂不可用。", tested: "仅模拟测试" },
    ]),
    Login: (id) => rec("Login", [id], { ok: true, kind: "cloud-acp-cli", message: "已在浏览器打开 cloud-acp 登录中心（kiro-cli login）。完成授权后可点击“检测登录状态”或直接继续。" }),
    CheckCLIStatus: () => rec("CheckCLIStatus", [], { ok: true, vendors: [{ id: "kiro-cloud", ready: true, details: "ok" }, { id: "antigravity-cloud", ready: false, details: "miss" }, { id: "codex-cloud", ready: false, details: "miss" }], message: "已就绪后端：kiro-cloud" }),
    PlanRegistration: () => rec("PlanRegistration", [], { ok: installed, settingsPath, entryId: "acpRegistry_cloud_acp_local", entry, existing: providers.acpRegistry_cloud_acp_local, same: JSON.stringify(providers.acpRegistry_cloud_acp_local) === JSON.stringify(entry), node: node(), message: installed ? "" : "还没有安装 cloud-acp 便携包" }),
    Register: (overwrite) => {
      const ex = providers.acpRegistry_cloud_acp_local;
      if (ex && JSON.stringify(ex) !== JSON.stringify(entry) && !overwrite) {
        return rec("Register", [overwrite], { ok: false, conflict: true, existing: ex, settingsPath, message: "conflict" });
      }
      providers.acpRegistry_cloud_acp_local = entry;
      return rec("Register", [overwrite], { ok: true, action: ex ? "replaced" : "inserted", backupPath: settingsPath + ".bak-cloud-acp-20261207-080000", settingsPath, message: "已写入 T3（" + (ex ? "replaced" : "inserted") + "），T3 会自动重新加载设置。" });
    },
    Unregister: (removeFiles) => {
      const had = !!providers.acpRegistry_cloud_acp_local;
      delete providers.acpRegistry_cloud_acp_local;
      if (removeFiles) installed = false;
      return rec("Unregister", [removeFiles], { ok: true, action: had ? "removed" : "absent", backupPath: had ? settingsPath + ".bak-cloud-acp-20261207-080100" : "", settingsPath,
        message: (had ? "已从 T3 删除 acpRegistry_cloud_acp_local。" : "T3 中没有本程序的条目。") + (removeFiles ? " 已删除 " + installDir + "。" : "") });
    },
    CheckUpdate: () => rec("CheckUpdate", [], scenario === "fresh"
      ? { current: "0.1.1", latest: "", available: false, noRelease: true, pageUrl: "https://github.com/weugit/cloud-acp/releases", message: "GitHub 仓库（weugit/cloud-acp）当前尚未发布正式版本，暂无需更新。" }
      : { current: "0.1.1", latest: "0.2.0", available: true, message: "发现新版本 v0.2.0（当前 0.1.1）。" }),
    ApplyUpdate: () => rec("ApplyUpdate", [], { ok: true, message: "已安装到 " + installDir }),
    OpenURL: (u) => rec("OpenURL", [u], undefined),
  } } };
})();
