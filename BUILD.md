# Building the Windows plugin

This tree contains the Astra plugin for Windows x64. The separate game mod talks to it over the paired local v2 pipe. This is plugin 0.4.2 for RebornCompanion.dll 0.4.1. The old 0.4.0 game module uses its original heartbeat without the optional startup setting. There is no game code or installer in this repository.

## Local build

The reference build used Node 24.12.0, Bun 1.4.5, Astra Plugin CLI 0.6.3 and astra-plugin-sdk 0.7.5. Use Windows x64 with Node, npm and Bun on PATH. The [Astra CLI](https://github.com/mihailinl/AstraPlugins/blob/master/docs/en/publishing.md) must be on PATH as astra-plugin or provided as the absolute path in ASTRA_PLUGIN_CLI. Run from the root of a clean checkout.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run bundle
```

The bundle script runs the SDK tests with a temporary profile, validates both languages, builds the JavaScript, and tests a staging folder containing only the entry point, manifest, translations, icon, instructions and notices. The CLI packs and verifies that folder. The release directory contains the Windows package and SHA256SUMS.txt. To compare against a second build, pass a fresh output path.

```powershell
npm.cmd run bundle -- .\release\comparison
Get-FileHash -Algorithm SHA256 .\release\*.astraplugin, .\release\comparison\*.astraplugin
```

The SDK tests use a simulated host with an empty pairing directory. They exercise registration, blocked actions and default settings. Run tests with the actual game mod separately before shipping runtime changes. A successful test does not confer trust in Astra.

## Maintaining the package

- Keep the manifest, package and lockfile versions in sync. Review the companion protocol before changing supported game versions.
- Run `astra-plugin locale sync` and review the English and Russian card after editing the manifest. The host shows permission explanations verbatim.
- Review the license and exact source revision whenever the SDK changes. The notice inventory is generated from the pinned packages. After verifying an update, regenerate the file with `node -e "require('node:fs').writeFileSync('THIRD_PARTY_NOTICES.txt',require('./tools/notices.cjs').notices())"` and review the diff.
- Build a reviewed commit. Run `astra-plugin publish --dry-run .` in a temporary checkout with the Windows package next to plugin.toml. This local check does not submit anything. The registry checks ownership and release metadata separately.
- Follow the [publisher guide](https://github.com/mihailinl/AstraPlugins/blob/master/docs/en/publishing.md). The owner must bind the public repository before tagging the release. Keep the public binding line in the tagged commit. Keep all private credentials out of the repository. The release asset must come from this project and match the checked package exactly.
