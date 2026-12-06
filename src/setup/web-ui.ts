import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionLedger } from "../core/ledger.js";
import type { VendorId } from "../core/types.js";
import { ALL_VENDOR_IDS, createAllVendors } from "../vendors/index.js";
import { isCliLoginVendor, runCliLogin } from "./cli-login.js";

export function openInBrowser(url: string): void {
  const windows = process.platform === "win32";
  const program = windows
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe")
    : process.platform === "darwin" ? "open" : "xdg-open";
  const args = windows ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(program, args, { detached: true, stdio: "ignore", shell: false });
  const showLink = () => process.stderr.write(`请在本机浏览器打开登录中心：\n  ${url}\n`);
  child.once("error", showLink);
  child.once("exit", (code) => { if (code !== 0) showLink(); });
  child.unref();
}

const descriptions: Partial<Record<VendorId, string>> = {
  "codex-cloud": "需要 Codex CLI 和 Cloud 环境 ID。",
  "kiro-cloud": "需要支持云会话的 Kiro CLI。",
  "antigravity-cloud": "需要 Antigravity CLI 和远程项目 ID。",
  "cursor-cloud": "检查 Cursor Cloud API 密钥。",
  "gemini-web": "检查邮件触发器或外部派发程序的配置。",
  "openhands-cloud": "检查 OpenHands Cloud API 密钥的配置。",
  "grok-bot": "检查 Grok Bot Webhook 的配置。",
};

interface SetupServerOptions {
  focusVendor?: string;
  port?: number;
  openBrowser?: boolean;
  returnToClient?: boolean;
}

export async function startSetupServer(options: SetupServerOptions = {}, login = runCliLogin) {
  const vendors = createAllVendors(new SessionLedger());
  const focusVendor = ALL_VENDOR_IDS.find((id) => id === options.focusVendor) ?? "smart-router";
  const checkedVendors = [...vendors.values()].filter(({ id }) => id !== "smart-router" && id !== "mock");
  const token = randomBytes(32);
  const loginAbort = new AbortController();
  let loginInProgress = false;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });

  async function check(vendor: (typeof checkedVendors)[number]) {
    const result = await vendor.healthCheck().catch(() => ({ ok: false, details: "" }));
    return {
      id: vendor.id,
      name: vendor.displayName,
      ok: result.ok,
      details: isCliLoginVendor(vendor.id) && result.details ? result.details : descriptions[vendor.id],
    };
  }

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
      res.end(renderSetupHtml());
      return;
    }

    const provided = req.headers["x-cloud-acp-setup-token"];
    if (typeof provided !== "string" || !/^[0-9a-f]{64}$/.test(provided) ||
        !timingSafeEqual(token, Buffer.from(provided, "hex"))) {
      res.writeHead(401).end();
      return;
    }
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));

    if (req.method === "GET" && pathname === "/api/status") {
      const statuses = await Promise.all(checkedVendors.map(check));
      const readyBackends = statuses.filter(({ ok }) => ok).map(({ name }) => name);
      const focused = statuses.find(({ id }) => id === focusVendor);
      const canReturn = Boolean(options.returnToClient && !loginInProgress &&
        (focusVendor === "smart-router" ? readyBackends.length > 0 : focused?.ok));
      const script = fileURLToPath(new URL("../cli.js", import.meta.url));
      json(200, {
        statuses, readyBackends, canReturn, focusVendor,
        executable: process.execPath,
        args: [script, "--vendor", focusVendor],
      });
      if (canReturn && !finishTimer) finishTimer = setTimeout(finish, 1200);
      return;
    }

    if (req.method === "POST" && pathname === "/api/cli-login") {
      const body = await readJsonBody(req);
      const vendor = body?.vendor;
      if (typeof vendor !== "string" || !isCliLoginVendor(vendor) ||
          Object.keys(body!).length !== 1) {
        json(400, { ok: false, message: "不支持此登录方式。" });
        return;
      }
      if (loginInProgress || finishTimer) {
        json(409, { ok: false, message: "当前登录流程正在进行。" });
        return;
      }
      loginInProgress = true;
      try {
        const result = await login(vendor, { signal: loginAbort.signal });
        if (result.code !== 0 || result.aborted || result.timedOut) {
          json(200, { ok: false, message: result.timedOut ? "授权超时，请重试。" : "授权未完成，请重试。" });
          return;
        }
        const status = await check(vendors.get(vendor)!);
        json(200, {
          ok: status.ok, authorized: true,
          message: status.ok ? "登录成功。" : `授权已完成。后端尚未就绪。 ${status.details}`,
        });
      } catch (err) {
        const message = err instanceof Error && err.message.startsWith("无法解析 ")
          ? err.message : "无法启动授权，请检查对应的 CLI。";
        json(200, { ok: false, message });
      } finally {
        loginInProgress = false;
      }
      return;
    }
    json(404, { error: "Not found" });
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
    url: `http://127.0.0.1:${port}/#token=${token.toString("hex")}`, done, finish,
    close: () => new Promise<void>((resolve) => {
      clearTimeout(finishTimer);
      loginAbort.abort();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

export async function runVisualSetupServer(options: SetupServerOptions = {}): Promise<void> {
  const setup = await startSetupServer(options);
  process.stdout.write("Cloud ACP 登录中心已启动。\n");
  if (options.openBrowser === false) process.stdout.write(`请在本机浏览器打开：\n  ${setup.url}\n`);
  else openInBrowser(setup.url);

  const cancel = () => {
    process.exitCode = 1;
    setup.finish();
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    await setup.done;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await setup.close();
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes <= 4096) chunks.push(chunk);
    }
    if (bytes > 4096) return null;
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    return null;
  }
  return null;
}

function renderSetupHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cloud ACP 登录中心</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 20px; background:#edf4f6; color:#173441; font:16px/1.55 system-ui,sans-serif; }
  main { max-width:780px; margin:auto; }
  h1 { font-size:1.85rem; }
  h2 { margin:0 0 10px; font-size:1.15rem; }
  section { margin:14px 0; padding:18px 20px; border:1px solid #c5d9df; border-radius:12px; background:#fff; }
  .heading { display:flex; align-items:baseline; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  button { border:0; border-radius:7px; padding:8px 12px; background:#176577; color:white; font:inherit; cursor:pointer; }
  button:disabled { opacity:.55; cursor:wait; }
  button:focus-visible { outline:2px solid #173441; outline-offset:3px; }
  p { margin:6px 0; }
  ul { list-style:none; padding:0; margin:0; }
  li { border-top:1px solid #dbe7eb; padding:8px 0; }
  small { display:block; color:#3f5862; }
  pre { white-space:pre-wrap; overflow-wrap:anywhere; padding:8px; background:#edf4f6; }
</style>
<main>
  <h1>Cloud ACP 登录中心</h1>
  <section aria-labelledby="oauth">
    <h2 id="oauth">账号授权</h2>
    <p>在浏览器完成授权后，登录中心会自动更新状态。</p>
    <p><button data-vendor="codex-cloud">使用 ChatGPT 登录 Codex</button></p>
    <p><button data-vendor="kiro-cloud">使用 Google 或 GitHub 登录 Kiro</button></p>
    <p><button data-vendor="antigravity-cloud">使用 Google 登录 Antigravity</button></p>
    <p id="message" role="status"></p>
  </section>
  <section aria-labelledby="router">
    <div class="heading">
      <h2 id="router">Smart Router</h2>
      <button id="check">测试连接</button>
    </div>
    <p id="ready" role="status">正在检查后端…</p>
    <ul id="backends"></ul>
  </section>
  <section aria-labelledby="install">
    <h2 id="install">T3 本地 ACP 命令</h2>
    <p>在添加提供方的「本地 ACP 命令」中填入可执行文件，参数逐行添加。</p>
    <div>可执行文件</div>
    <pre id="exe"></pre>
    <button data-copy="exe">复制可执行文件路径</button>
    <p>参数</p>
    <pre id="args"></pre>
    <button data-copy="args">复制参数</button>
  </section>
</main>
<script>
const token = new URLSearchParams(location.hash.slice(1)).get("token") || "";
const get = (id) => document.getElementById(id);
const loginButtons = [...document.querySelectorAll("[data-vendor]")];
const message = get("message");

async function api(url, body) {
  const headers = { "x-cloud-acp-setup-token": token };
  const options = { headers };
  if (body) {
    headers["content-type"] = "application/json";
    options.method = "POST";
    options.body = JSON.stringify(body);
  }
  const res = await fetch(url, options);
  if (res.status === 401) throw new Error("登录链接已失效，请重新打开登录中心。");
  return res.json();
}

async function refresh() {
  get("check").disabled = true;
  try {
    const data = await api("/api/status");
    if (!data.statuses) throw new Error("无法读取后端状态，请重试。");
    get("ready").textContent = data.readyBackends.length
      ? "已就绪，当前后端 " + data.readyBackends.join("、")
      : "暂无就绪后端";
    get("backends").replaceChildren(...data.statuses.map((item) => {
      const row = document.createElement("li");
      const details = document.createElement("small");
      row.textContent = item.name + (item.ok ? " · 已就绪" : " · 未就绪");
      details.textContent = item.details || "";
      row.append(details);
      return row;
    }));
    get("exe").textContent = data.executable;
    get("args").textContent = data.args.join("\\n");
    if (data.canReturn) {
      message.textContent = "登录已就绪，已通知 T3 继续。请切换回 T3。";
      loginButtons.forEach((button) => { button.disabled = true; });
    }
    return data.canReturn;
  } catch (error) {
    get("ready").textContent = error.message;
  } finally {
    get("check").disabled = false;
  }
}

get("check").onclick = refresh;
for (const button of loginButtons) {
  button.onclick = async () => {
    loginButtons.forEach((item) => { item.disabled = true; });
    message.textContent = "等待浏览器授权…";
    let returning = false;
    try {
      const result = await api("/api/cli-login", button.dataset);
      message.textContent = result.message;
      if (result.authorized) returning = await refresh();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      if (!returning) loginButtons.forEach((item) => { item.disabled = false; });
    }
  };
}
for (const button of document.querySelectorAll("[data-copy]")) {
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(get(button.dataset.copy).textContent);
      button.textContent = "已复制";
    } catch {
      button.textContent = "请选中文字复制";
    }
  };
}
refresh();
</script>
</html>`;
}
