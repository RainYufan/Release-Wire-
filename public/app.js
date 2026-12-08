const $ = (id) => document.getElementById(id);

const MODE_COPY = {
  demo: {
    title: "演示模式",
    body: "没有配置 X 应用凭证。预览使用你提供的 Release 或内置示例，正文只在本地生成。这个模式不会调用 X。",
  },
  awaiting_connection: {
    title: "待连接",
    body: "X 应用凭证已就绪。连接将要发帖的机器人账号之后，发布按钮才会生效。",
  },
  live: {
    title: "已连接 · 实时",
    body: "下面的账号来自 GET /2/users/me。只有你在对话框里输入「发布」之后，才会调用 POST /2/tweets。",
  },
};

const SOURCE_LABEL = {
  sample: "示例",
  github: "GitHub",
  paste: "粘贴",
  webhook: "Webhook",
};

const STATUS_LABEL = {
  preview: "预览",
  pending: "待发布",
  publishing: "发布中",
  published: "已发布",
  failed: "失败",
  ignored: "已忽略",
};

let state = null;
let publishId = null;

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data.loginRequired) {
    showLogin();
    const error = new Error(data.error || "需要登录控制台。");
    error.loginRequired = true;
    throw error;
  }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function showLogin() {
  $("boot").hidden = true;
  $("app").hidden = true;
  $("login").hidden = false;
}

function showApp() {
  $("boot").hidden = true;
  $("login").hidden = true;
  $("app").hidden = false;
}

function setNotice(text) {
  const node = $("notice");
  node.hidden = !text;
  node.textContent = text || "";
}

function render() {
  if (!state) return;
  showApp();
  const copy = MODE_COPY[state.mode] || MODE_COPY.demo;
  const banner = $("mode-banner");
  banner.className = `banner ${state.mode}`;
  banner.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = copy.title;
  const body = document.createElement("span");
  body.textContent = copy.body;
  banner.append(title, body);

  $("callback-url").textContent = state.callbackUrl;
  $("webhook-url").textContent = state.webhookUrl;
  $("webhook-secret").textContent = state.webhookSecretConfigured
    ? "已配置。页面不显示密钥，它与 GITHUB_WEBHOOK_SECRET 相同。"
    : "尚未配置。在设置 GITHUB_WEBHOOK_SECRET 之前，Webhook 会被拒绝。";

  const connect = $("connect");
  const hint = $("connect-hint");
  const account = $("account");
  account.replaceChildren();
  if (state.mode === "live" && state.account) {
    account.hidden = false;
    if (state.account.profileImageUrl && state.account.profileImageUrl.startsWith("https://")) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = state.account.profileImageUrl;
      account.append(img);
    }
    const who = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = state.account.name;
    const handle = document.createElement("div");
    handle.textContent = `@${state.account.username}`;
    who.append(name, handle);
    account.append(who);
    connect.hidden = true;
    $("disconnect").hidden = false;
    hint.textContent = "断开连接会从这台服务器删除已加密的令牌。";
  } else {
    account.hidden = true;
    connect.hidden = false;
    $("disconnect").hidden = true;
    const can = state.canConnect;
    connect.classList.toggle("disabled", !can);
    connect.tabIndex = can ? 0 : -1;
    if (state.mode === "demo") {
      hint.textContent = "要离开演示模式，在环境变量里填上 X_CLIENT_ID 和 X_CLIENT_SECRET，并设置 APP_SECRET。";
    } else if (!state.appSecretConfigured) {
      hint.textContent = "已发现 X 应用凭证。连接前还需要 APP_SECRET，用来加密保存令牌。";
    } else {
      hint.textContent = "将跳转到 X 的授权页。请用专用机器人账号登录。";
    }
  }

  $("repo").value = state.settings.repo;
  $("template").value = state.settings.template;
  $("include-prereleases").checked = state.settings.includePrereleases;
  $("auto-publish").checked = state.settings.autoPublish;
}

function slip(delivery, sample) {
  const node = $("preview");
  node.hidden = false;
  node.replaceChildren();
  node.append(metaRow(delivery, sample));
  const pre = document.createElement("pre");
  pre.textContent = delivery.text || "（没有正文）";
  node.append(pre);
  const weight = document.createElement("p");
  weight.className = "fine";
  weight.textContent = `加权长度 ${delivery.weight} / 280${delivery.truncated ? " · 已缩短以便放进标准长度" : ""}`;
  node.append(weight);
  if (delivery.status === "preview" || delivery.status === "pending" || delivery.status === "failed") {
    node.append(publishButton(delivery));
  }
}

function metaRow(delivery, sample) {
  const row = document.createElement("div");
  row.className = "meta";
  const source = document.createElement("span");
  source.className = `pill ${sample || delivery.source === "sample" ? "sample" : ""}`;
  source.textContent = sample || delivery.source === "sample" ? "示例数据" : SOURCE_LABEL[delivery.source] || delivery.source;
  const status = document.createElement("span");
  status.className = `pill ${delivery.status}`;
  status.textContent = STATUS_LABEL[delivery.status] || delivery.status;
  row.append(source, status);
  if (delivery.version) {
    const version = document.createElement("span");
    version.textContent = `${delivery.repo} ${delivery.version}`;
    row.append(version);
  }
  return row;
}

function publishButton(delivery) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "danger";
  button.textContent = state?.mode === "live" ? "发布这条" : "发布这条（需要已连接的账号）";
  button.disabled = state?.mode !== "live";
  button.addEventListener("click", () => openPublish(delivery));
  return button;
}

function openPublish(delivery) {
  if (state?.mode !== "live") {
    setNotice("当前不能发帖。演示模式和未连接状态只会保留预览。");
    return;
  }
  publishId = delivery.id;
  $("publish-target").textContent = `将以 @${state.account?.username || "已连接账号"} 发布 ${delivery.repo} ${delivery.version}。`;
  $("publish-preview").textContent = delivery.text;
  $("publish-confirm").value = "";
  $("publish-error").hidden = true;
  $("publish-dialog").showModal();
  $("publish-confirm").focus();
}

async function loadDeliveries() {
  const data = await api("/api/deliveries");
  const root = $("deliveries");
  root.replaceChildren();
  if (!data.deliveries.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "还没有记录。可以先预览示例 Release。";
    root.append(empty);
    return;
  }
  for (const delivery of data.deliveries) {
    const entry = document.createElement("article");
    entry.className = "entry";
    const when = document.createElement("div");
    when.className = "meta";
    const time = document.createElement("time");
    time.dateTime = delivery.createdAt;
    time.textContent = new Date(delivery.createdAt).toLocaleString("zh-CN", { hour12: false });
    when.append(time);
    entry.append(metaRow(delivery), when);
    if (delivery.text) {
      const pre = document.createElement("pre");
      pre.textContent = delivery.text;
      entry.append(pre);
    }
    if (delivery.ignoreReason) {
      const reason = document.createElement("p");
      reason.className = "fine";
      reason.textContent = delivery.ignoreReason;
      entry.append(reason);
    }
    if (delivery.error) {
      const error = document.createElement("p");
      error.className = "error";
      error.textContent = delivery.error;
      entry.append(error);
    }
    if (delivery.xPostId) {
      const id = document.createElement("p");
      id.className = "fine";
      id.textContent = `帖子 id ${delivery.xPostId}`;
      entry.append(id);
    }
    if (["preview", "pending", "failed"].includes(delivery.status) && delivery.text) {
      entry.append(publishButton(delivery));
    }
    root.append(entry);
  }
}

async function load() {
  state = await api("/api/status");
  render();
  await loadDeliveries();
}

async function preview(source, extra = {}) {
  const data = await api("/api/preview", {
    method: "POST",
    body: JSON.stringify({ source, ...extra }),
  });
  slip(data.delivery, data.sample);
  await loadDeliveries();
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").hidden = true;
  try {
    await api("/api/session", {
      method: "POST",
      body: JSON.stringify({ password: $("password").value }),
    });
    await load();
  } catch (error) {
    if (error.loginRequired) return;
    $("login-error").hidden = false;
    $("login-error").textContent = error.message;
  }
});

$("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = $("settings-message");
  message.hidden = true;
  try {
    const saved = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        repo: $("repo").value.trim(),
        template: $("template").value,
        includePrereleases: $("include-prereleases").checked,
        autoPublish: $("auto-publish").checked,
        confirmAutoPublish: $("auto-confirm").value.trim(),
      }),
    });
    state.settings = saved.settings;
    render();
    message.className = "hint";
    message.hidden = false;
    message.textContent = "已保存。";
  } catch (error) {
    message.className = "error";
    message.hidden = false;
    message.textContent = error.message;
  }
});

$("preview-sample").addEventListener("click", () => preview("sample").catch((error) => setNotice(error.message)));
$("preview-github").addEventListener("click", () =>
  preview("github", { tag: $("tag").value.trim() }).catch((error) => setNotice(error.message)),
);
$("preview-paste").addEventListener("click", () =>
  preview("paste", { payload: $("paste").value }).catch((error) => setNotice(error.message)),
);

$("disconnect").addEventListener("click", async () => {
  if (!confirm("断开后需要重新授权才能发帖。")) return;
  await api("/api/disconnect", { method: "POST" });
  await load();
});

$("refresh").addEventListener("click", () => loadDeliveries().catch((error) => setNotice(error.message)));

$("copy-webhook").addEventListener("click", async () => {
  const url = $("webhook-url").textContent;
  try {
    await navigator.clipboard.writeText(url);
    setNotice("已复制 Webhook URL。");
  } catch {
    setNotice(url);
  }
});

$("publish-cancel").addEventListener("click", () => $("publish-dialog").close());
$("publish-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorNode = $("publish-error");
  errorNode.hidden = true;
  try {
    const result = await api(`/api/deliveries/${encodeURIComponent(publishId)}/publish`, {
      method: "POST",
      body: JSON.stringify({ confirm: $("publish-confirm").value.trim() }),
    });
    $("publish-dialog").close();
    setNotice(`已发布。帖子 id ${result.xPostId}`);
    await loadDeliveries();
  } catch (error) {
    errorNode.hidden = false;
    errorNode.textContent = error.message;
  }
});

const params = new URLSearchParams(location.search);
if (params.get("notice")) {
  setNotice(params.get("notice"));
  history.replaceState({}, "", location.pathname);
}

load().catch((error) => {
  if (error.loginRequired) return;
  $("boot").textContent = error.message;
});
