import { rewriteForHotdata } from "./rewrites";

export type HotdataClientOptions = {
  /** Hotdata API key, sent as a Bearer token. */
  apiKey: string;
  /** API base URL. Defaults to https://api.hotdata.dev/v1 */
  apiUrl?: string;
  workspaceId: string;
  /** Database id queries run inside (X-Database-Id). */
  databaseId: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
};

export type HotdataQueryResponse = {
  columns: string[];
  rows: unknown[][];
  row_count: number;
  total_row_count?: number;
  execution_time_ms?: number;
  query_run_id?: string;
};

export type HotdataQueryArgs = {
  query: string;
  format?: string;
  query_params?: Record<string, unknown>;
  abort_signal?: AbortSignal;
};

const DEFAULT_API_URL = "https://api.hotdata.dev/v1";

export class HotdataQueryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "HotdataQueryError";
  }
}

const quoteIdent = (v: unknown) => `"${String(v).replace(/"/g, '""')}"`;

/** Hotdata does not bind `{x:Identifier}` params, so inline them quoted. */
export function inlineIdentifierParams(
  sql: string,
  params: Record<string, unknown>,
): { sql: string; params: Record<string, unknown> } {
  const rest = { ...params };
  const out = sql.replace(/\{(\w+):Identifier\}/g, (_m, k: string) => {
    const v = rest[k];
    delete rest[k];
    return quoteIdent(v);
  });
  return { sql: out, params: rest };
}

const chLiteral = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(chLiteral).join(", ")}]`
    : typeof v === "string"
      ? `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`
      : String(v);

/** Hotdata binds array params from their ClickHouse literal text, not JSON arrays. */
export function encodeParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).map(([k, v]) => [
      k,
      Array.isArray(v) ? chLiteral(v) : v,
    ]),
  );
}

/**
 * Subset of @clickhouse/client's ResultSet that Langfuse's query helpers use:
 * json(), text(), query_id and response_headers.
 */
export class HotdataResultSet {
  readonly query_id: string;
  readonly response_headers: Record<string, string>;

  constructor(
    private readonly res: HotdataQueryResponse,
    private readonly format: string,
  ) {
    this.query_id = res.query_run_id ?? "";
    this.response_headers = {};
  }

  private objects(): Record<string, unknown>[] {
    const { columns, rows } = this.res;
    return rows.map((r) =>
      Object.fromEntries(columns.map((c, i) => [c, r[i]] as const)),
    );
  }

  async json<T = unknown>(): Promise<T> {
    if (this.format === "JSONEachRow") return this.objects() as T;
    if (this.format === "JSONCompactEachRow") return this.res.rows as T;
    const data = this.format === "JSONCompact" ? this.res.rows : this.objects();
    return {
      meta: this.res.columns.map((name) => ({ name })),
      data,
      rows: this.res.row_count,
      rows_before_limit_at_least: this.res.total_row_count,
    } as T;
  }

  async text(): Promise<string> {
    if (this.format.endsWith("EachRow")) {
      return (await this.json<unknown[]>())
        .map((r) => JSON.stringify(r))
        .join("\n");
    }
    return JSON.stringify(await this.json());
  }

  async close(): Promise<void> {}
}

/**
 * Runs Langfuse's ClickHouse SQL on Hotdata with the server-side
 * `dialect: "clickhouse"` transpiler. `{name:Type}` placeholders are bound
 * server-side. Read path only: insert/command/exec are not implemented.
 */
export class HotdataClient {
  private readonly apiUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HotdataClientOptions) {
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async close(): Promise<void> {}

  // Read path only: writes are not implemented yet, so fail loudly instead of
  // silently dropping data.
  private unsupported(op: string): never {
    throw new HotdataQueryError(
      `Hotdata backend does not support ${op} yet (read path only)`,
      501,
      "NOT_IMPLEMENTED",
    );
  }
  async insert(_args?: unknown): Promise<never> {
    return this.unsupported("insert");
  }
  async command(_args?: unknown): Promise<never> {
    return this.unsupported("command");
  }
  async exec(_args?: unknown): Promise<never> {
    return this.unsupported("exec");
  }

  private async post(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<HotdataQueryResponse> {
    const res = await this.fetchImpl(`${this.apiUrl}/query`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
        "Content-Type": "application/json",
        "X-Workspace-Id": this.options.workspaceId,
        "X-Database-Id": this.options.databaseId,
      },
      body: JSON.stringify(body),
      signal,
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || json.error) {
      throw new HotdataQueryError(
        json?.error?.message ?? `Hotdata query failed (HTTP ${res.status})`,
        res.status,
        json?.error?.code,
      );
    }
    return json as HotdataQueryResponse;
  }

  async query({
    query,
    format = "JSON",
    query_params = {},
    abort_signal,
  }: HotdataQueryArgs): Promise<HotdataResultSet> {
    const inlined = inlineIdentifierParams(query, query_params);
    const res = await this.post(
      {
        sql: rewriteForHotdata(inlined.sql),
        dialect: "clickhouse",
        params: encodeParams(inlined.params),
      },
      abort_signal,
    );
    return new HotdataResultSet(res, format);
  }
}
