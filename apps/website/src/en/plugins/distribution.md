---
title: "Build and distribute"
description: "Build, debug and distribute plugin packages with the repository CLI."
---

# Build and distribute

Source and installation packages are different artifacts. Keep source and verify the final .lexora-extension package on a target host before distributing it.

## Repository CLI

After preparing repository dependencies, run from apps/buddy:

```sh
node extensions/tools.mjs check /path/to/plugin
node extensions/tools.mjs build /path/to/plugin .output/extensions/my-plugin
node extensions/tools.mjs pack .output/extensions/my-plugin .output/extensions/my-plugin.lexora-extension
```

Check validates compatibility and package contents, build creates the artifact, and pack reports size and SHA-256. Place output outside source to avoid packaging generated files recursively.

Include applicable licenses and third-party notices in the directory you package. `pack` creates a local installation package without uploading it or updating the marketplace catalog.

## Development and debugging

Load a development directory in Lexora, or build Electron first and run `node extensions/tools.mjs dev /path/to/plugin` to open a development window with a temporary profile. Rebuild and reload after changes.

Inspect active and pending versions, entry loading and diagnostics. Build, permission and runtime failures need different fixes. Successful loading does not prove saving, tool invocation or interaction.

## Package contents

Source packages use the fixed host compiler. Compiled packages preserve already-built browser modules and assets, including Workers, WASM and styles.

Current limits are 64 MiB per file, 128 MiB compressed and 256 MiB expanded; up to 4096 files, 512 non-image files and 8192 archive entries. Do not force model weights or other oversized data into the installation archive; prepare and verify them as [inference resources](./inference#prepare-resources). Native `native/*.mjs` entries must be precompiled: source builds preserve these scripts without installing Node native dependencies. Skill directories retain their paths; MCP declarations and NPC definitions contain no user credentials.

## Before distribution

1. Verify stable identity, author, plugin version, permissions and minimum host version.
2. Build and install the final package, then exercise its actual entries and main functions.
3. Verify cancellation, closing, disabling, updating and restoration of existing data. Test real inference engines per platform, data-view binding and revocation, and actual MCP/NPC dependencies and user configuration.
4. Preserve source, licenses, package size and SHA-256.
5. For the current marketplace, follow [Lexora Plugins](https://github.com/useLexora/plugins) publication instructions.

Building or updating a local catalog is not publication. The URL, version and checksum must describe the same downloadable artifact. Account and submission workflows depend on the channel actually available.
