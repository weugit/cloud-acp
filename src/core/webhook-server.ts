import crypto from "node:crypto";
import http from "node:http";
import { Logger } from "./logger.js";
import type { WebhookCallbackPayload } from "./types.js";

interface Waiter {
  resolve: (payload: WebhookCallbackPayload | null) => void;
  timer: NodeJS.Timeout;
}

interface WebhookServerOptions {
  listenHost?: string;
  publicBaseUrl?: string;
}

/**
 * Lightweight local HTTP callback server for zero-polling wakeups from:
 * - Cursor Cloud Agents Webhooks (X-Webhook-Signature HMAC-SHA256)
 * - Grok Bot Routine Webhooks
 * - Gemini Web / T3 Code Workflow callbacks (POST /callback/:taskId)
 */
export class LocalWebhookServer {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly logger = new Logger("webhook-server");
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly buffered = new Map<string, WebhookCallbackPayload>();
  private readonly host: string;
  private readonly secret?: string;
  private readonly publicBaseUrl?: string;

  constructor(
    private readonly port: number,
    secret?: string,
    options: WebhookServerOptions = {}
  ) {
    this.secret = secret?.trim();
    this.host = options.listenHost?.trim() || "127.0.0.1";
    const configuredUrl = options.publicBaseUrl?.trim();
    if (configuredUrl) {
      const url = URL.canParse(configuredUrl) ? new URL(configuredUrl) : undefined;
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error("CLOUD_ACP_WEBHOOK_PUBLIC_URL must be an HTTP(S) base URL without credentials, a query or a fragment.");
      }
      this.publicBaseUrl = url.href.replace(/\/+$/, "");
    }
  }

  get baseUrl(): string | undefined {
    return this.boundPort ? this.publicBaseUrl ?? this.localUrl : undefined;
  }

  get localUrl(): string | undefined {
    const host = this.host === "::" ? "::1" : this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    const formatted = host.includes(":") ? `[${host}]` : host;
    return this.boundPort ? `http://${formatted}:${this.boundPort}` : undefined;
  }

  async start(): Promise<string> {
    if (!this.secret) throw new Error("CLOUD_ACP_WEBHOOK_SECRET is required to start the webhook listener.");
    if (this.server) return this.baseUrl!;
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          if (res.headersSent) res.destroy();
          else res.writeHead(400).end();
        });
      });
      srv.on("error", reject);
      srv.listen(this.port, this.host, () => {
        const addr = srv.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : this.port;
        this.server = srv;
        this.logger.info(`Listening on ${this.host} port ${this.boundPort}`);
        resolve(this.baseUrl!);
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    for (const list of this.waiters.values()) {
      for (const w of list) {
        w.resolve(null);
      }
    }
    this.waiters.clear();
    this.buffered.clear();
    await new Promise<void>((resolve) => {
      this.server?.close(() => resolve());
    });
    this.server = null;
    this.boundPort = 0;
  }

  waitForTask(
    taskId: string,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<WebhookCallbackPayload | null> {
    const existing = this.buffered.get(taskId);
    if (existing) {
      this.buffered.delete(taskId);
      return Promise.resolve(existing);
    }

    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve(null);
        return;
      }

      const removeWaiter = (target: Waiter) => {
        const list = this.waiters.get(taskId);
        if (!list) return;
        const idx = list.indexOf(target);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.waiters.delete(taskId);
      };

      const onAbort = () => {
        clearTimeout(waiter.timer);
        removeWaiter(waiter);
        resolve(null);
      };

      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        removeWaiter(waiter);
        resolve(null);
      }, timeoutMs);
      timer.unref();

      const waiter: Waiter = {
        resolve: (payload) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(payload);
        },
        timer,
      };

      signal.addEventListener("abort", onAbort, { once: true });
      const list = this.waiters.get(taskId) ?? [];
      list.push(waiter);
      this.waiters.set(taskId, list);
    });
  }

  deliver(payload: WebhookCallbackPayload): void {
    const list = this.waiters.get(payload.taskId);
    if (list && list.length > 0) {
      this.waiters.delete(payload.taskId);
      for (const w of list) {
        w.resolve(payload);
      }
      return;
    }
    this.buffered.set(payload.taskId, payload);
  }

  private verifySignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!this.secret || !signatureHeader) return false;
    const expectedHex = crypto
      .createHmac("sha256", this.secret)
      .update(rawBody)
      .digest("hex");
    const provided = signatureHeader.replace(/^sha256=/i, "").trim();
    const a = Buffer.from(expectedHex, "utf8");
    const b = Buffer.from(provided, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, port: this.boundPort }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 2 * 1024 * 1024;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Payload too large" }));
        return;
      }
      chunks.push(buf);
    }
    const rawBody = Buffer.concat(chunks);

    const sig =
      (req.headers["x-webhook-signature"] as string | undefined) ??
      (req.headers["x-cloud-acp-signature"] as string | undefined);
    if (!this.verifySignature(rawBody, sig)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid signature" }));
      return;
    }

    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawBody.length > 0 ? (JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected an object");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    const urlPath = (req.url || "/").split("?")[0];
    const match = urlPath.match(/^\/callback\/([^/]+)$/);
    const taskId =
      (match ? decodeURIComponent(match[1]) : undefined) ??
      asString(parsed.taskId) ??
      asString(parsed.agentId) ??
      asString(parsed.id);

    if (!taskId) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Missing taskId in URL or JSON body" }));
      return;
    }

    const rawStatus = (asString(parsed.status) || "completed").toLowerCase();
    const status: WebhookCallbackPayload["status"] =
      rawStatus === "failed" || rawStatus === "error"
        ? "failed"
        : rawStatus === "needs_input"
          ? "needs_input"
          : "completed";

    const payload: WebhookCallbackPayload = {
      taskId,
      status,
      summary: asString(parsed.summary) ?? asString(parsed.message) ?? asString(parsed.output),
      branch: asString(parsed.branch) ?? asString(parsed.headBranch),
      prUrl: asString(parsed.prUrl) ?? asString(parsed.pullRequestUrl),
      artifacts: Array.isArray(parsed.artifacts)
        ? parsed.artifacts.filter((x): x is string => typeof x === "string")
        : undefined,
      raw: parsed,
    };

    this.logger.info("Received webhook callback", { taskId, status, branch: payload.branch });
    this.deliver(payload);

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, taskId, status }));
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
