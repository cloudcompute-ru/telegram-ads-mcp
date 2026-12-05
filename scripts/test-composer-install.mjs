import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "telegram-composer-install-"));
const composer = process.env.COMPOSER_PHAR
  ? [process.env.PHP_BINARY || "php", process.env.COMPOSER_PHAR]
  : ["composer"];
const run = (args, options) =>
  execFileSync(
    composer[0],
    [...composer.slice(1), "--no-interaction", "--no-plugins", "--no-scripts", ...args],
    { stdio: "pipe", ...options },
  );
try {
  run(["archive", "--format=zip", "--file=runtime", "--dir=" + directory], {
    env: { ...process.env, COMPOSER_ROOT_VERSION: "dev-fixture" },
  });
  const metadata = JSON.parse(readFileSync("composer.json", "utf8"));
  assert.equal(metadata.scripts, undefined);
  assert.equal(metadata.autoload, undefined);
  writeFileSync(
    join(directory, "composer.json"),
    JSON.stringify({
      name: "fixture/install",
      require: { [metadata.name]: "dev-fixture" },
      repositories: [
        {
          type: "package",
          package: {
            ...metadata,
            version: "dev-fixture",
            dist: { type: "zip", url: "file://" + join(directory, "runtime.zip") },
          },
        },
        { "packagist.org": false },
      ],
    }),
  );
  mkdirSync(join(directory, "bin"));
  for (const name of ["npm", "npx", "node", "git"])
    writeFileSync(join(directory, "bin", name), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  run(["install", "--no-dev", "--prefer-dist"], {
    cwd: directory,
    env: { ...process.env, PATH: join(directory, "bin") + ":" + process.env.PATH },
  });
  const entry = join(directory, "vendor/cloudcompute/telegram-ads-mcp/runtime/managed-bridge.mjs");
  assert.ok(existsSync(entry));
  assert.equal(existsSync(join(directory, "node_modules")), false);
  assert.equal(
    existsSync(join(directory, "vendor/cloudcompute/telegram-ads-mcp/node_modules")),
    false,
  );
  const output = execFileSync(
    process.execPath,
    ["--import", resolve("tests/fixtures/composer-fetch.mjs"), entry],
    {
      cwd: directory,
      env: {},
      encoding: "utf8",
      input: JSON.stringify({
        protocol_version: 1,
        tool: "tg_get_account",
        arguments: {},
        credentials: { token: "fixture-token", account_id: "account-a" },
      }),
    },
  );
  assert.equal(JSON.parse(output).result.account.currency, "TON");
  console.log(
    "Clean Composer dist install and bundled runtime passed with npm, node, npx and git blocked during install.",
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
