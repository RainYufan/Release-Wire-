import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_TEMPLATE } from "./format.js";
import type { AppEnv } from "./env.js";
import type { Account, Delivery, Settings } from "./types.js";
import type { TokenSet } from "./oauth.js";

type SecretBox = {
  iv: string;
  tag: string;
  data: string;
};

type Persisted = {
  settings: Settings;
  account: Account | null;
  tokens: SecretBox | null;
  states: Record<string, { verifier: string; createdAt: number }>;
  deliveries: Delivery[];
};

export type Store = {
  read(): Promise<Persisted>;
  update(mutator: (data: Persisted) => void): Promise<Persisted>;
  readTokens(): Promise<TokenSet | null>;
  writeTokens(tokens: TokenSet | null, account?: Account | null): Promise<void>;
};

const STATE_TTL_MS = 10 * 60 * 1000;
const DELIVERY_CAP = 50;

function defaultSettings(): Settings {
  return {
    repo: "",
    template: DEFAULT_TEMPLATE,
    includePrereleases: true,
    autoPublish: false,
  };
}

function emptyData(): Persisted {
  return {
    settings: defaultSettings(),
    account: null,
    tokens: null,
    states: {},
    deliveries: [],
  };
}

function normalize(raw: Partial<Persisted> | null): Persisted {
  const base = emptyData();
  if (!raw) return base;
  return {
    settings: {
      repo: typeof raw.settings?.repo === "string" ? raw.settings.repo : "",
      template:
        typeof raw.settings?.template === "string" && raw.settings.template.trim()
          ? raw.settings.template
          : DEFAULT_TEMPLATE,
      includePrereleases: raw.settings?.includePrereleases !== false,
      autoPublish: raw.settings?.autoPublish === true,
    },
    account: raw.account ?? null,
    tokens: raw.tokens ?? null,
    states: raw.states ?? {},
    deliveries: Array.isArray(raw.deliveries) ? raw.deliveries.slice(0, DELIVERY_CAP) : [],
  };
}

function deriveKey(secret: string): Buffer {
  return scryptSync(secret, "release-wire/v1", 32);
}

function seal(plain: string, key: Buffer): SecretBox {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    data: data.toString("base64url"),
  };
}

function open(box: SecretBox, key: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(box.tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(box.data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function openStore(env: AppEnv): Store {
  const file = path.resolve(env.dataDir, "state.json");
  const key = env.appSecret ? deriveKey(env.appSecret) : null;
  let chain: Promise<unknown> = Promise.resolve();

  async function load(): Promise<Persisted> {
    try {
      const text = await readFile(file, "utf8");
      return normalize(JSON.parse(text) as Partial<Persisted>);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return emptyData();
      throw error;
    }
  }

  async function save(data: Persisted): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await rename(tmp, file);
  }

  function update(mutator: (data: Persisted) => void): Promise<Persisted> {
    const run = chain.then(async () => {
      const data = await load();
      const now = Date.now();
      for (const [state, entry] of Object.entries(data.states)) {
        if (now - entry.createdAt > STATE_TTL_MS) delete data.states[state];
      }
      mutator(data);
      data.deliveries = data.deliveries.slice(0, DELIVERY_CAP);
      await save(data);
      return data;
    });
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    read: () => update(() => undefined),
    update,
    async readTokens() {
      const data = await update(() => undefined);
      if (!data.tokens || !key) return null;
      try {
        return JSON.parse(open(data.tokens, key)) as TokenSet;
      } catch {
        return null;
      }
    },
    async writeTokens(tokens, account) {
      if (tokens && !key) {
        throw new Error("连接 X 之前需要设置 APP_SECRET，用来加密保存在本地的令牌。");
      }
      await update((data) => {
        data.tokens = tokens && key ? seal(JSON.stringify(tokens), key) : null;
        if (account !== undefined) data.account = account;
        if (!tokens) data.account = null;
      });
    },
  };
}

export function addDelivery(data: Persisted, delivery: Delivery): Delivery {
  data.deliveries.unshift(delivery);
  data.deliveries = data.deliveries.slice(0, DELIVERY_CAP);
  return delivery;
}

export async function recoverInterruptedPublishes(store: Store): Promise<void> {
  await store.update((data) => {
    for (const delivery of data.deliveries) {
      if (delivery.status === "publishing") {
        delivery.status = "failed";
        delivery.error = "上次发布被中断，可以重试。";
      }
    }
  });
}
