import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MANAGED_TOOLS } from "../../src/managed.js";

describe("prebuilt Composer runtime without node_modules", () => {
  let directory: string;
  const fixture = resolve("tests/fixtures/composer-fetch.mjs");
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "telegram-composer-"));
    cpSync("runtime", join(directory, "runtime"), { recursive: true });
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  function call(tool: string, args = {}, extra = {}, account_id = "account-a") {
    const child = spawnSync(
      process.execPath,
      ["--import", fixture, join(directory, "runtime/managed-bridge.mjs")],
      {
        cwd: directory,
        env: { PATH: process.env.PATH!, ...extra },
        input: JSON.stringify({
          protocol_version: 1,
          tool,
          arguments: args,
          credentials: { token: "fixture-token", account_id },
        }),
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(child.status).toBe(0);
    expect(child.stderr).toBe("");
    expect(child.stdout).not.toMatch(
      /fixture-token|private@example|never retain|private creative|promote_url/,
    );
    return JSON.parse(child.stdout);
  }

  it.each([
    ["tg_get_account", {}],
    ["tg_list_ads", { limit: 1 }],
    ["tg_get_ads", { ad_ids: [1] }],
    ["tg_get_stats", { from: "2026-12-04", to: "2026-12-05" }],
    ["tg_get_report", { year: 2026, month: 12 }],
  ])("runs bundled %s", (tool, args) => expect(call(tool as string, args).ok).toBe(true));

  it.each([
    [401, "RECONNECT_REQUIRED"],
    [403, "RECONNECT_REQUIRED"],
    [429, "RATE_LIMITED"],
  ])("sanitizes %s", (status, code) => {
    expect(call("tg_get_account", {}, { TG_MOCK_STATUS: String(status) }).error.code).toBe(code);
  });

  it("preserves cursors and decimal currency values", () => {
    expect(call("tg_list_ads", { limit: 1 }).result.next_offset).toBe("page-2");
    expect(call("tg_get_account").result.account).toMatchObject({
      currency: "TON",
      remaining_budget: 1.23456,
    });
  });
  it("rejects writes, overrides and cross-account reads", () => {
    expect(call("tg_create_ad").error.code).toBe("TOOL_NOT_ALLOWED");
    expect(call("tg_list_ads", { account_id: "other" }).error.code).toBe("INVALID_ARGUMENT");
    expect(call("tg_get_account", {}, {}, "other").error.code).toBe("ACCOUNT_MISMATCH");
  });
  it("executes the explicitly selected campaign profile from the standalone Composer bundle", () => {
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        resolve("tests/fixtures/campaign-fetch.mjs"),
        join(directory, "runtime/managed-bridge.mjs"),
      ],
      {
        cwd: directory,
        env: { PATH: process.env.PATH! },
        encoding: "utf8",
        timeout: 5000,
        input: JSON.stringify({
          protocol_version: 1,
          profile: "campaigns",
          tool: "tg_create_ad",
          credentials: { token: "fixture-token", account_id: "account-a" },
          arguments: {
            request_key: "1b2e59c1-1187-4b27-9a1c-cf5c42f5dd47",
            currency: "TON",
            title: "Fixture",
            placement: "search_result",
            target: { type: "search", search_queries: ["private keyword"] },
            promote_url: "https://t.me/example_bot",
            cpm: 0.1,
          },
        }),
      },
    );
    expect(child.status).toBe(0);
    expect(child.stderr).toBe("");
    expect(child.stdout).not.toMatch(/fixture-token|private keyword/);
    expect(JSON.parse(child.stdout)).toMatchObject({
      protocol_version: 1,
      ok: true,
      result: { state: "verified", ad_id: 7 },
    });
  });

  it("ships an integrity manifest and bundled dependency licenses", () => {
    const manifest = JSON.parse(readFileSync("runtime/managed-runtime.json", "utf8"));
    expect(manifest.format_version).toBe(1);
    expect(manifest.source_sha256).toMatch(/^[a-f0-9]{64}$/);
    for (const [name, hash] of Object.entries(manifest.files)) {
      expect(
        createHash("sha256")
          .update(readFileSync(join("runtime", name)))
          .digest("hex"),
      ).toBe(hash);
    }
    expect(manifest.dependencies.map((p: { name: string }) => p.name)).toContain("zod");
  });
  it.each(["active", "unknown"])(
    "reconciles an omitted pause flag with %s status through the Composer bridge",
    (state) => {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          resolve("tests/fixtures/campaign-fetch.mjs"),
          join(directory, "runtime/managed-bridge.mjs"),
        ],
        {
          cwd: directory,
          env: { PATH: process.env.PATH!, TG_MOCK_AD_STATE: state },
          encoding: "utf8",
          timeout: 5000,
          input: JSON.stringify({
            protocol_version: 1,
            profile: "campaigns",
            tool: "tg_reconcile_ad",
            credentials: { token: "fixture-token", account_id: "account-a" },
            arguments: {
              request_key: "1b2e59c1-1187-4b27-9a1c-cf5c42f5dd47",
              currency: "TON",
              ad_id: 7,
              kind: "set_ad_paused",
              is_paused: false,
            },
          }),
        },
      );
      expect(child.status).toBe(0);
      expect(child.stderr).toBe("");
      expect(child.stdout).not.toMatch(/fixture-token|ZodError|invalid_type/);
      expect(JSON.parse(child.stdout)).toMatchObject(
        state === "active"
          ? { ok: true, result: { state: "verified", ad: { is_paused: false } } }
          : { ok: false, error: { code: "INVALID_RESPONSE" } },
      );
    },
  );
  it("serves only the managed allowlist over actual stdio", async () => {
    const client = new Client({ name: "composer-fixture", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", fixture, join(directory, "runtime/managed-stdio.mjs")],
      cwd: directory,
      stderr: "pipe",
      env: {
        TELEGRAM_ADS_TOKEN: "fixture-token",
        TG_ADS_ACCOUNT_ID: "account-a",
        TG_ADS_BASE_URL: "https://invalid.example",
      },
    });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([...MANAGED_TOOLS]);
      expect(client.getServerCapabilities()?.resources).toBeUndefined();
      expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      const result = await client.callTool({ name: "tg_get_account", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).not.toContain("private@example");
    } finally {
      await client.close();
    }
  });
});
