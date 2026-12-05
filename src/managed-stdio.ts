#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createManagedServer, managedOptions } from "./managed.js";
try {
  const options = managedOptions();
  const handle = serveStdio(() => createManagedServer(options), { onerror: () => {} });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void handle.close().finally(() => process.exit(0));
    });
} catch {
  process.exitCode = 1;
}
