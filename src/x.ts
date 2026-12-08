const API_ORIGIN = "https://api.x.com";

export type XUser = {
  id: string;
  username: string;
  name: string;
  profileImageUrl?: string;
};

type ErrorBody = {
  detail?: string;
  title?: string;
  errors?: Array<{ message?: string; detail?: string }>;
};

function errorMessage(status: number, raw: string): string {
  try {
    const body = JSON.parse(raw) as ErrorBody;
    const nested = body.errors?.map((item) => item.message || item.detail).find(Boolean);
    return nested || body.detail || body.title || `HTTP ${status}`;
  } catch {
    return raw.slice(0, 240) || `HTTP ${status}`;
  }
}

export async function getAuthenticatedUser(accessToken: string): Promise<XUser> {
  const url = new URL("/2/users/me", API_ORIGIN);
  url.searchParams.set("user.fields", "id,name,username,profile_image_url");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`读取已连接账号失败：${errorMessage(response.status, raw)}`);
  }
  const payload = JSON.parse(raw) as {
    data?: { id?: string; username?: string; name?: string; profile_image_url?: string };
  };
  const data = payload.data;
  if (!data?.id || !data.username) {
    throw new Error("GET /2/users/me 没有返回账号。");
  }
  const image = data.profile_image_url;
  return {
    id: data.id,
    username: data.username,
    name: data.name || data.username,
    profileImageUrl: image && image.startsWith("https://") ? image : undefined,
  };
}

export async function createPost(accessToken: string, text: string): Promise<{ id: string }> {
  const response = await fetch(new URL("/2/tweets", API_ORIGIN), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
  });
  const raw = await response.text();
  if (response.status !== 201) {
    throw new Error(`发帖失败：${errorMessage(response.status, raw)}`);
  }
  const payload = JSON.parse(raw) as { data?: { id?: string } };
  if (!payload.data?.id) throw new Error("POST /2/tweets 没有返回帖子 id。");
  return { id: payload.data.id };
}
