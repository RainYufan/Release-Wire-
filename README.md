# 发布播报（Release Wire）

Release Wire turns a published GitHub release into a short post on X.

发布播报接收 GitHub Release 的 webhook，按模板写成一条短帖，发到已连接的 X 账号。面板可以预览文案，也可以用内置示例走一遍发布。未填写 X 应用凭证时以演示模式运行，不会向 X 发帖。

## 本地运行

需要 Node.js 20 或更高版本。

```bash
npm install
cp .env.example .env
npm start
```

在 `.env` 里填入 [X 开发者控制台](https://console.x.com) 的 OAuth 2.0 机密客户端凭证：`X_CLIENT_ID`、`X_CLIENT_SECRET`，以及用于加密本地令牌的 `APP_SECRET`。默认打开 `http://127.0.0.1:3000`。开发时可用 `npm run dev`。

在 X 应用中把回调地址设为 `{APP_BASE_URL}/oauth/callback`（本地为 `http://127.0.0.1:3000/oauth/callback`）。GitHub webhook 指向 `{APP_BASE_URL}/webhooks/github`，密钥与 `GITHUB_WEBHOOK_SECRET` 相同。

## 生产环境

可以部署到 Railway。

- `APP_BASE_URL` 设为对外站点根地址（不要末尾斜杠），并与 X 应用里登记的 OAuth 回调一致：`{APP_BASE_URL}/oauth/callback`。
- 令牌写在 `DATA_DIR`（默认 `./data`）。在 Railway 上把它指到持久卷，例如 `/data`。不要提交 `data/state.json`。
- `APP_SECRET` 加密磁盘上的 X 令牌。`GITHUB_WEBHOOK_SECRET` 校验 webhook 签名。可选 `DASHBOARD_PASSWORD` 保护面板；读取私有仓库的 Release 时再设置 `GITHUB_TOKEN`。
- 凭证只放在环境变量或本机 `.env`。不要提交 `.env`、Client Secret、`APP_SECRET` 或访问令牌。
