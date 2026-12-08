import { z } from "zod";
import { accountSchema, adSchema, ManagedError, ManagedReader } from "./managed.js";
import { assertMoney } from "./money.js";

const adId = z.number().int().positive().safe();
const money = z.number().finite().positive().max(1_000_000);
const currency = z.enum(["TON", "EUR", "XTR"]);
const key = z.string().uuid();
const target = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("search"),
      search_queries: z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .max(64)
            .refine((v) => [...v].every((c) => c.charCodeAt(0) > 31 && c.charCodeAt(0) !== 127)),
        )
        .min(1)
        .max(10),
    })
    .strict(),
  z
    .object({
      type: z.literal("channels"),
      channel_ids: z
        .array(
          z.union([
            z.number().int().positive().safe(),
            z.string().regex(/^@[A-Za-z][A-Za-z0-9_]{4,31}$/),
          ]),
        )
        .min(1)
        .max(100),
    })
    .strict(),
]);
export const campaignInputs = {
  tg_create_ad: z
    .object({
      request_key: key,
      currency,
      title: z
        .string()
        .min(1)
        .refine((v) => Buffer.byteLength(v) <= 128),
      text: z.string().min(1).max(160).optional(),
      promote_url: z
        .string()
        .url()
        .max(256)
        .refine((v) => {
          const u = new URL(v);
          return u.protocol === "https:" && !u.username && !u.password && !u.hash && !u.port;
        }),
      website_name: z.string().min(1).max(40).optional(),
      cpm: money,
      placement: z.enum(["search_result", "channel_post"]),
      target,
    })
    .strict()
    .refine((v) => (v.placement === "search_result") === (v.target.type === "search"))
    .refine((v) => v.placement === "search_result" || !!v.text)
    .refine((v) => new URL(v.promote_url).hostname === "t.me" || !!v.website_name),
  tg_increase_ad_budget: z
    .object({ request_key: key, ad_id: adId, currency, amount: money })
    .strict(),
  tg_reconcile_ad: z
    .object({
      request_key: key,
      ad_id: adId,
      currency,
      kind: z.enum(["create_ad", "increase_ad_budget", "set_ad_paused"]),
      before_total: z.number().finite().nonnegative().optional(),
      amount: money.optional(),
      is_paused: z.boolean().optional(),
    })
    .strict(),
  tg_set_ad_paused: z
    .object({ request_key: key, ad_id: adId, currency, is_paused: z.boolean() })
    .strict(),
};
const stateSchema = adSchema
  .extend({
    title: z.string().max(256).optional(),
    cpm: z.number().finite().nonnegative().optional(),
    remaining_budget: z.number().finite().nonnegative(),
    spent_budget: z.number().finite().nonnegative(),
    activate_date: z.number().int().nullable().optional(),
    deactivate_date: z.number().int().nullable().optional(),
    schedule: z.unknown().optional(),
  })
  // Telegram omits the false flag on active ads. Require affirmative status
  // evidence before filling it in; an unknown pause state must not verify a write.
  .refine((ad) => ad.is_paused !== undefined || ad.status === "active")
  .transform((ad) => ({ ...ad, is_paused: ad.is_paused ?? false }));

// Private host bridge only. The public managed stdio profile stays read-only.
export class ManagedCampaigns extends ManagedReader {
  protected override readonly allowedMethods = new Set([
    "getCurrentAccount",
    "getAdsById",
    "createAd",
    "increaseAdBudget",
    "editAd",
  ]);

  private async readAd(ad_id: number) {
    const parsed = z
      .array(stateSchema)
      .length(1)
      .safeParse(
        await this.request("getAdsById", {
          account_id: this.accountId,
          ad_ids: [ad_id],
          return_target: false,
        }),
      );
    // A malformed provider readback is not an invalid caller argument. Keep
    // reconciliation errors sanitized and let the host retain its pending receipt.
    if (!parsed.success) throw new ManagedError("INVALID_RESPONSE");
    const ad = parsed.data[0]!;
    if (ad.ad_id !== ad_id) throw new ManagedError("INVALID_RESPONSE");
    return ad;
  }

  override async execute(tool: string, args: unknown): Promise<Record<string, unknown>> {
    if (!Object.hasOwn(campaignInputs, tool)) throw new ManagedError("TOOL_NOT_ALLOWED");
    const name = tool as keyof typeof campaignInputs;
    const parsed = campaignInputs[name].safeParse(args);
    if (!parsed.success) throw new ManagedError("INVALID_ARGUMENT");
    const input = parsed.data;
    const account = accountSchema.parse(await this.request("getCurrentAccount"));
    if (account.account_id !== this.accountId) throw new ManagedError("ACCOUNT_MISMATCH");
    if (account.currency !== input.currency) throw new ManagedError("CURRENCY_MISMATCH");
    if (name === "tg_reconcile_ad") {
      const v = campaignInputs.tg_reconcile_ad.parse(args);
      const ad = await this.readAd(v.ad_id);
      let verified =
        ad.currency === v.currency && !ad.activate_date && !ad.deactivate_date && !ad.schedule;
      if (v.kind === "create_ad")
        verified &&=
          ad.title?.endsWith(` [cc:${v.request_key}]`) === true &&
          ad.is_paused &&
          ad.remaining_budget === 0 &&
          ad.spent_budget === 0;
      if (v.kind === "increase_ad_budget")
        verified &&=
          v.before_total !== undefined &&
          v.amount !== undefined &&
          ad.is_paused &&
          Math.abs(ad.remaining_budget + ad.spent_budget - v.before_total - v.amount) < 1e-7;
      if (v.kind === "set_ad_paused")
        verified &&= typeof v.is_paused === "boolean" && ad.is_paused === v.is_paused;
      const { title: _title, schedule: _schedule, ...safe } = ad;
      return { state: verified ? "verified" : "uncertain", ad_id: ad.ad_id, ad: safe };
    }
    let ad_id: number | undefined;
    let before: z.infer<typeof stateSchema> | undefined;
    let method: string;
    let params: Record<string, unknown>;
    if (name === "tg_create_ad") {
      const v = campaignInputs.tg_create_ad.parse(args);
      try {
        assertMoney(v.cpm, account.currency, "budget", "cpm");
      } catch {
        throw new ManagedError("INVALID_ARGUMENT");
      }
      if (
        v.target.type === "search" &&
        new Set(v.target.search_queries).size !== v.target.search_queries.length
      )
        throw new ManagedError("INVALID_ARGUMENT");
      const { request_key, currency: _currency, ...creative } = v;
      const marker = ` [cc:${request_key}]`;
      while (Buffer.byteLength(creative.title + marker) > 128)
        creative.title = [...creative.title].slice(0, -1).join("");
      creative.title += marker;
      method = "createAd";
      params = { ...creative, initial_budget: 0, is_paused: true, idempotency_key: request_key };
    } else {
      ad_id = (input as z.infer<typeof campaignInputs.tg_set_ad_paused>).ad_id;
      before = await this.readAd(ad_id);
      if (before.currency !== account.currency) throw new ManagedError("CURRENCY_MISMATCH");
      if (before.activate_date || before.deactivate_date || before.schedule)
        throw new ManagedError("SCHEDULE_PRESENT");
      if (name === "tg_increase_ad_budget") {
        const v = campaignInputs.tg_increase_ad_budget.parse(args);
        try {
          assertMoney(v.amount, account.currency, "amount", "amount");
        } catch {
          throw new ManagedError("INVALID_ARGUMENT");
        }
        if (!before.is_paused) throw new ManagedError("PAUSE_BEFORE_FUNDING");
        if (account.remaining_budget === undefined || account.remaining_budget < v.amount)
          throw new ManagedError("INSUFFICIENT_BALANCE");
        method = "increaseAdBudget";
        params = { ad_id, amount: v.amount, idempotency_key: v.request_key };
      } else {
        const v = campaignInputs.tg_set_ad_paused.parse(args);
        if (!v.is_paused && before.remaining_budget <= 0) throw new ManagedError("NO_AD_BUDGET");
        method = "editAd";
        params = { ad_id, is_paused: v.is_paused, idempotency_key: v.request_key };
      }
    }
    // No retries: after dispatch, only a readback can establish the outcome.
    let accepted = false;
    try {
      const response = await this.request(
        method,
        { ...params, account_id: this.accountId, return_target: false },
        true,
      );
      accepted = true;
      const returned = z.object({ ad_id: adId }).parse(response);
      if (ad_id !== undefined && returned.ad_id !== ad_id)
        throw new ManagedError("INVALID_RESPONSE");
      ad_id = returned.ad_id;
      const ad = await this.readAd(ad_id);
      const unscheduled = !ad.activate_date && !ad.deactivate_date && !ad.schedule;
      let verified = ad.currency === account.currency && unscheduled;
      if (name === "tg_create_ad")
        verified &&= ad.is_paused && ad.remaining_budget === 0 && ad.spent_budget === 0;
      if (name === "tg_set_ad_paused") verified &&= ad.is_paused === params.is_paused;
      if (name === "tg_increase_ad_budget")
        verified &&=
          ad.is_paused &&
          Math.abs(ad.remaining_budget - before!.remaining_budget - Number(params.amount)) < 1e-7;
      const { title: _title, schedule: _schedule, ...safe } = ad;
      const result = { state: verified ? "verified" : "uncertain", ad_id, ad: safe };
      if (JSON.stringify(result).includes(JSON.stringify(this.token).slice(1, -1)))
        throw new ManagedError("INVALID_RESPONSE");
      return result;
    } catch (error) {
      const rejected =
        !accepted &&
        error instanceof ManagedError &&
        ["API_REJECTED", "RECONNECT_REQUIRED", "RATE_LIMITED"].includes(error.code);
      return {
        state: rejected ? "rejected" : "uncertain",
        ...(ad_id ? { ad_id } : {}),
        error_code: error instanceof ManagedError ? error.code : "INVALID_RESPONSE",
        ...(error instanceof ManagedError && error.reason ? { reason: error.reason } : {}),
      };
    }
  }
}
