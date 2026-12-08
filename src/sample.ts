import type { ReleaseInfo } from "./types.js";

/** Fictional release used only for local preview. It is not a live repository. */
export const SAMPLE_RELEASE: ReleaseInfo = {
  repo: "example/northwind-ledger",
  version: "v2.3.0",
  title: "北风账本 2.3.0",
  body: [
    "## 这次更新",
    "",
    "- 导出 CSV 时保留小数精度",
    "- 修复跨月对账的时区偏移",
    "- 命令行增加 --dry-run",
    "",
    "详见发行说明。",
  ].join("\n"),
  url: "https://github.com/example/northwind-ledger/releases/tag/v2.3.0",
  draft: false,
  prerelease: false,
};

export function sampleWebhookPayload(): Record<string, unknown> {
  return {
    action: "published",
    release: {
      tag_name: SAMPLE_RELEASE.version,
      name: SAMPLE_RELEASE.title,
      body: SAMPLE_RELEASE.body,
      html_url: SAMPLE_RELEASE.url,
      draft: false,
      prerelease: false,
    },
    repository: {
      full_name: SAMPLE_RELEASE.repo,
    },
  };
}
