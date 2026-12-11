# paseo-custom-title

A Paseo plugin that lets you customize workspace title prompts globally across all workspaces (including non-Git directories), reusing the model configured in Paseo's **Settings > Host > Metadata**.

## Features

- **Reuses Paseo's Metadata Generation model**: Reads `metadataGeneration.providers` from Paseo daemon config (both Manual and Automatic modes) and runs a hidden, auto-archived background agent with JSON output schema. Zero extra API keys required.
- **Visual prompt editor in Paseo Settings**: Edit the custom title prompt, character limit (8-80), and behavior toggles directly inside **Settings > Plugins > Custom Title**.
- **Works in non-Git directories and Git worktrees**: Guards against race overwrites from built-in workspace naming while preserving worktree branch auto-naming, and optionally defers to repository `paseo.json` title instructions when present.
- **Mirrors the title to the agent Tab**: When a workspace has exactly one agent, its Tab gets the same title (toggle in settings). Uses `PaseoAgentHandle.setTitle` once Paseo provides it ([discussion #8420](https://github.com/getpaseo/paseo/discussions/8420)); until then it runs `paseo agent update --name` on the plugin's own host.
- **On-demand retitling (including existing/older workspaces)**:
  - Rename any workspace to `/ai` (or `/ai <optional hint>`) from the native sidebar or any sidebar plugin.
  - Run `/retitle [optional hint]` in the composer or **Regenerate custom workspace title** in the Command Center (`Ctrl+K` / `Cmd+K`).
  - Optional zero-dependency soft-link for external plugins: write `paseo-custom-title.retitleRequest` (`{ at: Date.now(), agentId?, hint? }`) via `workspace.setMetadata(...)`.

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:NightWatcher314/paseo-custom-title
```

## More Paseo plugins

Companion plugins from the same author that pair well with Custom Title:

- **[Tree Sidebar](https://github.com/NightWatcher314/paseo-tree-sidebar)** — Agent tree sidebar that nests sub-agents, background tasks, and linked git worktrees under their parent session, with inline search, filtering, pins, and folding. Integrates directly with Custom Title for one-click **AI rename**.
- **[Reply Quote](https://github.com/NightWatcher314/paseo-reply-quote)** — Quote any part of an agent's reply into the composer, with a selection bar on desktop/web and a quote sheet with turn outline on iOS and Android.
- **[Live Browser](https://github.com/NightWatcher314/paseo-live-browser)** — Shared live Chromium browser on the daemon host that agents drive while you watch and take over from desktop or phone.
- **[Usage Bridge](https://github.com/NightWatcher314/paseo-usage-bridge)** — Bridge any executable script into Paseo Usage to track quotas, rolling windows, and balances from relays or custom APIs.
- **[Paseo Loader](https://github.com/NightWatcher314/paseo-loader)** — Replace Paseo's working dot loader with a spinning symbol, cycling status words, and pulsing dots.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin install /path/to/paseo-custom-title
```

## License

MIT
