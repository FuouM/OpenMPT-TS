# Rules for agents

- `npm run typecheck` and `npm test` must pass. The library in `src/` has no runtime dependencies.
- Node runs the `.ts` files directly, so only use syntax that can be erased (no enums or parameter properties).

## Browser version: SoulWindow

The rules of [SoulWindow](https://github.com/FuouM/soulwindow/blob/main/AGENTS.md) for apps apply to `web/`:

- **Import, never copy.** `import "soulwindow/css"`, `soulwindow/solid`, `soulwindow/vanilla`, `soulwindow/runtime`. Do not copy SoulWindow CSS or components into the app. The drift this repo exists to end came from copies.
- **Colours come from tokens.** No hex/rgb in app CSS or components; use `var(--sys-*)`, `var(--sw-*)` and the other tokens. Canvas code uses `readTokens()`.
- **Sizes come from density.** Use `var(--sw-control-h)`, `var(--sw-icon-btn)`, `var(--sw-row-action)` etc. Do not write per-context `!important` size overrides (`#app[data-mobile] .x .win-button { width: 32px !important }`); change density or add a token upstream.
- **App CSS goes in `@layer app`.** No unlayered rules, no `!important` to win a specificity fight.
- **z-index only from `--z-*`.**
- **One layout switch.** Turn on the runtime's layout (`layout: "auto"`) and read `sw.isMobile()` / `useSoulWindow(sw).isMobile()` (true in both `mobile` and `mobile-dense`); style phones with `[data-layout^="mobile"]`, or one of the two with `[data-layout="mobile"]` / `[data-layout="mobile-dense"]`. Do not keep an app-own `data-mobile` flag, media query or saved "UI mode" beside it. Use `LayoutSwitch`, `AppBar`, `BottomNav` and `<Modal sheet>` before building your own.
- **Use the existing primitive** before making a new one: `.win-button` (not `.daw-btn`, not `.nle-modal-btn`), `.group-box` (not cards), `.ds-modal-*` (not a custom dialog), `.ds-segmented-switch` (not a custom radio row).
- **Missing something?** Add it in SoulWindow first (component + tokens + showcase entry + a page in `site/src/pages/`), tag a release, then bump the app. If that is not possible right now, put it in the app's `@layer app` with a `TODO(soulwindow):` comment so it can be moved up.

In this repo:

- `web/dom.ts` wraps the SoulWindow components for the tracker. Use its helpers in pages and dialogs.
- There is no bundler: `tools/build-web.ts` copies SoulWindow and the icons to `dist-web/`, and `web/index.html` has an import map. The page must not load anything from other servers.
