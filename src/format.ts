import type { ReleaseInfo } from "./types.js";

/**
 * Weighted length follows the public twitter-text v3 ranges so a standard
 * account stays inside 280: code points in the light ranges count as 1,
 * other code points count as 2, and each http(s) URL counts as 23.
 * Emoji sequences are counted per code point, which is slightly conservative.
 */
export const POST_WEIGHT_LIMIT = 280;
export const URL_WEIGHT = 23;

const LIGHT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];

export const DEFAULT_TEMPLATE = `{repo} {version} 已发布

{title}

{highlights}

发行说明 {url}`;

const URL_PATTERN = /https?:\/\/[^\s<]+/gi;
const TRAILING_URL_PUNCT = /[.,;:!?)\]}>\"']+$/;

export function codePointWeight(codePoint: number): number {
  for (const [start, end] of LIGHT_RANGES) {
    if (codePoint >= start && codePoint <= end) return 1;
  }
  return 2;
}

function weightPlain(text: string): number {
  let weight = 0;
  for (const char of text) {
    weight += codePointWeight(char.codePointAt(0) ?? 0);
  }
  return weight;
}

export function weightedLength(text: string): number {
  let weight = 0;
  let cursor = 0;
  URL_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const index = match.index ?? 0;
    const raw = match[0];
    const trimmed = raw.replace(TRAILING_URL_PUNCT, "");
    const url = trimmed.length > 0 ? trimmed : raw;
    const rest = raw.slice(url.length);
    weight += weightPlain(text.slice(cursor, index));
    weight += URL_WEIGHT;
    weight += weightPlain(rest);
    cursor = index + raw.length;
  }
  weight += weightPlain(text.slice(cursor));
  return weight;
}

function stripMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractHighlights(body: string, limit = 3): string[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const bullets: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/);
    if (!match?.[1]) continue;
    const text = stripMarkdown(match[1]);
    if (!text) continue;
    bullets.push(text);
    if (bullets.length >= limit) break;
  }
  if (bullets.length > 0) return bullets;

  const paragraph = stripMarkdown(
    lines
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("```"))
      .slice(0, 2)
      .join(" "),
  );
  if (!paragraph) return [];
  return [paragraph.length > 80 ? `${paragraph.slice(0, 79)}…` : paragraph];
}

function collapseBlank(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function render(
  release: ReleaseInfo,
  template: string,
  highlights: string[],
  title: string,
): string {
  const fields: Record<string, string> = {
    repo: release.repo,
    version: release.version,
    title,
    name: release.title || release.version,
    highlights: highlights.map((item) => `· ${item}`).join("\n"),
    url: release.url,
  };
  return collapseBlank(
    template.replace(/\{(repo|version|title|name|highlights|url)\}/g, (_match, key: string) => fields[key] ?? ""),
  );
}

function truncateToWeight(text: string, limit: number): string {
  if (weightedLength(text) <= limit) return text;
  const ellipsis = "…";
  const ellipsisWeight = codePointWeight(ellipsis.codePointAt(0) ?? 0);
  let weight = 0;
  let out = "";
  for (const char of text) {
    const charWeight = codePointWeight(char.codePointAt(0) ?? 0);
    if (weight + charWeight + ellipsisWeight > limit) break;
    out += char;
    weight += charWeight;
  }
  const trimmed = out.replace(/\s+$/u, "");
  return trimmed.length > 0 ? `${trimmed}${ellipsis}` : ellipsis;
}

function preserveUrl(text: string, url: string, limit: number): string {
  if (weightedLength(text) <= limit) return text;
  if (url && text.includes(url)) {
    const budget = limit - URL_WEIGHT - 1;
    if (budget >= 4) {
      const index = text.lastIndexOf(url);
      const prefix = text.slice(0, index).replace(/\s+$/u, "");
      const combined = `${truncateToWeight(prefix, budget)}\n${url}`;
      if (weightedLength(combined) <= limit) return combined;
    }
  }
  return truncateToWeight(text, limit);
}

export type FormattedPost = {
  text: string;
  weight: number;
  truncated: boolean;
};

export function formatReleasePost(
  release: ReleaseInfo,
  template: string,
  limit = POST_WEIGHT_LIMIT,
): FormattedPost {
  const source = template.trim() || DEFAULT_TEMPLATE;
  const highlights = extractHighlights(release.body, 3);
  const title = (release.title || release.version).trim();

  for (let count = highlights.length; count >= 0; count -= 1) {
    const text = render(release, source, highlights.slice(0, count), title);
    if (weightedLength(text) <= limit) {
      return {
        text,
        weight: weightedLength(text),
        truncated: count !== highlights.length,
      };
    }
  }

  const fitted = preserveUrl(render(release, source, [], title), release.url, limit);
  return {
    text: fitted,
    weight: weightedLength(fitted),
    truncated: true,
  };
}
