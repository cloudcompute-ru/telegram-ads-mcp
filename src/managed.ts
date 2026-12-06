import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Deliberately independent of the standalone catalog, policy, audit and Code Mode.
export const MANAGED_ORIGIN = "https://promoteapi.telegram.org";
export const MANAGED_TOOLS = [
  "tg_get_account",
  "tg_list_ads",
  "tg_get_ads",
  "tg_get_stats",
  "tg_get_report",
] as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const adId = z.number().int().positive().safe();
const amount = z.number().finite().nonnegative();
const currency = z.enum(["EUR", "TON", "XTR"]);
export const accountSchema = z.object({
  account_id: id,
  currency,
  remaining_budget: amount.optional(),
  ads_budget: amount.optional(),
  spent_budget: amount.optional(),
});
export const adSchema = z.object({
  ad_id: adId,
  currency,
  placement: z.enum(["channel_post", "bot_banner", "search_result", "video_banner"]),
  is_paused: z.boolean().optional(),
  status: z
    .enum(["stopped", "ready_for_review", "on_review", "declined", "active", "on_hold"])
    .optional(),
  spent_budget: amount.optional(),
  remaining_budget: amount.optional(),
  views: amount.optional(),
  clicks: amount.optional(),
  actions: amount.optional(),
});
const statSchema = z.object({
  from_time: z.number().int(),
  to_time: z.number().int(),
  views: amount,
  opens: amount,
  clicks: amount,
  actions: amount,
  currency,
  spent_budget: amount,
});
const reportSchema = z.object({
  ad_id: adId,
  views: amount.optional(),
  opens: amount.optional(),
  clicks: amount.optional(),
  actions: amount.optional(),
  currency,
  spent_budget: amount,
});
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(v);
    return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === v;
  });
const inputs = {
  tg_get_account: z.object({}).strict(),
  tg_list_ads: z
    .object({
      offset: z.string().min(1).max(256).optional(),
      limit: z.number().int().min(1).max(100).default(50),
    })
    .strict(),
  tg_get_ads: z.object({ ad_ids: z.array(adId).min(1).max(100) }).strict(),
  tg_get_stats: z.object({ from: date, to: date, ad_id: adId.optional() }).strict(),
  tg_get_report: z
    .object({ year: z.number().int().min(2024).max(2100), month: z.number().int().min(1).max(12) })
    .strict(),
};
const methods = new Set([
  "getCurrentAccount",
  "getAdsList",
  "getAdsById",
  "getAccountStats",
  "getAdStats",
  "getAccountReport",
]);
export class ManagedError extends Error {
  constructor(
    public readonly code: string,
    public readonly reason?: string,
  ) {
    super(code);
  }
}
export interface ManagedOptions {
  token: string;
  accountId: string;
  fetch?: typeof globalThis.fetch;
}

export function managedOptions(env: NodeJS.ProcessEnv = process.env): ManagedOptions {
  // Only the host supplies these. No token files, command-line tokens, alternate origins or audit logs.
  return { token: env.TELEGRAM_ADS_TOKEN ?? "", accountId: env.TG_ADS_ACCOUNT_ID ?? "" };
}

export class ManagedReader {
  protected readonly token: string;
  protected readonly accountId: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  constructor(options: ManagedOptions) {
    if (
      !options.token ||
      options.token.length > 4096 ||
      /[\r\n]/.test(options.token) ||
      !id.safeParse(options.accountId).success
    )
      throw new ManagedError("NOT_CONFIGURED");
    this.token = options.token;
    this.accountId = options.accountId;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
  protected readonly allowedMethods: ReadonlySet<string> = methods;
  protected async request(
    method: string,
    params: Record<string, unknown> = {},
    mutation = false,
  ): Promise<unknown> {
    if (!this.allowedMethods.has(method)) throw new ManagedError("TOOL_NOT_ALLOWED");
    try {
      const response = await this.fetchImpl(`${MANAGED_ORIGIN}/${method}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(params),
      });
      if ([401, 403].includes(response.status)) throw new ManagedError("RECONNECT_REQUIRED");
      if (response.status === 429) throw new ManagedError("RATE_LIMITED");
      if (!response.ok && (!mutation || response.status >= 500))
        throw new ManagedError("UPSTREAM_ERROR");
      // Bound streamed data before JSON parsing; no vendor body enters errors or logs.
      const reader = response.body?.getReader();
      if (!reader) throw new ManagedError("INVALID_RESPONSE");
      let bytes = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 2 * 1024 * 1024) throw new ManagedError("RESPONSE_TOO_LARGE");
          chunks.push(value);
        }
      } finally {
        await reader.cancel();
      }
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new ManagedError("INVALID_RESPONSE");
      if (data.ok === false || !response.ok) {
        if (
          ["UNAUTHORIZED", "TOKEN_INVALID", "TOKEN_EXPIRED", "ACCESS_TOKEN_INVALID"].includes(
            String(data.error),
          )
        )
          throw new ManagedError("RECONNECT_REQUIRED");
        if (mutation) {
          const reason =
            typeof data.error === "string" &&
            /^[A-Z][A-Z0-9_]{1,79}$/.test(data.error) &&
            !data.error.includes(this.token)
              ? data.error
              : undefined;
          throw new ManagedError("API_REJECTED", reason);
        }
        throw new ManagedError("UPSTREAM_ERROR");
      }
      return "result" in data ? data.result : data;
    } catch (error) {
      if (error instanceof ManagedError) throw error;
      throw new ManagedError("UPSTREAM_ERROR");
    }
  }
  async execute(tool: string, args: unknown): Promise<Record<string, unknown>> {
    if (!MANAGED_TOOLS.includes(tool as (typeof MANAGED_TOOLS)[number]))
      throw new ManagedError("TOOL_NOT_ALLOWED");
    const name = tool as keyof typeof inputs;
    const parsed = inputs[name].safeParse(args);
    if (!parsed.success) throw new ManagedError("INVALID_ARGUMENT");
    let from = 0,
      to = 0;
    if (name === "tg_get_stats") {
      const range = inputs.tg_get_stats.parse(args);
      from = Date.parse(range.from) / 1000;
      to = Date.parse(range.to) / 1000;
      if (to <= from || to - from > 366 * 86400) throw new ManagedError("INVALID_ARGUMENT");
    }
    try {
      // Check the token's account on every invocation; never infer agency access.
      const account = accountSchema.parse(await this.request("getCurrentAccount"));
      if (account.account_id !== this.accountId) throw new ManagedError("ACCOUNT_MISMATCH");
      let result: Record<string, unknown>;
      switch (name) {
        case "tg_get_account":
          result = { account };
          break;
        case "tg_list_ads": {
          const page = z
            .object({
              total_count: z.number().int().nonnegative(),
              ads: z.array(adSchema).max(100),
              next_offset: z.string().max(256).optional(),
            })
            .parse(
              await this.request("getAdsList", {
                ...parsed.data,
                account_id: this.accountId,
                return_target: false,
              }),
            );
          result = page;
          break;
        }
        case "tg_get_ads": {
          const input = inputs.tg_get_ads.parse(args);
          const ads = z
            .array(adSchema)
            .max(100)
            .parse(
              await this.request("getAdsById", {
                ...input,
                account_id: this.accountId,
                return_target: false,
              }),
            );
          if (ads.some((ad) => !input.ad_ids.includes(ad.ad_id)))
            throw new ManagedError("INVALID_RESPONSE");
          result = { ads };
          break;
        }
        case "tg_get_stats": {
          const input = inputs.tg_get_stats.parse(args);
          const series = z
            .array(statSchema)
            .max(1000)
            .parse(
              await this.request(input.ad_id ? "getAdStats" : "getAccountStats", {
                account_id: this.accountId,
                ...(input.ad_id ? { ad_id: input.ad_id } : {}),
                from_time: from,
                to_time: to,
                interval: 86400,
              }),
            );
          if (
            series.some(
              (row) => row.from_time < from || row.to_time > to || row.to_time <= row.from_time,
            )
          )
            throw new ManagedError("INVALID_RESPONSE");
          result = { from: input.from, to: input.to, interval: 86400, timezone: "UTC", series };
          break;
        }
        case "tg_get_report":
          result = {
            ...parsed.data,
            items: z
              .array(reportSchema)
              .max(10000)
              .parse(
                await this.request("getAccountReport", {
                  ...parsed.data,
                  account_id: this.accountId,
                }),
              ),
          };
          break;
      }
      // Defense in depth for a provider reflecting the credential in a cursor/identifier.
      const encoded = JSON.stringify(result);
      if (encoded.includes(JSON.stringify(this.token).slice(1, -1)))
        throw new ManagedError("INVALID_RESPONSE");
      return result;
    } catch (error) {
      if (error instanceof ManagedError) throw error;
      throw new ManagedError("INVALID_RESPONSE");
    }
  }
}
export function createManagedServer(options: ManagedOptions): McpServer {
  const reader = new ManagedReader(options);
  const server = new McpServer(
    { name: "telegram-ads-managed", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  for (const name of MANAGED_TOOLS) {
    server.registerTool(
      name,
      {
        description:
          "Read the host-bound Telegram Ads account. Daily dates are UTC, from inclusive and to exclusive; monetary values retain their currency. No search terms or targeting are returned.",
        inputSchema: inputs[name],
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      async (args: unknown) => {
        try {
          return {
            content: [
              { type: "text" as const, text: JSON.stringify(await reader.execute(name, args)) },
            ],
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error instanceof ManagedError ? error.code : "INTERNAL_ERROR",
              },
            ],
          };
        }
      },
    );
  }
  return server;
}
