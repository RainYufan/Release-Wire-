import { createHash, randomBytes } from "node:crypto";

/** Scopes required by the v2 auth mapping for GET /2/users/me and POST /2/tweets, plus refresh. */
export const OAUTH_SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access"] as const;

const AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const TOKEN_URL = "https://api.x.com/2/oauth2/token";

export type PkcePair = {
  verifier: string;
  challenge: string;
};

export function createPkce(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createOAuthState(): string {
  return randomBytes(24).toString("base64url");
}

export function buildAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", OAUTH_SCOPES.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString().replace(/\+/g, "%20");
}

export type TokenSet = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
};

type TokenResponse = {
  token_type?: string;
  expires_in?: number;
  access_token?: string;
  refresh_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
};

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
}

async function requestToken(
  clientId: string,
  clientSecret: string,
  params: URLSearchParams,
): Promise<TokenSet> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicAuth(clientId, clientSecret),
    },
    body: params,
  });
  const raw = await response.text();
  let payload: TokenResponse;
  try {
    payload = JSON.parse(raw) as TokenResponse;
  } catch {
    throw new Error(`X 令牌接口返回了无法解析的内容（HTTP ${response.status}）。`);
  }
  if (!response.ok || !payload.access_token) {
    const detail = payload.error_description || payload.error || `HTTP ${response.status}`;
    throw new Error(`X 令牌交换失败：${detail}`);
  }
  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 7200;
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: payload.scope ?? OAUTH_SCOPES.join(" "),
  };
}

export function exchangeAuthorizationCode(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<TokenSet> {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    client_id: input.clientId,
  });
  return requestToken(input.clientId, input.clientSecret, params);
}

export function refreshAccessToken(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<TokenSet> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.clientId,
  });
  return requestToken(input.clientId, input.clientSecret, params);
}
