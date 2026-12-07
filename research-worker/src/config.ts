// The research worker's settings, all from the environment (run.sh sources the env file).

/** How the worker reaches the Dex Server. */
export interface DexSettings {
  /** The FlowService gRPC address, host:port. */
  readonly serverAddress: string;
  /** Whether the FlowService connection uses TLS; Dex Cloud does on :443. */
  readonly tls: boolean;
  /** API key exchange; absent for a local dexcli dev stack. */
  readonly apiKey: { readonly key: string; readonly tokenUrl: string; readonly serverId: string } | undefined;
  /** Research tasks at once; each runs one claude process. */
  readonly maxConcurrentTasks: number;
  readonly blobCacheDir: string | undefined;
}

/** How one research run is bounded and where its report goes. */
export interface ResearchSettings {
  readonly claudeBin: string;
  readonly timeoutMs: number;
  readonly maxTurns: number;
  readonly maxSearches: number;
  readonly maxBudgetUsd: number;
  readonly model: string | undefined;
  readonly heartbeatMs: number;
  readonly ghBin: string;
  /** owner/name of the repository that receives research/<slug>.md. */
  readonly repository: string;
  readonly baseBranch: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export function readResearchSettings(env: Env): ResearchSettings {
  const repository = env.ROADMAP_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    throw new Error(`ROADMAP_REPOSITORY must be owner/name, not ${repository}`);
  }
  return {
    claudeBin: env.CLAUDE_BIN || "claude",
    timeoutMs: positive(env, "RESEARCH_TIMEOUT_MS", 10 * 60_000),
    maxTurns: positive(env, "RESEARCH_MAX_TURNS", 8),
    maxSearches: positive(env, "RESEARCH_MAX_SEARCHES", 4),
    maxBudgetUsd: positive(env, "RESEARCH_MAX_BUDGET_USD", 2),
    model: env.RESEARCH_MODEL || undefined,
    heartbeatMs: positive(env, "RESEARCH_HEARTBEAT_MS", 60_000),
    ghBin: env.GH_BIN || "gh",
    repository,
    baseBranch: env.RESEARCH_BASE_BRANCH || "main",
  };
}

export function readDexSettings(env: Env): DexSettings {
  const serverAddress = env.DEX_FLOW_SERVICE_ADDRESS;
  if (!serverAddress) {
    throw new Error("set DEX_FLOW_SERVICE_ADDRESS, such as <serverID>.engine.dex.superdurable.io:443 or 127.0.0.1:8996");
  }
  const key = env.DEX_API_KEY;
  let apiKey: DexSettings["apiKey"];
  if (key) {
    if (!env.DEX_TOKEN_URL || !env.DEX_SERVER_ID) {
      throw new Error("DEX_API_KEY needs DEX_TOKEN_URL and DEX_SERVER_ID");
    }
    apiKey = { key, tokenUrl: env.DEX_TOKEN_URL, serverId: env.DEX_SERVER_ID };
  }
  const tls = env.DEX_FLOW_SERVICE_TLS === undefined || env.DEX_FLOW_SERVICE_TLS === "" ? serverAddress.endsWith(":443") : env.DEX_FLOW_SERVICE_TLS === "true";
  return {
    serverAddress,
    tls,
    apiKey,
    maxConcurrentTasks: positive(env, "RESEARCH_MAX_CONCURRENT", 2),
    blobCacheDir: env.DEX_BLOB_CACHE_DIR || undefined,
  };
}

function positive(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, not ${raw}`);
  }
  return value;
}
