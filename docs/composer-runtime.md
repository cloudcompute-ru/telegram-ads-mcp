# Prebuilt runtime for Composer

The existing repository also supplies the Composer package
`cloudcompute/telegram-ads-mcp`. Its committed `runtime/` directory contains
self-contained Node ESM bundles for the managed bridge and stdio profile,
their SHA-256 manifest, and third-party license notices. The standalone npm
entry points and write/Code Mode behavior are unchanged.

Composer installs the files into its normal vendor directory. There are no
Composer scripts, plugins, PHP autoload side effects, npm downloads, or builds
during installation. Node >=22.18.0 must be installed separately on the host.
The application starts `runtime/managed-bridge.mjs` in a fresh private process,
with the existing protocol-version-1 request and credentials on stdin only.
`runtime/managed-stdio.mjs` is the optional managed MCP stdio entry point.

## Application installation

Add this GitHub repository as a Composer VCS repository and require
`cloudcompute/telegram-ads-mcp`. After the packaging PR has been reviewed and
merged, select a reviewed tag or pin `dev-main` to the exact reviewed commit and
commit the resulting `composer.lock`. Packagist registration is optional.
Do not deploy a candidate PR branch as an approved runtime.

Envoyer's existing `composer install` step installs the locked build in each
release. No extra hook or shared runtime directory is needed. Resolve the package
path with `Composer\InstalledVersions::getInstallPath()` so custom vendor
directories work. Compare `getReference()` with the application's approved
revision and check the bridge hash from `runtime/managed-runtime.json` before
starting a process. Rollback selects the previous release's vendor package.

The manifest has a deterministic source-input hash rather than its own Git commit
SHA: a commit cannot contain its own hash. Composer's lock/reference records the
immutable package commit; the manifest records the compiled file hashes. Neither
contains credentials, an account ID, timestamps or machine-specific paths.

## Building and reviewing a release

1. Run `npm ci --ignore-scripts` using the committed lockfile.
2. Run `npm run build:composer`, then `npm run check` and `npm run check:composer`.
3. Run `composer validate --strict --no-check-publish` and
   `npm run test:composer-install`. Run the normal `npm run build` as well.
4. Commit source changes, dependency locks and generated `runtime/` files together.
   Review and merge before consumers approve the new immutable package revision.

CI rebuilds the files and compares them byte-for-byte, tests both bundled entry
points from a temporary directory without node_modules, and performs a clean
Composer dist installation with npm/npx/node/git commands blocked during install.
All provider HTTP in these checks is replaced by synthetic fixtures. Package
installation itself does not enable the feature or connect an advertiser account.
