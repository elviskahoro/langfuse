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

/** Logical key per Langfuse table (the part of the ClickHouse ORDER BY that identifies a row). */
export const HOTDATA_TABLE_KEYS: Record<string, string[]> = {
  traces: ["project_id", "id"],
  observations: ["project_id", "id"],
  scores: ["project_id", "id"],
  dataset_run_items_rmt: ["project_id", "id"],
  blob_storage_file_log: ["project_id", "id"],
  events_full: ["project_id", "trace_id", "span_id"],
  events_core: ["project_id", "trace_id", "span_id"],
  audit_logs: ["id"],
};

/** Missing columns become null in a full-row upsert; present values (including `{}` and `[]`) pass through. */
const missingToNull = (v: unknown): unknown =>
  v === undefined || v === null ? null : v;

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
 * server-side. Inserts go up as loads; `command`/`exec` (deletes, updates —
 * `DELETE FROM ... WHERE` and `ALTER TABLE ... DELETE/UPDATE WHERE`, live
 * since hotdata-dev/cli#431) run through the same query path. DDL has no
 * Hotdata counterpart and fails server-side.
 */
export class HotdataClient {
  private readonly apiUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HotdataClientOptions) {
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async close(): Promise<void> {}

  /** Table columns, from information_schema; cached because upserts need full rows. */
  private columnCache = new Map<string, string[] | null>();
  private async columnsOf(
    table: string,
    signal?: AbortSignal,
  ): Promise<string[] | null> {
    if (this.columnCache.has(table)) return this.columnCache.get(table)!;
    const res = await this.post(
      {
        sql: `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table.replace(/'/g, "''")}' ORDER BY ordinal_position`,
      },
      signal,
    );
    const cols = res.rows.length ? res.rows.map((r) => String(r[0])) : null;
    if (cols) this.columnCache.set(table, cols);
    return cols;
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.options.apiKey}`,
      "Content-Type": "application/json",
      "X-Workspace-Id": this.options.workspaceId,
      "X-Database-Id": this.options.databaseId,
    };
  }

  private async hotdataJson<T>(
    path: string,
    body: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method: "POST",
      headers: { ...this.authHeaders(), ...extra },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      throw new HotdataQueryError(
        json?.error?.message ?? `Hotdata request failed (HTTP ${res.status})`,
        res.status,
        json?.error?.code,
      );
    }
    return json as T;
  }

  /** Upload NDJSON rows and return the finalized upload id. */
  private async uploadRows(rows: Record<string, unknown>[]): Promise<string> {
    const bytes = new TextEncoder().encode(
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const up = await this.hotdataJson<{
      upload_id: string;
      url: string;
      headers?: Record<string, string>;
      finalize_token: string;
    }>("/uploads", {
      content_type: "application/x-ndjson",
      declared_size_bytes: bytes.length,
    });
    const put = await this.fetchImpl(up.url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/x-ndjson",
        ...(up.headers ?? {}),
      },
      body: bytes,
    });
    if (!put.ok)
      throw new HotdataQueryError(
        `upload failed (HTTP ${put.status})`,
        put.status,
        "UPLOAD_FAILED",
      );
    await this.hotdataJson(
      `/uploads/${up.upload_id}/finalize`,
      {},
      { "x-upload-finalize-token": up.finalize_token },
    );
    return up.upload_id;
  }

  private loadsPath(table: string) {
    return `/databases/${this.options.databaseId}/schemas/public/tables/${encodeURIComponent(table)}/loads`;
  }

  /** Delete rows by the table's logical key (pass objects that contain the key columns). */
  async deleteByKey(table: string, rows: Record<string, unknown>[]) {
    const key = HOTDATA_TABLE_KEYS[table];
    if (!key) throw new Error(`no key known for table ${table}`);
    if (!rows.length) return;
    await this.hotdataJson(this.loadsPath(table), {
      upload_id: await this.uploadRows(
        rows.map((r) => Object.fromEntries(key.map((k) => [k, r[k]]))),
      ),
      format: "json",
      mode: "delete",
      key,
    });
  }

  /**
   * Create a table with typed columns: load one fully populated sample row
   * (`replace`), then delete it by key. Does nothing if the table exists.
   */
  async bootstrapTable(
    table: string,
    sample: Record<string, unknown>,
  ): Promise<boolean> {
    if (await this.columnsOf(table)) return false;
    const key = HOTDATA_TABLE_KEYS[table];
    await this.hotdataJson(this.loadsPath(table), {
      upload_id: await this.uploadRows([sample]),
      format: "json",
      mode: "replace",
    });
    if (key) {
      await this.hotdataJson(this.loadsPath(table), {
        upload_id: await this.uploadRows([
          Object.fromEntries(key.map((k) => [k, sample[k]])),
        ]),
        format: "json",
        mode: "delete",
        key,
      });
    }
    this.columnCache.delete(table);
    return true;
  }

  /**
   * ClickHouse `insert` as a Hotdata load: rows go up as NDJSON, then are
   * upserted by the table's logical key (ReplacingMergeTree semantics: the last
   * row for a key wins). The first load into a missing table creates it
   * (`replace`), with types detected from the data.
   */
  async insert({
    table,
    values,
  }: {
    table: string;
    values: Record<string, unknown>[];
    format?: string;
    [k: string]: unknown;
  }): Promise<{ executed: boolean; query_id: string }> {
    if (!values.length) return { executed: true, query_id: "" };
    const key = HOTDATA_TABLE_KEYS[table];
    const existing = await this.columnsOf(table);
    // A full-row upsert must include every column; missing ones become null.
    const cols = existing ?? [
      ...new Set(values.flatMap((v) => Object.keys(v))),
    ];
    const dedup = new Map<string, Record<string, unknown>>();
    for (const v of values) {
      const row = Object.fromEntries(cols.map((c) => [c, missingToNull(v[c])]));
      dedup.set(
        key
          ? key.map((k) => String(row[k])).join("\u0000")
          : String(dedup.size),
        row,
      );
    }
    const ndjson =
      [...dedup.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
    const bytes = new TextEncoder().encode(ndjson);
    const up = await this.hotdataJson<{
      upload_id: string;
      url: string;
      headers?: Record<string, string>;
      finalize_token: string;
    }>("/uploads", {
      content_type: "application/x-ndjson",
      declared_size_bytes: bytes.length,
    });
    const put = await this.fetchImpl(up.url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/x-ndjson",
        ...(up.headers ?? {}),
      },
      body: bytes,
    });
    if (!put.ok)
      throw new HotdataQueryError(
        `upload failed (HTTP ${put.status})`,
        put.status,
        "UPLOAD_FAILED",
      );
    await this.hotdataJson(
      `/uploads/${up.upload_id}/finalize`,
      {},
      { "x-upload-finalize-token": up.finalize_token },
    );
    await this.hotdataJson(
      `/databases/${this.options.databaseId}/schemas/public/tables/${encodeURIComponent(table)}/loads`,
      existing && key
        ? { upload_id: up.upload_id, format: "json", mode: "upsert", key }
        : {
            upload_id: up.upload_id,
            format: "json",
            mode: existing ? "append" : "replace",
          },
    );
    this.columnCache.delete(table);
    return { executed: true, query_id: up.upload_id };
  }

  /**
   * ClickHouse `command` as a Hotdata query: deletes and updates run through
   * the same `POST /v1/query` path as reads (`DELETE FROM ... WHERE`, and
   * `ALTER TABLE ... DELETE/UPDATE WHERE` since hotdata-dev/cli#431). DDL
   * fails loudly server-side; Hotdata has no ClickHouse migrations.
   */
  async command({
    query,
    query_params = {},
    abort_signal,
  }: {
    query: string;
    query_params?: Record<string, unknown>;
    abort_signal?: AbortSignal;
    [k: string]: unknown;
  }): Promise<{ query_id: string }> {
    const inlined = inlineIdentifierParams(query, query_params);
    const res = await this.post(
      {
        sql: rewriteForHotdata(inlined.sql),
        dialect: "clickhouse",
        params: encodeParams(inlined.params),
      },
      abort_signal,
    );
    return { query_id: res.query_run_id ?? "" };
  }

  async exec(args: {
    query: string;
    query_params?: Record<string, unknown>;
    abort_signal?: AbortSignal;
    [k: string]: unknown;
  }): Promise<{ query_id: string }> {
    return this.command(args);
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
