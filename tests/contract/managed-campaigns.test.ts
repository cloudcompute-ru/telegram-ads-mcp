import { describe, expect, it, vi } from "vitest";
import { ManagedCampaigns } from "../../src/managed-campaigns.js";

const key = "1b2e59c1-1187-4b27-9a1c-cf5c42f5dd47";
const create = {
  request_key: key,
  currency: "TON",
  title: "GPU test",
  text: "GPU rentals",
  promote_url: "https://example.com/",
  website_name: "Example",
  cpm: 0.1,
  placement: "search_result",
  target: { type: "search", search_queries: ["gpu"] },
};
function setup(
  options: {
    fail?: string;
    reject?: boolean;
    readbackFailure?: boolean;
    mismatch?: boolean;
    active?: boolean;
    scheduled?: boolean;
    omitFalsePause?: boolean;
  } = {},
) {
  const ad: Record<string, unknown> = {
    ad_id: 7,
    currency: "TON",
    placement: "search_result",
    is_paused: !options.active,
    status: options.active ? "active" : "on_hold",
    remaining_budget: 0,
    spent_budget: 0,
    ...(options.scheduled ? { activate_date: 1800000000 } : {}),
  };
  let mutated = false;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url.startsWith("https://promoteapi.telegram.org/")).toBe(true);
    expect(init.redirect).toBe("error");
    const method = url.split("/").pop()!;
    const params = JSON.parse(String(init.body));
    if (method !== "getCurrentAccount") expect(params.account_id).toBe("account-a");
    if (method === options.fail) throw new Error("token-must-not-leak");
    if (method === "getAdsById" && mutated && options.readbackFailure)
      return new Response("", { status: 401 });
    let result: unknown;
    if (method === "getCurrentAccount")
      result = {
        account_id: options.mismatch ? "other" : "account-a",
        currency: "TON",
        remaining_budget: 50,
      };
    else if (method === "getAdsById") {
      const readback = { ...ad };
      if (options.omitFalsePause && readback.is_paused === false) delete readback.is_paused;
      result = [readback];
    } else {
      if (options.reject)
        return new Response(JSON.stringify({ ok: false, error: "SEARCH_NOT_AVAILABLE" }), {
          status: 400,
        });
      mutated = true;
      if (method === "createAd")
        Object.assign(ad, {
          title: params.title,
          is_paused: params.is_paused,
          remaining_budget: params.initial_budget,
        });
      if (method === "increaseAdBudget")
        ad.remaining_budget = Number(ad.remaining_budget) + params.amount;
      if (method === "editAd") {
        ad.is_paused = params.is_paused;
        ad.status = params.is_paused ? "on_hold" : "active";
      }
      result = ad;
    }
    return new Response(JSON.stringify({ ok: true, result }));
  });
  return {
    ad,
    fetch,
    writer: new ManagedCampaigns({
      token: "token-must-not-leak",
      accountId: "account-a",
      fetch: fetch as typeof globalThis.fetch,
    }),
  };
}

describe("private managed campaign bridge", () => {
  it("creates paused/unfunded, marks the title and verifies via a separate read", async () => {
    const { writer, fetch } = setup();
    expect(await writer.execute("tg_create_ad", create)).toMatchObject({
      state: "verified",
      ad_id: 7,
    });
    const params = JSON.parse(String(fetch.mock.calls[1]![1].body));
    expect(params).toMatchObject({
      initial_budget: 0,
      is_paused: true,
      idempotency_key: key,
      title: `GPU test [cc:${key}]`,
      return_target: false,
    });
    expect(params).not.toHaveProperty("schedule");
    expect(fetch.mock.calls.map((c) => c[0].split("/").pop())).toEqual([
      "getCurrentAccount",
      "createAd",
      "getAdsById",
    ]);
  });
  it.each(["initial_budget", "account_id", "schedule", "activate_date", "token"])(
    "rejects caller override %s before HTTP",
    async (field) => {
      const { writer, fetch } = setup();
      await expect(writer.execute("tg_create_ad", { ...create, [field]: 1 })).rejects.toThrow(
        "INVALID_ARGUMENT",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("checks account and currency before writes", async () => {
    const a = setup({ mismatch: true });
    await expect(a.writer.execute("tg_create_ad", create)).rejects.toThrow("ACCOUNT_MISMATCH");
    expect(a.fetch).toHaveBeenCalledTimes(1);
    const b = setup();
    await expect(b.writer.execute("tg_create_ad", { ...create, currency: "EUR" })).rejects.toThrow(
      "CURRENCY_MISMATCH",
    );
  });
  it("allocates only the requested amount and verifies the paused balance", async () => {
    const { writer, ad, fetch } = setup();
    expect(
      await writer.execute("tg_increase_ad_budget", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        amount: 1,
      }),
    ).toMatchObject({ state: "verified", ad: { remaining_budget: 1, is_paused: true } });
    expect(ad.remaining_budget).toBe(1);
    expect(fetch.mock.calls.filter((c) => c[0].endsWith("increaseAdBudget"))).toHaveLength(1);
  });
  it("refuses excessive balance, precision and funding active ads", async () => {
    const a = setup();
    for (const [amount, error] of [
      [51, "INSUFFICIENT_BALANCE"],
      [0.000001, "INVALID_ARGUMENT"],
    ] as const)
      await expect(
        a.writer.execute("tg_increase_ad_budget", {
          request_key: key,
          ad_id: 7,
          currency: "TON",
          amount,
        }),
      ).rejects.toThrow(error);
    const b = setup({ active: true });
    await expect(
      b.writer.execute("tg_increase_ad_budget", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        amount: 1,
      }),
    ).rejects.toThrow("PAUSE_BEFORE_FUNDING");
  });
  it("starts and pauses explicitly without funding", async () => {
    const { writer, ad, fetch } = setup();
    ad.remaining_budget = 1;
    for (const is_paused of [false, true])
      expect(
        await writer.execute("tg_set_ad_paused", {
          request_key: key,
          ad_id: 7,
          currency: "TON",
          is_paused,
        }),
      ).toMatchObject({ state: "verified", ad: { is_paused } });
    expect(fetch.mock.calls.some((c) => c[0].includes("Budget"))).toBe(false);
  });
  it("verifies activation when Telegram omits the false pause flag", async () => {
    const { writer, ad, fetch } = setup({ omitFalsePause: true });
    ad.remaining_budget = 1;
    expect(
      await writer.execute("tg_set_ad_paused", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        is_paused: false,
      }),
    ).toMatchObject({ state: "verified", ad: { status: "active", is_paused: false } });
    expect(fetch.mock.calls.map((c) => c[0].split("/").pop())).toEqual([
      "getCurrentAccount",
      "getAdsById",
      "editAd",
      "getAdsById",
    ]);
  });
  it("reconciles an already active ad without repeating activation or funding", async () => {
    const { writer, ad, fetch } = setup({ active: true, omitFalsePause: true });
    ad.remaining_budget = 1;
    expect(
      await writer.execute("tg_reconcile_ad", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        kind: "set_ad_paused",
        is_paused: false,
      }),
    ).toMatchObject({ state: "verified", ad: { is_paused: false } });
    expect(fetch.mock.calls.map((c) => c[0].split("/").pop())).toEqual([
      "getCurrentAccount",
      "getAdsById",
    ]);
  });
  it("can pause an active ad with an omitted false flag and still refuses to fund it", async () => {
    const { writer, fetch } = setup({ active: true, omitFalsePause: true });
    await expect(
      writer.execute("tg_increase_ad_budget", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        amount: 1,
      }),
    ).rejects.toThrow("PAUSE_BEFORE_FUNDING");
    expect(
      await writer.execute("tg_set_ad_paused", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        is_paused: true,
      }),
    ).toMatchObject({ state: "verified", ad: { is_paused: true } });
    expect(fetch.mock.calls.filter((c) => c[0].endsWith("editAd"))).toHaveLength(1);
    expect(fetch.mock.calls.some((c) => c[0].includes("Budget"))).toBe(false);
  });
  it.each([undefined, "on_hold", "on_review"])(
    "does not infer a pause state from an omitted flag with status %s",
    async (status) => {
      const { writer, ad, fetch } = setup();
      delete ad.is_paused;
      ad.status = status;
      await expect(
        writer.execute("tg_reconcile_ad", {
          request_key: key,
          ad_id: 7,
          currency: "TON",
          kind: "set_ad_paused",
          is_paused: false,
        }),
      ).rejects.toThrow("INVALID_RESPONSE");
      expect(fetch.mock.calls.every((c) => c[0].includes("/get"))).toBe(true);
    },
  );
  it.each([null, "false", 0])("rejects a malformed pause flag %s", async (is_paused) => {
    const { writer, ad } = setup({ active: true });
    ad.is_paused = is_paused;
    await expect(
      writer.execute("tg_reconcile_ad", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        kind: "set_ad_paused",
        is_paused: false,
      }),
    ).rejects.toThrow("INVALID_RESPONSE");
  });
  it("refuses activation without a budget and scheduled ads", async () => {
    await expect(
      setup().writer.execute("tg_set_ad_paused", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        is_paused: false,
      }),
    ).rejects.toThrow("NO_AD_BUDGET");
    await expect(
      setup({ scheduled: true }).writer.execute("tg_set_ad_paused", {
        request_key: key,
        ad_id: 7,
        currency: "TON",
        is_paused: true,
      }),
    ).rejects.toThrow("SCHEDULE_PRESENT");
  });
  it("returns cabinet rejection without claiming creation", async () => {
    const { writer } = setup({ reject: true });
    expect(await writer.execute("tg_create_ad", create)).toEqual({
      state: "rejected",
      error_code: "API_REJECTED",
      reason: "SEARCH_NOT_AVAILABLE",
    });
  });
  it("never retries a timed-out mutation or treats a failed readback as rejection", async () => {
    const a = setup({ fail: "createAd" });
    const result = await a.writer.execute("tg_create_ad", create);
    expect(result.state).toBe("uncertain");
    expect(JSON.stringify(result)).not.toContain("token-must-not-leak");
    expect(a.fetch).toHaveBeenCalledTimes(2);
    expect(
      await setup({ readbackFailure: true }).writer.execute("tg_create_ad", create),
    ).toMatchObject({ state: "uncertain", ad_id: 7 });
  });
  it("reconciles a lost create using its marker, without another mutation", async () => {
    const { writer, ad, fetch } = setup();
    const args = { request_key: key, ad_id: 7, currency: "TON", kind: "create_ad" };
    ad.title = "unrelated";
    expect((await writer.execute("tg_reconcile_ad", args)).state).toBe("uncertain");
    ad.title = `GPU test [cc:${key}]`;
    expect((await writer.execute("tg_reconcile_ad", args)).state).toBe("verified");
    expect(fetch.mock.calls.every((c) => c[0].includes("/get"))).toBe(true);
  });
});
