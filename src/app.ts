import { randomUUID, timingSafeEqual, createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { callbackUrl, connectionMode, webhookUrl, xAppConfigured, type AppEnv } from "./env.js";
import { formatReleasePost } from "./format.js";
import {
  decideRelease,
  fetchGithubRelease,
  isRepoSlug,
  parseReleasePayload,
  verifyGithubSignature,
} from "./github.js";
import { AUTO_PUBLISH_CONFIRM, HttpError, PUBLISH_CONFIRM } from "./http-error.js";
import {
  buildAuthorizeUrl,
  createOAuthState,
  createPkce,
  exchangeAuthorizationCode,
  OAUTH_SCOPES,
  refreshAccessToken,
  type TokenSet,
} from "./oauth.js";
import { SAMPLE_RELEASE } from "./sample.js";
import { addDelivery, openStore, recoverInterruptedPublishes, type Store } from "./store.js";
import type { Account, Delivery, DeliverySource, Settings } from "./types.js";
import { createPost, getAuthenticatedUser } from "./x.js";

const COOKIE = "rw_session";
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");

function sessionToken(password: string): string {
  return createHmac("sha256", password).update("release-wire-dashboard-v1").digest("base64url");
}

function tokensMatch(input: string, expected: string): boolean {
  const actual = Buffer.from(input);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length) return false;
  return timingSafeEqual(actual, wanted);
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function queryString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.header(name);
  return value?.trim() || undefined;
}

function cookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=1209600",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function wrap(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

function blankDelivery(partial: Omit<Delivery, "id" | "createdAt"> & { id?: string }): Delivery {
  return {
    id: partial.id ?? randomUUID(),
    createdAt: new Date().toISOString(),
    ...partial,
  };
}

export async function createApp(env: AppEnv): Promise<express.Express> {
  const app = express();
  const store = openStore(env);
  await recoverInterruptedPublishes(store);
  let refreshFlight: Promise<TokenSet> | null = null;
  const secureCookie = env.baseUrl.startsWith("https://");

  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' https://pbs.twimg.com https://abs.twimg.com; style-src 'self'; script-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'",
    );
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, xAppConfigured: xAppConfigured(env) });
  });

  app.post(
    "/webhooks/github",
    express.raw({ type: "*/*", limit: "1mb" }),
    wrap(async (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const secret = env.webhookSecret;
      if (!secret) {
        throw new HttpError(503, "未配置 GITHUB_WEBHOOK_SECRET，已拒绝未签名的请求。");
      }
      const signature = headerValue(req, "x-hub-signature-256");
      if (!verifyGithubSignature(raw, signature, secret)) {
        throw new HttpError(401, "签名校验失败");
      }

      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8")) as unknown;
      } catch {
        throw new HttpError(400, "无法解析 JSON。");
      }

      const event = headerValue(req, "x-github-event");
      const githubDeliveryId = headerValue(req, "x-github-delivery");
      const holder: {
        duplicate?: Delivery;
        delivery?: Delivery;
        autoText?: string;
      } = {};

      await store.update((data) => {
        if (githubDeliveryId) {
          const existing = data.deliveries.find((item) => item.githubDeliveryId === githubDeliveryId);
          if (existing) {
            holder.duplicate = existing;
            return;
          }
        }
        const decision = decideRelease({
          event,
          payload,
          configuredRepo: data.settings.repo,
          includePrereleases: data.settings.includePrereleases,
        });
        if (decision.action === "ping") {
          holder.delivery = addDelivery(
            data,
            blankDelivery({
              source: "webhook",
              githubDeliveryId,
              action: "ping",
              repo: data.settings.repo,
              version: "",
              title: "",
              url: "",
              text: "",
              weight: 0,
              truncated: false,
              signature: "valid",
              status: "ignored",
              ignoreReason: "GitHub ping",
            }),
          );
          return;
        }
        if (decision.action === "ignore") {
          holder.delivery = addDelivery(
            data,
            blankDelivery({
              source: "webhook",
              githubDeliveryId,
              action: queryAction(payload),
              repo: decision.release?.repo ?? "",
              version: decision.release?.version ?? "",
              title: decision.release?.title ?? "",
              url: decision.release?.url ?? "",
              text: "",
              weight: 0,
              truncated: false,
              signature: "valid",
              status: "ignored",
              ignoreReason: decision.reason,
            }),
          );
          return;
        }

        const formatted = formatReleasePost(decision.release, data.settings.template);
        const canAuto = data.settings.autoPublish && xAppConfigured(env) && Boolean(data.account);
        holder.delivery = addDelivery(
          data,
          blankDelivery({
            source: "webhook",
            githubDeliveryId,
            action: "published",
            repo: decision.release.repo,
            version: decision.release.version,
            title: decision.release.title,
            url: decision.release.url,
            text: formatted.text,
            weight: formatted.weight,
            truncated: formatted.truncated,
            signature: "valid",
            status: canAuto ? "publishing" : "pending",
          }),
        );
        if (canAuto) holder.autoText = formatted.text;
      });

      if (holder.duplicate) {
        res.json({ ok: true, duplicate: true, id: holder.duplicate.id, status: holder.duplicate.status });
        return;
      }
      const delivery = holder.delivery;
      if (!delivery) throw new HttpError(500, "没有记下这次投递。");
      if (!holder.autoText) {
        res.json({ ok: true, id: delivery.id, status: delivery.status });
        return;
      }

      try {
        const posted = await publishText(store, env, () => refreshFlight, (next) => {
          refreshFlight = next;
        }, holder.autoText);
        await store.update((data) => {
          const saved = data.deliveries.find((item) => item.id === delivery.id);
          if (!saved) return;
          saved.status = "published";
          saved.xPostId = posted.id;
          saved.publishedAt = new Date().toISOString();
          delete saved.error;
        });
        res.json({ ok: true, id: delivery.id, status: "published", xPostId: posted.id });
      } catch (error) {
        const message = error instanceof Error ? error.message : "发帖失败。";
        await store.update((data) => {
          const saved = data.deliveries.find((item) => item.id === delivery.id);
          if (!saved) return;
          saved.status = "failed";
          saved.error = message;
        });
        console.error(`[release-wire] auto-publish ${delivery.id} failed: ${message}`);
        res.json({ ok: true, id: delivery.id, status: "failed" });
      }
    }),
  );

  app.use(express.json({ limit: "256kb" }));

  app.post(
    "/api/session",
    wrap(async (req, res) => {
      if (!env.dashboardPassword) {
        res.json({ ok: true, required: false });
        return;
      }
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const ok = tokensMatch(sessionToken(password), sessionToken(env.dashboardPassword));
      if (!ok) throw new HttpError(401, "密码不正确。");
      res.setHeader("Set-Cookie", cookieHeader(sessionToken(env.dashboardPassword), secureCookie));
      res.json({ ok: true });
    }),
  );

  app.post("/api/session/logout", (_req, res) => {
    res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    if (!env.dashboardPassword) return next();
    const open =
      req.path === "/api/health" ||
      req.path === "/api/session" ||
      req.path === "/api/session/logout" ||
      req.path === "/oauth/callback" ||
      req.path === "/webhooks/github";
    if (open) return next();
    const needsAuth = req.path.startsWith("/api/") || req.path.startsWith("/oauth/");
    if (!needsAuth) return next();
    const got = readCookie(req, COOKIE);
    if (!got || !tokensMatch(got, sessionToken(env.dashboardPassword))) {
      res.status(401).json({ error: "需要登录控制台。", loginRequired: true });
      return;
    }
    next();
  });

  app.get(
    "/api/status",
    wrap(async (_req, res) => {
      const data = await store.read();
      const tokens = await store.readTokens();
      const connected = Boolean(tokens);
      const mode = connectionMode(env, connected);
      res.json({
        mode,
        baseUrl: env.baseUrl,
        callbackUrl: callbackUrl(env),
        webhookUrl: webhookUrl(env),
        scopes: OAUTH_SCOPES,
        xAppConfigured: xAppConfigured(env),
        appSecretConfigured: Boolean(env.appSecret),
        webhookSecretConfigured: Boolean(env.webhookSecret),
        githubTokenConfigured: Boolean(env.githubToken),
        dashboardRequired: Boolean(env.dashboardPassword),
        account: connected ? data.account : null,
        settings: data.settings,
        canConnect: xAppConfigured(env) && Boolean(env.appSecret),
      });
    }),
  );

  app.post(
    "/api/settings",
    wrap(async (req, res) => {
      const data = await store.read();
      const tokens = await store.readTokens();
      const next = parseSettings(req.body, data.settings);
      if (next.autoPublish && !data.settings.autoPublish) {
        if (req.body?.confirmAutoPublish !== AUTO_PUBLISH_CONFIRM) {
          throw new HttpError(400, "开启自动发布需要输入「开启自动发布」。");
        }
        if (connectionMode(env, Boolean(tokens)) !== "live") {
          throw new HttpError(409, "自动发布只在已连接 X 账号后才能开启。");
        }
      }
      await store.update((draft) => {
        draft.settings = next;
      });
      res.json({ ok: true, settings: next });
    }),
  );

  app.get(
    "/api/deliveries",
    wrap(async (_req, res) => {
      const data = await store.read();
      res.json({ deliveries: data.deliveries });
    }),
  );

  app.get("/api/sample", (_req, res) => {
    res.json({ release: SAMPLE_RELEASE, label: "示例数据" });
  });

  app.post(
    "/api/preview",
    wrap(async (req, res) => {
      const source = queryString(req.body?.source) ?? "";
      const data = await store.read();
      const release = await resolvePreviewRelease(source, req.body, data.settings.repo, env.githubToken);
      const formatted = formatReleasePost(release, data.settings.template || release.title);
      const delivery = blankDelivery({
        source: source as DeliverySource,
        repo: release.repo,
        version: release.version,
        title: release.title,
        url: release.url,
        text: formatted.text,
        weight: formatted.weight,
        truncated: formatted.truncated,
        signature: "not_applicable",
        status: "preview",
      });
      await store.update((draft) => {
        addDelivery(draft, delivery);
      });
      res.json({
        delivery,
        live: connectionMode(env, Boolean(await store.readTokens())) === "live",
        sample: source === "sample",
      });
    }),
  );

  app.post(
    "/api/deliveries/:id/publish",
    wrap(async (req, res) => {
      if (req.body?.confirm !== PUBLISH_CONFIRM) {
        throw new HttpError(400, "请输入「发布」以确认。这会立刻调用 POST /2/tweets。");
      }
      const tokens = await store.readTokens();
      if (connectionMode(env, Boolean(tokens)) !== "live") {
        throw new HttpError(409, "当前没有已连接的 X 账号，已拒绝发帖。演示模式只生成预览。");
      }
      const id = req.params.id;
      if (!id) throw new HttpError(400, "缺少记录 id。");
      const claimed = await claimDelivery(store, id);
      try {
        const posted = await publishText(store, env, () => refreshFlight, (next) => {
          refreshFlight = next;
        }, claimed.text);
        await store.update((data) => {
          const saved = data.deliveries.find((item) => item.id === id);
          if (!saved) return;
          saved.status = "published";
          saved.xPostId = posted.id;
          saved.publishedAt = new Date().toISOString();
          delete saved.error;
        });
        res.json({ ok: true, id, xPostId: posted.id });
      } catch (error) {
        const message = error instanceof Error ? error.message : "发帖失败。";
        await store.update((data) => {
          const saved = data.deliveries.find((item) => item.id === id);
          if (!saved) return;
          saved.status = "failed";
          saved.error = message;
        });
        throw error instanceof HttpError ? error : new HttpError(502, message);
      }
    }),
  );

  app.post(
    "/api/disconnect",
    wrap(async (_req, res) => {
      await store.writeTokens(null);
      res.json({ ok: true });
    }),
  );

  app.get(
    "/oauth/start",
    wrap(async (_req, res) => {
      if (!xAppConfigured(env) || !env.clientId) {
        throw new HttpError(409, "未配置 X_CLIENT_ID / X_CLIENT_SECRET。当前是演示模式，不会跳转到 X。");
      }
      if (!env.appSecret) {
        throw new HttpError(409, "连接前请设置 APP_SECRET，用于加密保存令牌。");
      }
      const pkce = createPkce();
      const state = createOAuthState();
      await store.update((data) => {
        data.states[state] = { verifier: pkce.verifier, createdAt: Date.now() };
      });
      res.redirect(
        buildAuthorizeUrl({
          clientId: env.clientId,
          redirectUri: callbackUrl(env),
          state,
          codeChallenge: pkce.challenge,
        }),
      );
    }),
  );

  app.get(
    "/oauth/callback",
    wrap(async (req, res) => {
      const home = env.baseUrl;
      if (queryString(req.query.error)) {
        res.redirect(`${home}/?notice=${encodeURIComponent("授权已取消或被拒绝。")}`);
        return;
      }
      const code = queryString(req.query.code);
      const state = queryString(req.query.state);
      if (!code || !state || !env.clientId || !env.clientSecret) {
        res.redirect(`${home}/?notice=${encodeURIComponent("授权回调缺少参数。")}`);
        return;
      }
      const holder: { verifier?: string } = {};
      await store.update((data) => {
        const entry = data.states[state];
        if (!entry) return;
        holder.verifier = entry.verifier;
        delete data.states[state];
      });
      if (!holder.verifier) {
        res.redirect(`${home}/?notice=${encodeURIComponent("授权状态已过期，请重新连接。")}`);
        return;
      }
      try {
        const tokens = await exchangeAuthorizationCode({
          clientId: env.clientId,
          clientSecret: env.clientSecret,
          code,
          redirectUri: callbackUrl(env),
          codeVerifier: holder.verifier,
        });
        const user = await getAuthenticatedUser(tokens.accessToken);
        const account: Account = {
          id: user.id,
          username: user.username,
          name: user.name,
          profileImageUrl: user.profileImageUrl,
        };
        await store.writeTokens(tokens, account);
        const handle = user.username.replace(/[^\w]/g, "");
        res.redirect(`${home}/?notice=${encodeURIComponent(`已连接 @${handle}`)}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : "连接失败";
        console.error(`[release-wire] oauth callback failed: ${message}`);
        res.redirect(`${home}/?notice=${encodeURIComponent("连接失败，请重试。详情写在服务日志里。")}`);
      }
    }),
  );

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "没有这个接口。" });
  });

  app.use(express.static(publicDir));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof HttpError) {
      const body: { error: string; loginRequired?: boolean } = { error: err.message };
      if (err.status === 401 && err.message.includes("登录")) body.loginRequired = true;
      res.status(err.status).json(body);
      return;
    }
    const message = err instanceof Error ? err.message : "unknown error";
    console.error(`[release-wire] ${message}`);
    res.status(500).json({ error: "服务器内部错误。" });
  });

  return app;
}

function queryAction(payload: unknown): string | undefined {
  if (typeof payload === "object" && payload && "action" in payload) {
    const action = (payload as { action?: unknown }).action;
    return typeof action === "string" ? action : undefined;
  }
  return undefined;
}

function parseSettings(body: { [key: string]: unknown } | undefined, current: Settings): Settings {
  const repo = typeof body?.repo === "string" ? body.repo.trim() : current.repo;
  if (repo && !isRepoSlug(repo)) throw new HttpError(400, "仓库需要写成 owner/name。");
  const template = typeof body?.template === "string" ? body.template : current.template;
  if (!template.trim()) throw new HttpError(400, "请填写播报模板。");
  if (template.length > 1000) throw new HttpError(400, "模板请控制在 1000 字以内。");
  if (!/\{(version|url|title|repo|highlights|name)\}/.test(template)) {
    throw new HttpError(400, "模板至少包含一个占位符，例如 {version} 或 {url}。");
  }
  const includePrereleases =
    typeof body?.includePrereleases === "boolean" ? body.includePrereleases : current.includePrereleases;
  const autoPublish = typeof body?.autoPublish === "boolean" ? body.autoPublish : current.autoPublish;
  return { repo, template, includePrereleases, autoPublish };
}

async function resolvePreviewRelease(
  source: string,
  body: { tag?: unknown; payload?: unknown },
  configuredRepo: string,
  githubToken: string | undefined,
) {
  if (source === "sample") return SAMPLE_RELEASE;
  if (source === "github") {
    if (!configuredRepo) throw new HttpError(400, "请先保存要监听的仓库。");
    const tag = typeof body.tag === "string" ? body.tag.trim() : "";
    if (tag && !/^[\w.-]+$/.test(tag)) throw new HttpError(400, "标签格式不正确。");
    try {
      return await fetchGithubRelease(configuredRepo, tag || undefined, githubToken);
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : "拉取 Release 失败。");
    }
  }
  if (source === "paste") {
    let payload = body.payload;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload) as unknown;
      } catch {
        throw new HttpError(400, "粘贴的内容不是 JSON。");
      }
    }
    const release = parseReleasePayload(payload, configuredRepo);
    if (!release) throw new HttpError(400, "没有从 JSON 里认出 Release。可以粘贴 webhook 载荷或发行对象。");
    if (!release.repo) release.repo = configuredRepo || "未填写仓库";
    return release;
  }
  throw new HttpError(400, "未知的预览来源。");
}

async function claimDelivery(store: Store, id: string): Promise<Delivery> {
  const holder: { delivery?: Delivery; error?: string } = {};
  await store.update((data) => {
    const delivery = data.deliveries.find((item) => item.id === id);
    if (!delivery) {
      holder.error = "找不到这条记录。";
      return;
    }
    if (delivery.status === "published") {
      holder.error = "这条已经发布过了。";
      return;
    }
    if (delivery.status === "publishing") {
      holder.error = "这条正在发布。";
      return;
    }
    if (delivery.status !== "pending" && delivery.status !== "preview" && delivery.status !== "failed") {
      holder.error = "这条记录不能发布。";
      return;
    }
    if (!delivery.text.trim()) {
      holder.error = "这条记录没有可发布的正文。";
      return;
    }
    delivery.status = "publishing";
    holder.delivery = { ...delivery };
  });
  if (!holder.delivery) throw new HttpError(409, holder.error ?? "无法发布。");
  return holder.delivery;
}

async function publishText(
  store: Store,
  env: AppEnv,
  getFlight: () => Promise<TokenSet> | null,
  setFlight: (flight: Promise<TokenSet> | null) => void,
  text: string,
): Promise<{ id: string }> {
  const token = await usableAccessToken(store, env, getFlight, setFlight);
  return createPost(token, text);
}

async function usableAccessToken(
  store: Store,
  env: AppEnv,
  getFlight: () => Promise<TokenSet> | null,
  setFlight: (flight: Promise<TokenSet> | null) => void,
): Promise<string> {
  const tokens = await store.readTokens();
  if (!tokens) throw new HttpError(409, "尚未连接 X 账号。");
  if (tokens.expiresAt - Date.now() > 60_000) return tokens.accessToken;
  if (!tokens.refreshToken || !env.clientId || !env.clientSecret) {
    throw new HttpError(409, "访问令牌已过期，请重新连接 X。");
  }
  let flight = getFlight();
  if (!flight) {
    flight = refreshAccessToken({
      clientId: env.clientId,
      clientSecret: env.clientSecret,
      refreshToken: tokens.refreshToken,
    })
      .then(async (next) => {
        const merged: TokenSet = {
          ...next,
          refreshToken: next.refreshToken ?? tokens.refreshToken,
        };
        await store.writeTokens(merged);
        return merged;
      })
      .finally(() => setFlight(null));
    setFlight(flight);
  }
  try {
    const fresh = await flight;
    return fresh.accessToken;
  } catch (error) {
    const message = error instanceof Error ? error.message : "刷新令牌失败";
    if (message.includes("invalid_grant") || message.includes("invalid_request")) {
      await store.writeTokens(null);
    }
    throw new HttpError(409, "刷新 X 令牌失败，请重新连接。");
  }
}
