import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { isManagedCredentialKey, loadCredentialsSync, maskSecret, saveCredentials } from "../core/credentials.js";
import { SessionLedger } from "../core/ledger.js";
import { runCommand } from "../core/subprocess.js";
import type { VendorId } from "../core/types.js";
import { ALL_VENDOR_IDS, createAllVendors } from "../vendors/index.js";

const GITHUB_RELEASE_TGZ =
  "https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz";

interface OAuthAction {
  vendor: VendorId;
  label: string;
  command: string;
  args: string[];
}

const CLI_OAUTH_ACTIONS: Record<string, OAuthAction> = {
  "codex-cloud": {
    vendor: "codex-cloud",
    label: "浏览器登录 OpenAI Codex CLI",
    command: process.env.CODEX_CLI_BIN || "codex",
    args: ["login"],
  },
  "kiro-cloud": {
    vendor: "kiro-cloud",
    label: "浏览器登录 AWS Kiro CLI",
    command: process.env.KIRO_CLI_BIN || "kiro-cli",
    args: ["login"],
  },
  "antigravity-cloud": {
    vendor: "antigravity-cloud",
    label: "浏览器登录 Google Antigravity CLI",
    command: process.env.AGY_CLI_BIN || "agy",
    args: ["login"],
  },
};

export function openInBrowser(url: string): void {
  const manualHint = () => process.stderr.write("无法自动打开浏览器。请重新运行 cloud-acp setup --no-browser 获取手动打开链接。\n");
  try {
    const options = { detached: true, stdio: "ignore" } as const;
    const child = process.platform === "win32"
      ? spawn("cmd", ["/c", "start", "", url], options)
      : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], options);
    child.once("error", manualHint);
    child.once("exit", (code) => { if (code !== 0) manualHint(); });
    child.unref();
  } catch {
    manualHint();
  }
}

export interface SetupServerOptions {
  focusVendor?: string;
  port?: number;
  openBrowser?: boolean;
}

export async function startSetupServer(options: Pick<SetupServerOptions, "focusVendor" | "port"> = {}) {
  const ledger = new SessionLedger();
  const focusVendor = ALL_VENDOR_IDS.find((id) => id === options.focusVendor) ?? "smart-router";
  const token = randomBytes(32);

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const addr = server.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;
    const { host, origin } = req.headers;
    if ((host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) ||
        (origin !== undefined && origin !== `http://${host}`)) {
      res.writeHead(403).end();
      return;
    }

    const pathname = req.url?.split("?", 1)[0];
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" });
      res.end(renderSetupHtml(focusVendor));
      return;
    }

    const provided = req.headers["x-cloud-acp-setup-token"];
    if (typeof provided !== "string" || !/^[0-9a-f]{64}$/.test(provided) ||
        !timingSafeEqual(token, Buffer.from(provided, "hex"))) {
      res.writeHead(401).end();
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      const vendors = createAllVendors(ledger);
      const saved = loadCredentialsSync();
      const statuses: Array<{ id: string; name: string; ok: boolean; details: string }> = [];
      for (const [id, adapter] of vendors.entries()) {
        const h = await adapter.healthCheck();
        statuses.push({ id, name: adapter.displayName, ok: h.ok, details: h.details });
      }
      const masked: Record<string, string> = {};
      for (const [k, v] of Object.entries(saved)) {
        masked[k] = /KEY|PASS|SECRET|TOKEN/i.test(k) ? maskSecret(v) : v;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ statuses, saved: masked, releaseUrl: GITHUB_RELEASE_TGZ }));
      return;
    }

    if (req.method === "POST" && pathname === "/api/save") {
      const body = await readJsonBody(req);
      if (!body) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Expected a JSON object." }));
        return;
      }
      const patch: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(body)) {
        if (!isManagedCredentialKey(k) || (typeof v !== "string" && v !== null)) {
          res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Unsupported credential field or value." }));
          return;
        }
        // Ignore masked placeholders untouched by user.
        if (typeof v === "string" && v.includes("••••")) continue;
        patch[k] = v;
      }
      try {
        await saveCredentials(patch);
      } catch {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Could not save credentials." }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && pathname === "/api/cli-login") {
      const body = await readJsonBody(req);
      const vendor = String(body?.vendor || "");
      const action = CLI_OAUTH_ACTIONS[vendor];
      if (!action) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: `Unsupported CLI login vendor: ${vendor}` }));
        return;
      }
      try {
        const result = await runCommand(action.command, action.args, {
          shell: process.platform === "win32" && !action.command.toLowerCase().endsWith(".exe"),
          timeoutMs: 180000,
        });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: result.code === 0,
            code: result.code,
            output: `${result.stdout}\n${result.stderr}`.trim(),
          })
        );
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: false,
            error: `无法启动 ${action.command}，请确认已安装对应 CLI：${String(err)}`,
          })
        );
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/done") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => resolveDone(), 150);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/#token=${token.toString("hex")}`,
    done: donePromise,
    finish: resolveDone,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    }),
  };
}

/** Launches the local setup UI for `cloud-acp setup` and the T3 Code Sign in action. */
export async function runVisualSetupServer(options: SetupServerOptions = {}): Promise<void> {
  const setup = await startSetupServer(options);
  process.stdout.write("\nCloud ACP 可视化登录与配置面板已启动。完成后点击页面右上角“完成登录”即可返回 T3 Code。\n");

  if (options.openBrowser === false) {
    process.stdout.write(`请在本机浏览器打开此一次启动有效的链接：\n  ${setup.url}\n`);
  } else {
    openInBrowser(setup.url);
  }

  process.once("SIGINT", setup.finish);
  process.once("SIGTERM", setup.finish);
  try {
    await setup.done;
  } finally {
    process.removeListener("SIGINT", setup.finish);
    process.removeListener("SIGTERM", setup.finish);
    await setup.close();
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function renderSetupHtml(focusVendor: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Cloud ACP 可视化登录与配置中心</title>
<style>
  :root { --bg:#0b1020; --card:#131a2e; --border:#243050; --text:#e8eefc; --muted:#93a4c8; --accent:#4f8cff; --ok:#22c55e; --warn:#f59e0b; }
  * { box-sizing:border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  body { margin:0; background:var(--bg); color:var(--text); padding:28px 20px 64px; }
  .wrap { max-width:980px; margin:0 auto; }
  header { display:flex; justify-content:space-between; align-items:center; gap:16px; flex-wrap:wrap; margin-bottom:24px; }
  h1 { margin:0; font-size:24px; }
  .sub { color:var(--muted); font-size:14px; margin-top:4px; }
  .btn { border:none; border-radius:10px; padding:10px 16px; font-weight:600; cursor:pointer; font-size:14px; transition:opacity .15s; text-decoration:none; display:inline-flex; align-items:center; gap:6px; }
  .btn:hover { opacity:.9; }
  .btn-primary { background:var(--accent); color:#fff; }
  .btn-ok { background:var(--ok); color:#04130a; }
  .btn-ghost { background:#1c2642; color:var(--text); border:1px solid var(--border); }
  .grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(430px, 1fr)); gap:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; }
  .card.focus { border-color:var(--accent); box-shadow:0 0 0 1px var(--accent); }
  .row { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px; }
  .title { font-weight:700; font-size:16px; }
  .badge { font-size:12px; padding:3px 9px; border-radius:999px; font-weight:600; }
  .badge.ok { background:rgba(34,197,94,.16); color:#4ade80; }
  .badge.miss { background:rgba(245,158,11,.15); color:#fbbf24; }
  .desc { color:var(--muted); font-size:13px; margin:0 0 12px; line-height:1.5; }
  label { display:block; font-size:12px; color:var(--muted); margin:8px 0 4px; }
  input { width:100%; background:#0c1326; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:9px 11px; font-size:13px; }
  .actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
  pre { background:#080d1a; border:1px solid var(--border); border-radius:10px; padding:12px; overflow:auto; font-size:12px; color:#c8d6f6; }
  .toast { position:fixed; bottom:20px; right:20px; background:#192442; border:1px solid var(--accent); padding:10px 16px; border-radius:10px; display:none; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Cloud ACP 可视化登录中心</h1>
      <div class="sub">所有凭据安全保存在本地 <code>~/.cloud-acp/credentials.json</code>，一次登录即可在 T3 Code / DSH / Orca / OpenHands / Zed 通用</div>
    </div>
    <div style="display:flex;gap:10px;">
      <button class="btn btn-ghost" onclick="refresh()">刷新状态</button>
      <button class="btn btn-ok" onclick="finishSetup()">完成登录并返回 T3 Code</button>
    </div>
  </header>

  <div class="card" style="margin-bottom:18px;">
    <div class="row"><div class="title">T3 Code 一条链接免解压安装参数（复制即用）</div></div>
    <p class="desc">在 T3 Code 打开 <b>Settings → Providers → Add provider → Show more → Local ACP command</b>，Executable 填 <code>npx</code>，Arguments 每行填一条：</p>
    <pre id="t3snippet">-y
${GITHUB_RELEASE_TGZ}
--vendor
${focusVendor}</pre>
  </div>

  <div class="grid">
    <div class="card ${focusVendor === "cursor-cloud" ? "focus" : ""}" data-vendor="cursor-cloud">
      <div class="row"><div class="title">1. Cursor / Grok Build Cloud</div><span class="badge miss" id="badge-cursor-cloud">检测中</span></div>
      <p class="desc">点击下方按钮跳转 Cursor 官方后台生成 API Key 后粘贴保存。</p>
      <label>CURSOR_API_KEY</label><input id="CURSOR_API_KEY" type="password" placeholder="key_..." />
      <label>默认模型（可选，默认 auto）</label><input id="CURSOR_CLOUD_DEFAULT_MODEL" placeholder="auto / grok-4.7 / claude-opus-4.6" />
      <div class="actions">
        <a class="btn btn-ghost" href="https://cursor.com/settings" target="_blank">打开 Cursor 登录/密钥页 ↗</a>
        <button class="btn btn-primary" onclick="saveKeys(['CURSOR_API_KEY','CURSOR_CLOUD_DEFAULT_MODEL'])">保存并校验</button>
      </div>
    </div>

    <div class="card ${focusVendor === "gemini-web" ? "focus" : ""}" data-vendor="gemini-web">
      <div class="row"><div class="title">2. Gemini 网页版（邮件触发 + T3 MCP 合规桥）</div><span class="badge miss" id="badge-gemini-web">检测中</span></div>
      <p class="desc">100% 走官方邮件计划任务，不抓 Cookie、零封号风险。点击按钮去 Google 账号生成一个 16 位 Gmail 应用专用密码即可。</p>
      <label>Gmail 邮箱地址 (GEMINI_WEB_SMTP_USER)</label><input id="GEMINI_WEB_SMTP_USER" placeholder="you@gmail.com" />
      <label>Gmail 16 位应用专用密码 (GEMINI_WEB_SMTP_PASS)</label><input id="GEMINI_WEB_SMTP_PASS" type="password" placeholder="xxxx xxxx xxxx xxxx" />
      <label>接收触发邮件的 Gmail（默认同上）</label><input id="GEMINI_WEB_TO_EMAIL" placeholder="you@gmail.com" />
      <div class="actions">
        <a class="btn btn-ghost" href="https://myaccount.google.com/apppasswords" target="_blank">打开 Google 应用专用密码页 ↗</a>
        <button class="btn btn-primary" onclick="saveKeys(['GEMINI_WEB_SMTP_USER','GEMINI_WEB_SMTP_PASS','GEMINI_WEB_TO_EMAIL'])">保存并校验</button>
      </div>
    </div>

    <div class="card ${focusVendor === "codex-cloud" ? "focus" : ""}" data-vendor="codex-cloud">
      <div class="row"><div class="title">3. OpenAI Codex Cloud</div><span class="badge miss" id="badge-codex-cloud">检测中</span></div>
      <p class="desc">直接复用你本机已登录的 <code>codex</code> CLI 和 ChatGPT 订阅额度。点击按钮自动拉起浏览器 OAuth 登录。</p>
      <label>可选 Cloud Environment ID (CODEX_CLOUD_ENV_ID)</label><input id="CODEX_CLOUD_ENV_ID" placeholder="留空使用默认环境" />
      <div class="actions">
        <button class="btn btn-primary" onclick="runCliLogin('codex-cloud')">一键跳转浏览器登录 Codex</button>
        <button class="btn btn-ghost" onclick="saveKeys(['CODEX_CLOUD_ENV_ID'])">保存环境 ID</button>
      </div>
    </div>

    <div class="card ${focusVendor === "kiro-cloud" ? "focus" : ""}" data-vendor="kiro-cloud">
      <div class="row"><div class="title">4. AWS Kiro Cloud Sessions</div><span class="badge miss" id="badge-kiro-cloud">检测中</span></div>
      <p class="desc">复用本机 <code>kiro-cli --cloud</code> 会话与断点续传。点击按钮自动打开浏览器完成 Kiro OAuth 登录。</p>
      <div class="actions">
        <button class="btn btn-primary" onclick="runCliLogin('kiro-cloud')">一键跳转浏览器登录 Kiro</button>
      </div>
    </div>

    <div class="card ${focusVendor === "antigravity-cloud" ? "focus" : ""}" data-vendor="antigravity-cloud">
      <div class="row"><div class="title">5. Google Antigravity Remote Agents</div><span class="badge miss" id="badge-antigravity-cloud">检测中</span></div>
      <p class="desc">复用本机 <code>agy --remote-agent</code>。点击按钮触发浏览器登录，并可指定默认云项目名。</p>
      <label>ANTIGRAVITY_PROJECT（可选）</label><input id="ANTIGRAVITY_PROJECT" placeholder="default" />
      <div class="actions">
        <button class="btn btn-primary" onclick="runCliLogin('antigravity-cloud')">一键跳转浏览器登录 Antigravity</button>
        <button class="btn btn-ghost" onclick="saveKeys(['ANTIGRAVITY_PROJECT'])">保存项目名</button>
      </div>
    </div>

    <div class="card ${focusVendor === "openhands-cloud" ? "focus" : ""}" data-vendor="openhands-cloud">
      <div class="row"><div class="title">6. OpenHands Cloud（免费云沙箱 BYOK）</div><span class="badge miss" id="badge-openhands-cloud">检测中</span></div>
      <p class="desc">用免费单人托管 Linux 沙箱跑隔离脏活，搭配 DeepSeek/OpenRouter 便宜模型最划算。</p>
      <label>OPENHANDS_API_KEY</label><input id="OPENHANDS_API_KEY" type="password" placeholder="oh_..." />
      <label>OPENHANDS_LLM_MODEL</label><input id="OPENHANDS_LLM_MODEL" placeholder="deepseek/deepseek-chat" />
      <div class="actions">
        <a class="btn btn-ghost" href="https://app.all-hands.dev" target="_blank">打开 OpenHands Cloud 登录 ↗</a>
        <button class="btn btn-primary" onclick="saveKeys(['OPENHANDS_API_KEY','OPENHANDS_LLM_MODEL'])">保存并校验</button>
      </div>
    </div>

    <div class="card ${focusVendor === "grok-bot" ? "focus" : ""}" data-vendor="grok-bot">
      <div class="row"><div class="title">7. Grok Bot（Webhook Routine）</div><span class="badge miss" id="badge-grok-bot">检测中</span></div>
      <p class="desc">填入 Grok Bot Routine Webhook 地址与签名密钥，自动接入 T3 工作流。</p>
      <label>GROK_BOT_WEBHOOK_URL</label><input id="GROK_BOT_WEBHOOK_URL" placeholder="https://..." />
      <label>GROK_BOT_WEBHOOK_SECRET（可选）</label><input id="GROK_BOT_WEBHOOK_SECRET" type="password" />
      <div class="actions">
        <button class="btn btn-primary" onclick="saveKeys(['GROK_BOT_WEBHOOK_URL','GROK_BOT_WEBHOOK_SECRET'])">保存并校验</button>
      </div>
    </div>

    <div class="card ${focusVendor === "smart-router" ? "focus" : ""}" data-vendor="smart-router">
      <div class="row"><div class="title">8. Smart Router + 模型预算护栏</div><span class="badge miss" id="badge-smart-router">检测中</span></div>
      <p class="desc">自动按任务意图路由并在 429 限流时切换下一朵云；可选填模型白名单防止子智能体偷偷切高价模型。</p>
      <label>回退优先级 (SMART_ROUTER_FALLBACK_ORDER)</label><input id="SMART_ROUTER_FALLBACK_ORDER" placeholder="cursor-cloud,codex-cloud,kiro-cloud,antigravity-cloud,gemini-web,openhands-cloud" />
      <label>模型白名单护栏（可选，逗号分隔）</label><input id="CLOUD_ACP_ALLOWED_MODELS" placeholder="留空表示不限制" />
      <div class="actions">
        <button class="btn btn-primary" onclick="saveKeys(['SMART_ROUTER_FALLBACK_ORDER','CLOUD_ACP_ALLOWED_MODELS'])">保存路由策略</button>
      </div>
    </div>
  </div>

  <div class="card" id="logBox" style="margin-top:18px;display:none;">
    <div class="title" style="margin-bottom:8px;">登录命令输出</div>
    <pre id="logText"></pre>
  </div>
</div>
<div class="toast" id="toast"></div>

<script>
const setupToken = new URLSearchParams(location.hash.slice(1)).get('token');
async function setupFetch(url, options = {}) {
  if (!setupToken) {
    showToast('请从 Cloud ACP 启动时提供的链接打开设置页。');
    return null;
  }
  const res = await fetch(url, {
    ...options,
    headers: { ...options.headers, 'x-cloud-acp-setup-token': setupToken },
  });
  if (!res.ok) {
    showToast('设置请求失败（HTTP ' + res.status + '）。');
    return null;
  }
  return res;
}
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  setTimeout(() => { el.style.display = 'none'; }, 3000);
}
async function refresh() {
  const res = await setupFetch('/api/status');
  if (!res) return;
  const data = await res.json();
  for (const s of data.statuses) {
    const b = document.getElementById('badge-' + s.id);
    if (!b) continue;
    b.className = 'badge ' + (s.ok ? 'ok' : 'miss');
    b.textContent = s.ok ? '已就绪' : '未配置';
    b.title = s.details;
  }
  for (const [k, v] of Object.entries(data.saved || {})) {
    const input = document.getElementById(k);
    if (input && !input.value) input.value = v;
  }
}
async function saveKeys(keys) {
  const payload = {};
  for (const k of keys) {
    const el = document.getElementById(k);
    if (el) payload[k] = el.value.trim();
  }
  const res = await setupFetch('/api/save', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(payload) });
  if (!res) return;
  showToast('已保存到 ~/.cloud-acp/credentials.json');
  await refresh();
}
async function runCliLogin(vendor) {
  const box = document.getElementById('logBox');
  const text = document.getElementById('logText');
  box.style.display = 'block';
  text.textContent = '正在拉起 ' + vendor + ' 浏览器登录，请在弹出的浏览器窗口中完成授权...';
  const res = await setupFetch('/api/cli-login', {
    method: 'POST',
    headers: {'content-type':'application/json'},
    body: JSON.stringify({ vendor })
  });
  if (!res) return;
  const data = await res.json();
  text.textContent = data.output || data.error || (data.ok ? '登录成功！' : '登录未完成');
  showToast(data.ok ? vendor + ' 登录成功！' : '请查看下方输出提示');
  await refresh();
}
async function finishSetup() {
  const res = await setupFetch('/api/done', { method: 'POST' });
  if (!res) return;
  document.body.innerHTML = '<div style="max-width:520px;margin:100px auto;text-align:center;"><h2>登录配置已完成</h2><p style="color:#93a4c8;">你可以关闭此标签页并回到 T3 Code 开始使用了。</p></div>';
}
refresh();
</script>
</body>
</html>`;
}
