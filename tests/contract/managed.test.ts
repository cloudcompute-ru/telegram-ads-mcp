import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createManagedServer, ManagedReader, MANAGED_TOOLS } from "../../src/managed.js";
import fixtures from "../fixtures/managed.json" with { type: "json" };

function setup(
  overrides: Record<string, unknown> = {},
  accountId = "account-a",
  token = "test-token",
) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url.startsWith("https://promoteapi.telegram.org/")).toBe(true);
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
    const method = url.split("/").pop()!;
    const data: Record<string, unknown> = {
      getCurrentAccount: fixtures.account,
      getAdsList: fixtures.page,
      getAccountStats: fixtures.series,
      ...overrides,
    };
    return new Response(JSON.stringify({ ok: true, result: data[method] }), {
      headers: { "content-type": "application/json" },
    });
  });
  return {
    fetch,
    reader: new ManagedReader({ token, accountId, fetch: fetch as typeof globalThis.fetch }),
  };
}
describe("managed reporting profile", () => {
  it("registers only the read allowlist and no resources or prompts", async () => {
    const { fetch } = setup();
    const server = createManagedServer({
      token: "test-token",
      accountId: "account-a",
      fetch: fetch as typeof globalThis.fetch,
    });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([...MANAGED_TOOLS]);
      expect(client.getServerCapabilities()?.resources).toBeUndefined();
      expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      const response = await client.callTool({ name: "tg_get_account", arguments: {} });
      expect(JSON.stringify(response)).not.toContain("private@example");
      await expect(
        client.callTool({ name: "tg_api_call", arguments: { method: "createAd" } }),
      ).rejects.toThrow();
    } finally {
      await client.close();
      await server.close();
    }
  });
  it.each(["tg_execute", "tg_api_call", "tg_create_ad", "increaseAccountBudget"])(
    "rejects %s before HTTP",
    async (tool) => {
      const { reader, fetch } = setup();
      await expect(reader.execute(tool, {})).rejects.toThrow("TOOL_NOT_ALLOWED");
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each(["token", "account_id", "baseUrl", "include_targeting"])(
    "rejects override %s",
    async (key) => {
      const { reader, fetch } = setup();
      await expect(reader.execute("tg_list_ads", { [key]: "x" })).rejects.toThrow(
        "INVALID_ARGUMENT",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("checks account identity before reading ads", async () => {
    const { reader, fetch } = setup({}, "account-b");
    await expect(reader.execute("tg_list_ads", {})).rejects.toThrow("ACCOUNT_MISMATCH");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("preserves paging while stripping targeting, URLs and arbitrary provider fields", async () => {
    const { reader, fetch } = setup();
    const result = await reader.execute("tg_list_ads", { offset: "page-1", limit: 1 });
    expect(result.next_offset).toBe("page-2");
    expect(JSON.stringify(result)).not.toMatch(/never retain|private creative|promote_url|target/);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1].body))).toEqual({
      account_id: "account-a",
      offset: "page-1",
      limit: 1,
      return_target: false,
    });
  });
  it.each(["EUR", "TON", "XTR"])(
    "preserves %s and decimal amounts without conversion",
    async (currency) => {
      const { reader } = setup({ getCurrentAccount: { ...fixtures.account, currency } });
      expect((await reader.execute("tg_get_account", {})).account).toMatchObject({
        currency,
        remaining_budget: 1.23456,
      });
    },
  );
  it("returns dated series and an explicit exclusive range", async () => {
    const { reader } = setup();
    expect(
      await reader.execute("tg_get_stats", { from: "2026-12-04", to: "2026-12-05" }),
    ).toMatchObject({
      from: "2026-12-04",
      to: "2026-12-05",
      timezone: "UTC",
      series: fixtures.series,
    });
  });
  it.each([
    { from: "2026-02-30", to: "2026-03-02" },
    { from: "2026-12-05", to: "2026-12-04" },
    { from: "2024-01-01", to: "2026-12-05" },
  ])("rejects invalid/unbounded dates %j", async (args) => {
    const { reader, fetch } = setup();
    await expect(reader.execute("tg_get_stats", args)).rejects.toThrow("INVALID_ARGUMENT");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects out-of-window stats and unsupported currencies", async () => {
    const { reader } = setup();
    await expect(
      reader.execute("tg_get_stats", { from: "2026-12-01", to: "2026-12-02" }),
    ).rejects.toThrow("INVALID_RESPONSE");
    await expect(
      setup({ getCurrentAccount: { ...fixtures.account, currency: "USD" } }).reader.execute(
        "tg_get_account",
        {},
      ),
    ).rejects.toThrow("INVALID_RESPONSE");
  });
  it.each([
    [401, "RECONNECT_REQUIRED"],
    [403, "RECONNECT_REQUIRED"],
    [429, "RATE_LIMITED"],
    [500, "UPSTREAM_ERROR"],
  ])("sanitizes HTTP %s without retries", async (status, code) => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify(fixtures.auth), { status: Number(status) }),
    );
    const reader = new ManagedReader({ token: "test-token", accountId: "account-a", fetch });
    await expect(reader.execute("tg_get_account", {})).rejects.toThrow(String(code));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("sanitizes API-level auth errors and network exceptions", async () => {
    for (const fetch of [
      async () => new Response(JSON.stringify(fixtures.auth)),
      async () => {
        throw new Error("test-token");
      },
    ]) {
      const reader = new ManagedReader({ token: "test-token", accountId: "account-a", fetch });
      await expect(reader.execute("tg_get_account", {})).rejects.not.toThrow("test-token");
    }
  });
  it("has no shared credential/account cache", async () => {
    const a = setup();
    const b = setup(
      { getCurrentAccount: { ...fixtures.account, account_id: "account-b" } },
      "account-b",
      "second-token",
    );
    await a.reader.execute("tg_get_account", {});
    await b.reader.execute("tg_get_account", {});
    await a.reader.execute("tg_get_account", {});
    expect(a.fetch).toHaveBeenCalledTimes(2);
    expect(b.fetch).toHaveBeenCalledTimes(1);
  });
});
