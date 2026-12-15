"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const api = () => {
    const b = window.go && window.go.main && window.go.main.App;
    if (!b) throw new Error("后端未就绪");
    return b;
  };
  const state = { step: 1, checks: null, installed: false, registered: false, releasePageUrl: "" };

  function show(el, text, kind) {
    if (el.id === "toast") {
      $("toast-text").textContent = text;
    } else {
      el.textContent = text;
    }
    el.className = "alert" + (kind ? " " + kind : "");
  }
  function hide(el) { el.classList.add("hidden"); }
  function setRow(id, cls, text) {
    const li = $(id);
    li.className = cls;
    li.querySelector(".detail").textContent = text;
  }
  function goto(n, blocked) {
    state.step = n;
    for (let i = 1; i <= 4; i++) {
      $("step-" + i).classList.toggle("hidden", i !== n);
      const li = document.querySelector(`.stepper li[data-step="${i}"]`);
      li.className = i < n ? "done" : i === n ? (blocked ? "blocked" : "active") : "";
    }
    if (n === 2) renderPackage();
    if (n === 3) loadProviders();
    if (n === 4) loadPlan();
  }

  const nodeKind = {
    "t3-node": "T3 自带的 node.exe",
    "portable": "cloud-acp 便携包内的 node.exe",
    "t3-electron": "T3 程序本身（ELECTRON_RUN_AS_NODE=1）",
    "system": "系统 PATH 上的 node",
  };

  async function runChecks() {
    $("btn-next-1").disabled = true;
    $("btn-recheck").disabled = true;
    hide($("block-1"));
    for (const id of ["chk-t3", "chk-node", "chk-net"]) setRow(id, "pending", "检测中…");
    try {
      const r = await api().Checks();
      state.checks = r;
      $("ver").textContent = "v" + r.version;
      $("install-dir").textContent = r.installDir;
      setRow("chk-t3", r.t3.ok ? "ok" : "bad", r.t3.ok ? `${r.t3.settingsPath}（来源：${r.t3.source === "T3CODE_HOME" ? "T3CODE_HOME 环境变量" : "用户目录 .t3"}）` : r.t3.message);
      if (r.blocking === "t3") {
        setRow("chk-node", "pending", r.node.message || "等待 T3 Code 检测通过后再检测 Node。");
        setRow("chk-net", "pending", r.network.message || "等待 T3 Code 检测通过后再检测网络。");
        show($("block-1"), "已停在“环境检测”：" + r.t3.message, "error");
        goto(1, true);
        return;
      }
      if (r.node.ok) setRow("chk-node", "ok", `${nodeKind[r.node.kind] || r.node.kind}：${r.node.commandPath}`);
      else setRow("chk-node", "warn", "暂未找到 Node。下一步安装的便携包自带 Node 22。");
      const probes = (r.network.probes || []).map((p) => `${p.name} ${p.ok ? "可访问" : "不可访问"}`).join("，");
      setRow("chk-net", r.network.ok ? "ok" : (r.localZip || r.package.installed ? "warn" : "bad"), r.network.ok ? probes : r.network.message);
      if (r.blocking === "network") {
        show($("block-1"), "已停在“环境检测”：" + r.network.message, "error");
        goto(1, true);
      } else {
        $("btn-next-1").disabled = false;
        goto(1);
      }
    } finally {
      $("btn-recheck").disabled = false;
    }
  }

  function renderPackage() {
    const r = state.checks;
    const p = r.package;
    state.installed = p.installed;
    $("pkg-status").innerHTML = "";
    const line = document.createElement("div");
    line.textContent = p.installed
      ? `已安装 cloud-acp ${p.version || ""}：${p.scriptPath}`
      : r.localZip ? `将使用本程序旁边的压缩包：${r.localZip}` : "将从 GitHub Releases 下载 cloud-acp-windows-x86_64.zip 并校验 SHA-256。";
    $("pkg-status").appendChild(line);
    $("btn-install").textContent = p.installed ? "重新安装" : "安装便携包";
    $("btn-next-2").disabled = !p.installed;
  }

  async function install() {
    const btn = $("btn-install");
    btn.disabled = true;
    show($("msg-2"), "正在安装…");
    try {
      const r = await api().InstallPackage();
      if (r.ok) {
        state.checks.package = r.package;
        state.checks.node = r.node;
        show($("msg-2"), `${r.message}（来源：${r.source}）。T3 将用：${nodeKind[r.node.kind] || r.node.kind}`, "success");
        renderPackage();
      } else {
        show($("msg-2"), "已停在“安装文件”：" + r.message, "error");
        goto(2, true);
      }
    } finally { btn.disabled = false; }
  }

  async function loadProviders() {
    const list = await api().Providers();
    const box = $("providers");
    box.innerHTML = "";
    for (const p of list) {
      const card = document.createElement("div");
      card.className = "provider" + (p.enabled ? "" : " disabled");
      const b = document.createElement("b");
      b.textContent = p.name;
      const note = document.createElement("p");
      note.textContent = p.tested ? `${p.note}（${p.tested}）` : p.note;
      const btn = document.createElement("button");
      btn.textContent = p.enabled ? "登录" : "未配置";
      btn.disabled = !p.enabled;
      btn.dataset.provider = p.id;
      btn.addEventListener("click", () => login(p, btn));
      card.append(b, note, btn);
      box.appendChild(card);
    }
  }

  async function checkLoginStatus() {
    const btn = $("btn-check-login");
    btn.disabled = true;
    show($("msg-3"), "正在检测本机 CLI 登录状态…");
    try {
      const r = await api().CheckCLIStatus();
      const details = (r.vendors || []).map((v) => `${v.id}: ${v.ready ? "已就绪" : "未就绪"}`).join("；");
      show($("msg-3"), details ? `${r.message}\n${details}` : r.message, r.ok && (r.vendors || []).some((v) => v.ready) ? "success" : "warn");
    } catch (e) {
      show($("msg-3"), "检测登录状态失败：" + String(e), "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function login(p, btn) {
    btn.disabled = true;
    show($("msg-3"), `正在打开浏览器登录 ${p.name}…`);
    try {
      const r = await api().Login(p.id);
      show($("msg-3"), r.message, r.ok ? "success" : "error");
    } finally { btn.disabled = false; }
  }

  async function loadPlan() {
    hide($("conflict"));
    const p = await api().PlanRegistration();
    $("settings-path").textContent = p.settingsPath || "settings.json";
    $("plan-entry").textContent = p.entry ? JSON.stringify(p.entry, null, 2) : p.message;
    $("plan-node").textContent = p.node && p.node.ok ? `commandPath 来源：${nodeKind[p.node.kind]}。${p.node.reason}` : "";
    $("chk-register").disabled = !p.ok;
    if (!p.ok) show($("msg-4"), "暂时无法注册到 T3：" + p.message, "warn");
    else if (p.existing && p.same) show($("msg-4"), "T3 里已经有相同的 cloud-acp 条目。", "success");
    else hide($("msg-4"));
  }

  async function finish(overwrite) {
    hide($("conflict"));
    if (!$("chk-register").checked) {
      show($("msg-4"), "安装完成，未修改 T3 设置。可在 T3「本地 ACP 命令」里手动添加。", "success");
      return;
    }
    const r = await api().Register(!!overwrite);
    if (r.conflict) {
      $("conflict-existing").textContent = JSON.stringify(r.existing, null, 2);
      $("conflict").classList.remove("hidden");
      hide($("msg-4"));
      return;
    }
    const extra = r.backupPath ? `\n备份：${r.backupPath}` : "";
    show($("msg-4"), r.message + extra, r.ok ? "success" : "error");
  }

  async function checkUpdate() {
    const btn = $("btn-check-update");
    btn.disabled = true;
    $("update-status").textContent = "正在检查 GitHub Releases…";
    $("btn-apply-update").classList.add("hidden");
    $("btn-open-releases").classList.add("hidden");
    try {
      const r = await api().CheckUpdate();
      $("update-status").textContent = r.message;
      $("btn-apply-update").classList.toggle("hidden", !r.available);
      state.releasePageUrl = r.pageUrl || "";
      $("btn-open-releases").classList.toggle("hidden", !state.releasePageUrl || !!r.available);
    } catch (e) {
      $("update-status").textContent = "检查更新失败：" + String(e);
    } finally {
      btn.disabled = false;
    }
  }
  async function applyUpdate() {
    const btn = $("btn-apply-update");
    btn.disabled = true;
    $("update-status").textContent = "正在下载并校验 SHA-256…";
    try {
      const r = await api().ApplyUpdate();
      $("update-status").textContent = r.message;
      if (r.ok && state.checks) {
        state.checks.package = r.package || state.checks.package;
        state.checks.node = r.node || state.checks.node;
        $("btn-apply-update").classList.add("hidden");
        if (state.step === 4) await loadPlan();
      }
    } catch (e) {
      $("update-status").textContent = "更新失败：" + String(e);
    } finally {
      btn.disabled = false;
    }
  }

  async function uninstall() {
    const removeFiles = $("chk-remove-files").checked;
    const btn = $("btn-confirm-uninstall");
    btn.disabled = true;
    try {
      const r = await api().Unregister(removeFiles);
      $("dlg-uninstall").close();
      const t = $("toast");
      show(t, r.message + (r.backupPath ? `（备份：${r.backupPath}）` : ""), r.ok ? "success" : "error");
      if (r.ok) {
        $("chk-register").checked = false;
        if (removeFiles && state.checks && state.checks.package) {
          state.checks.package.installed = false;
        }
        if (state.step === 2) renderPackage();
        if (state.step === 4) await loadPlan();
      }
    } finally {
      btn.disabled = false;
    }
  }

  $("btn-recheck").onclick = runChecks;
  $("btn-next-1").onclick = () => goto(2);
  $("btn-back-2").onclick = () => goto(1);
  $("btn-install").onclick = install;
  $("btn-next-2").onclick = () => goto(3);
  $("btn-back-3").onclick = () => goto(2);
  $("btn-check-login").onclick = checkLoginStatus;
  $("btn-next-3").onclick = () => goto(4);
  $("btn-back-4").onclick = () => goto(3);
  $("btn-finish").onclick = () => finish(false);
  $("btn-overwrite").onclick = () => finish(true);
  $("btn-keep").onclick = () => { hide($("conflict")); show($("msg-4"), "已保留原条目，未修改 T3 设置。", "success"); };
  $("btn-check-update").onclick = checkUpdate;
  $("btn-apply-update").onclick = applyUpdate;
  $("btn-open-releases").onclick = () => { if (state.releasePageUrl) api().OpenURL(state.releasePageUrl); };
  $("btn-uninstall").onclick = () => $("dlg-uninstall").showModal();
  $("btn-cancel-uninstall").onclick = () => $("dlg-uninstall").close();
  $("btn-confirm-uninstall").onclick = uninstall;
  $("btn-close-toast").onclick = () => hide($("toast"));

  function start() {
    runChecks().catch((e) => show($("block-1"), String(e), "error"));
  }
  if (window.go && window.go.main) start();
  else window.addEventListener("load", () => setTimeout(start, 0));
})();
