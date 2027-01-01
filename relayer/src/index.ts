import { serve } from "@hono/node-server";
import { nearAiChat } from "./assistant.js";
import { createApp } from "./app.js";
import { loadEnv } from "./env.js";
import { rpcNearReader } from "./near.js";
import { pgStore } from "./pgStore.js";

const env = loadEnv();
// No verifyJwt: sign-in is NEAR wallet only, so a Google or email token answers 401.
const app = createApp({
  store: pgStore(env.databaseUrl, env.publicUrl),
  near: rpcNearReader(env.nearRpcUrl, env.contractId),
  allowedOrigin: env.allowedOrigin,
  chat: env.nearAiApiKey ? nearAiChat(env.nearAiApiKey) : undefined,
});

serve({ fetch: app.fetch, port: env.port }, ({ port }) => console.log(`relayer listening on ${port}`));
