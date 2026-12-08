import { createApp } from "./app.js";
import { readEnv, xAppConfigured } from "./env.js";

const env = readEnv();
const app = await createApp(env);
app.listen(env.port, () => {
  const mode = xAppConfigured(env) ? "X app credentials found" : "demo mode (no X app credentials)";
  console.log(`Release Wire on ${env.baseUrl} — ${mode}`);
});
