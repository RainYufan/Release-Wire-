import type { ConnectionMode } from "./types.js";

export type AppEnv = {
  port: number;
  baseUrl: string;
  clientId?: string;
  clientSecret?: string;
  appSecret?: string;
  webhookSecret?: string;
  githubToken?: string;
  dashboardPassword?: string;
  dataDir: string;
};

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const port = Number(source.PORT ?? 3000);
  const safePort = Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000;
  const baseUrl = (blankToUndefined(source.APP_BASE_URL) ?? `http://localhost:${safePort}`).replace(
    /\/+$/,
    "",
  );
  return {
    port: safePort,
    baseUrl,
    clientId: blankToUndefined(source.X_CLIENT_ID),
    clientSecret: blankToUndefined(source.X_CLIENT_SECRET),
    appSecret: blankToUndefined(source.APP_SECRET),
    webhookSecret: blankToUndefined(source.GITHUB_WEBHOOK_SECRET),
    githubToken: blankToUndefined(source.GITHUB_TOKEN),
    dashboardPassword: blankToUndefined(source.DASHBOARD_PASSWORD),
    dataDir: blankToUndefined(source.DATA_DIR) ?? "./data",
  };
}

export function xAppConfigured(env: AppEnv): boolean {
  return Boolean(env.clientId && env.clientSecret);
}

export function connectionMode(env: AppEnv, connected: boolean): ConnectionMode {
  if (!xAppConfigured(env)) return "demo";
  return connected ? "live" : "awaiting_connection";
}

export function callbackUrl(env: AppEnv): string {
  return `${env.baseUrl}/oauth/callback`;
}

export function webhookUrl(env: AppEnv): string {
  return `${env.baseUrl}/webhooks/github`;
}
