export type ReleaseInfo = {
  repo: string;
  version: string;
  title: string;
  body: string;
  url: string;
  draft: boolean;
  prerelease: boolean;
};

export type DeliverySource = "webhook" | "sample" | "github" | "paste";

export type DeliveryStatus =
  | "preview"
  | "pending"
  | "publishing"
  | "published"
  | "failed"
  | "ignored";

export type SignatureState = "valid" | "invalid" | "not_applicable";

export type Delivery = {
  id: string;
  createdAt: string;
  source: DeliverySource;
  githubDeliveryId?: string;
  action?: string;
  repo: string;
  version: string;
  title: string;
  url: string;
  text: string;
  weight: number;
  truncated: boolean;
  signature: SignatureState;
  status: DeliveryStatus;
  ignoreReason?: string;
  xPostId?: string;
  error?: string;
  publishedAt?: string;
};

export type Settings = {
  repo: string;
  template: string;
  includePrereleases: boolean;
  autoPublish: boolean;
};

export type Account = {
  id: string;
  username: string;
  name: string;
  profileImageUrl?: string;
};

export type ConnectionMode = "demo" | "awaiting_connection" | "live";
