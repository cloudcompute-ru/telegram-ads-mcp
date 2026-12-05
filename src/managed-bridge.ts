#!/usr/bin/env node
import { z } from "zod";
import { ManagedError, ManagedReader } from "./managed.js";
// One host request, one account, one process. Credentials are only in stdin.
async function main(): Promise<void> {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += String(chunk);
    if (Buffer.byteLength(raw) > 65536) throw new ManagedError("INVALID_ARGUMENT");
  }
  const input = z
    .object({
      protocol_version: z.literal(1),
      tool: z.string(),
      arguments: z.record(z.string(), z.unknown()),
      credentials: z.object({ token: z.string(), account_id: z.string() }).strict(),
    })
    .strict()
    .parse(JSON.parse(raw));
  const reader = new ManagedReader({
    token: input.credentials.token,
    accountId: input.credentials.account_id,
  });
  const result = await reader.execute(input.tool, input.arguments);
  process.stdout.write(JSON.stringify({ protocol_version: 1, ok: true, result }));
}
main().catch((error) => {
  process.stdout.write(
    JSON.stringify({
      protocol_version: 1,
      ok: false,
      error: { code: error instanceof ManagedError ? error.code : "INVALID_ARGUMENT" },
    }),
  );
});
