Generates workspace titles across all workspaces (including non-Git directories) using a customizable global prompt, while reusing the model configured in Paseo's Metadata Generation settings.

## How it works

When a workspace is created with an initial prompt, the plugin records the prompt in workspace metadata during `workspace.create.before` and places a non-blocking placeholder guard so Paseo's built-in title generator does not overwrite the custom title (while still letting worktrees auto-name their Git branches). In `workspace.create.after`, the plugin runs a single-turn hidden background agent (`background: true`, `autoArchive: true`, with a JSON output schema) using the provider and model resolved from Paseo's `metadataGeneration.providers` setting, then writes the resulting title back with `paseo.workspaces.ref(id).setTitle(...)`.

When an empty workspace is created first and receives its first message later, `agent.turn.after` reads the first prompt from the agent timeline and fills in the workspace title if the workspace is still untitled.

## Setup

Requires Paseo 0.16.0 or later and at least one enabled provider on the daemon host. No separate API keys, accounts, or external tools are required. Configure your preferred model under Settings > Host > Metadata; in Manual mode the plugin uses that exact provider and model list, and in Automatic mode it matches Paseo's built-in fast-model order before falling back to an enabled default model.

Open Settings > Plugins > Custom Title (or search for "Custom Title settings" in the Command Center) to edit the global title prompt, maximum length, and behavior toggles.

## Settings and capabilities

- Edit the global title style prompt and maximum title length (8 to 80 characters) directly from Paseo Settings, with instant effect and one-click reset to defaults.
- View the currently resolved Metadata Generation mode and model directly inside the settings screen.
- Toggle global title generation on or off at any time.
- Optionally defer to repository-level `paseo.json` files that already define `metadataGeneration.title.instructions`.
- Optionally auto-title empty workspaces after their first agent turn completes.
- When regenerating a title, focus on the latest user messages and keep the first message as background (acknowledgements like "continue" or "ok" are skipped), so titles follow conversations that drift. Can be turned off in settings.
- Regenerate any workspace title on demand (including older sessions): click the Sparkles header button, rename a workspace to `/ai` (or `/ai <optional hint>`), run `/retitle [optional hint]` in the composer, trigger the Command Center action, or send a `paseo-custom-title.retitleRequest` workspace metadata signal from another plugin.

## Data access and limits

To generate titles, the plugin sends workspace prompts (up to 3,000 characters), attachment filenames, and optional `/retitle` hints to the provider and model configured in Paseo's Metadata Generation settings via Paseo's native background agent API. When "Respect repository paseo.json" is enabled, the plugin performs read-only filesystem lookups upward from the workspace directory to check for a Git repository root `paseo.json`. Plugin settings are stored as host-scoped JSON through Paseo's plugin settings API. The plugin installs no external software and makes no direct third-party network requests outside Paseo.

Limitations: this plugin customizes workspace titles only; commit messages, pull request drafts, and worktree branch names continue to use Paseo's built-in metadata generation and repository `paseo.json` settings. Because Paseo does not expose a hook to cancel built-in metadata generation, Paseo's built-in generator may still run in the background, though its title write is skipped when guarded by this plugin.

## More Paseo plugins

Companion plugins from the same author that pair well with Custom Title:

- **[Tree Sidebar](https://github.com/NightWatcher314/paseo-tree-sidebar)** — Agent tree sidebar that nests sub-agents, background tasks, and linked git worktrees under their parent session, with inline search, filtering, pins, and folding. Integrates directly with Custom Title for one-click **AI rename**.
- **[Reply Quote](https://github.com/NightWatcher314/paseo-reply-quote)** — Quote any part of an agent's reply into the composer, with a selection bar on desktop/web and a quote sheet with turn outline on iOS and Android.
- **[Live Browser](https://github.com/NightWatcher314/paseo-live-browser)** — Shared live Chromium browser on the daemon host that agents drive while you watch and take over from desktop or phone.
- **[Usage Bridge](https://github.com/NightWatcher314/paseo-usage-bridge)** — Bridge any executable script into Paseo Usage to track quotas, rolling windows, and balances from relays or custom APIs.
- **[Paseo Loader](https://github.com/NightWatcher314/paseo-loader)** — Replace Paseo's working dot loader with a spinning symbol, cycling status words, and pulsing dots.
