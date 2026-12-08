import { createHmac, timingSafeEqual } from "node:crypto";
import type { ReleaseInfo } from "./types.js";

export function verifyGithubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const actual = Buffer.from(signatureHeader);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length) return false;
  return timingSafeEqual(actual, wanted);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseReleasePayload(payload: unknown, fallbackRepo = ""): ReleaseInfo | null {
  if (!isRecord(payload)) return null;
  const release = isRecord(payload.release) ? payload.release : payload;
  const repoFromEnvelope =
    isRecord(payload.repository) && typeof payload.repository.full_name === "string"
      ? payload.repository.full_name.trim()
      : "";
  const version = str(release.tag_name) || str(release.version);
  const title = str(release.name) || str(release.title) || version;
  const body = str(release.body);
  const url = str(release.html_url) || str(release.url);
  const repo = repoFromEnvelope || str(release.repo) || fallbackRepo.trim();
  if (!version && !title && !url && !body) return null;
  return {
    repo,
    version: version || title,
    title: title || version,
    body,
    url,
    draft: release.draft === true,
    prerelease: release.prerelease === true,
  };
}

export type ReleaseDecision =
  | { action: "ping" }
  | { action: "ignore"; reason: string; release?: ReleaseInfo }
  | { action: "announce"; release: ReleaseInfo };

export function decideRelease(input: {
  event: string | undefined;
  payload: unknown;
  configuredRepo: string;
  includePrereleases: boolean;
}): ReleaseDecision {
  const event = (input.event ?? "").trim().toLowerCase();
  if (event === "ping") return { action: "ping" };
  if (event !== "release") {
    return { action: "ignore", reason: `忽略事件 ${event || "unknown"}` };
  }

  const envelope = isRecord(input.payload) ? input.payload : {};
  const githubAction = str(envelope.action) || "unknown";
  const release = parseReleasePayload(input.payload, input.configuredRepo);
  if (githubAction !== "published") {
    return {
      action: "ignore",
      reason: `忽略 release 动作 ${githubAction}`,
      release: release ?? undefined,
    };
  }
  if (!release) return { action: "ignore", reason: "无法解析 Release" };
  if (release.draft) return { action: "ignore", reason: "草稿不会播报", release };
  if (release.prerelease && !input.includePrereleases) {
    return { action: "ignore", reason: "已跳过预发布版本", release };
  }

  const configured = input.configuredRepo.trim().toLowerCase();
  if (!configured) return { action: "ignore", reason: "尚未配置仓库", release };
  if (release.repo.toLowerCase() !== configured) {
    return {
      action: "ignore",
      reason: `仓库 ${release.repo || "（空）"} 与配置的 ${input.configuredRepo} 不一致`,
      release,
    };
  }
  return { action: "announce", release };
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function isRepoSlug(value: string): boolean {
  return REPO_PATTERN.test(value);
}

export async function fetchGithubRelease(
  repo: string,
  tag: string | undefined,
  token: string | undefined,
): Promise<ReleaseInfo> {
  if (!isRepoSlug(repo)) {
    throw new Error("仓库需要写成 owner/name。");
  }
  const [owner, name] = repo.split("/") as [string, string];
  const path = tag
    ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/tags/${encodeURIComponent(tag)}`
    : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/latest`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "release-wire",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`https://api.github.com${path}`, { headers });
  const raw = await response.text();
  if (!response.ok) {
    if (response.status === 404) {
      throw new Error("没有找到这个 Release。公开仓库可以直接拉取；私有仓库需要 GITHUB_TOKEN。");
    }
    throw new Error(`GitHub 返回 ${response.status}。`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("GitHub 返回的内容无法解析。");
  }
  const release = parseReleasePayload(payload, repo);
  if (!release) throw new Error("GitHub 返回的 Release 缺少可用字段。");
  if (!release.repo) release.repo = repo;
  return release;
}
