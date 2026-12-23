export type Env = {
  port: number;
  /** Postgres connection string (the Neon project's pooled URL). */
  databaseUrl: string;
  /** Where browsers reach this relayer, without a trailing slash: photo URLs are built on it. */
  publicUrl: string;
  contractId: string;
  nearRpcUrl: string;
  allowedOrigin: string;
  /** Absent when no NEAR AI key is set; POST /assistant then answers 503. */
  nearAiApiKey: string | null;
};

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name];
  if (!value) throw new Error(`missing env var ${name}`);
  return value;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return {
    port: Number(source.PORT ?? 8787),
    databaseUrl: required(source, "DATABASE_URL"),
    publicUrl: required(source, "PUBLIC_URL").replace(/\/+$/, ""),
    contractId: required(source, "CONTRACT_ID"),
    nearRpcUrl: required(source, "NEAR_RPC_URL"),
    allowedOrigin: required(source, "ALLOWED_ORIGIN"),
    nearAiApiKey: source.NEAR_AI_API_KEY || null,
  };
}
