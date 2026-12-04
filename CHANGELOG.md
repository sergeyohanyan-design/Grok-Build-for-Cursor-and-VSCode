# Changelog

## 1.0.10 — 2026-12-05

### Fixed

- Keep the authentication error visible when Grok requires sign-in during session startup. The chat restores the sign-in panel even after the welcome screen was dismissed, and its sign-in button runs `grok login`.
- Keep the generic restart message for other CLI exits.

### GitHub Releases VSIX

- `grok-build-1.0.10.vsix`

## 1.0.9 — 2026-10-27

> Long-running ACP prompts now stay connected while the agent is still producing protocol traffic.

### Fixed

- Replace the fixed 30-minute `session/prompt` wall-clock timeout with a 30-minute idle timeout that resets on valid ACP traffic.
- Keep a separate 24-hour absolute safety cap so a continuously active but never-ending prompt still terminates.
- Preserve the existing timeout behavior for initialization and other ACP requests.

### GitHub Releases VSIX

- `grok-build-1.0.9.vsix`

## 1.0.8 — 2026-09-06

> App icon: the real Grok black-hole mark, traced from the source art, in build brackets.

### Changed

- Marketplace, activity bar, and in-chat mark are now the actual xAI Grok mark instead of a freehand approximation. The glyph is not a ring with a slash through it: it is two interlocking curved shapes with a tapering spike, and the dark centre is open space rather than an enclosed hole. Redrawing it by eye kept losing that, so the contours are traced from the source art — marching squares on the greyscale at 0.5px tolerance, 173 points across four paths. The brackets stay; the glyph on its own is xAI's mark, the brackets are what make it Grok *Build*.

### Known limit

- The mark is 2.16:1, so inside a square icon box it can only be 24x11. It is crisp from about 36 device px up (any display scaling above 100%) and soft but still legible at exactly 24.

### GitHub Releases VSIX

- `grok-build-1.0.8.vsix`

## 1.0.7 — 2026-09-06

> App icon: Grok Build G-mark (open G + spur).

### Changed

- Marketplace, activity bar, and in-chat mark use the G-mark that reads at 16px. The nested official Grok `</>` glyph looked like a generic code icon in the listing.

### Release

- Always bump the version before publishing. Never replace an existing `vX.Y.Z` VSIX in place.
- GitHub Releases VSIX: `grok-build-1.0.7.vsix`

## 1.0.6 — 2026-09-06

> Slash commands actually run, chat scroll no longer fights you, Node 24 tests collect.

### Fixed

- Slash commands grok advertises over ACP (`/compact`, `/context`, `/session-info`, `/imagine`, skills, …) are sent as the **whole prompt**. The active-file chip no longer wraps `/compact` into a normal chat turn, so grok intercepts the builtin. Command Palette **Grok: Compact Conversation** sends `/compact` instead of a toast. Enter on a slash pick runs it; Tab still completes so you can add args. `/imagine` can still attach a reference photo.
- Chat auto-scroll follows new output **only while you are at the bottom**. Scroll up to read earlier messages while Grok works; scroll back down to catch up.
- `npm test` on Node 24: vitest uses the forks pool so suites collect (was "No test suite found" in every file).

### GitHub Releases VSIX

- `grok-build-1.0.6.vsix`

## 1.0.5 — 2026-08-16

> Independent product **Grok Build for Cursor and VSCode** (`SergeyOhanyan.grok-build`). Based on [SahilRakhaiya05/Grok-Build-GUI](https://github.com/SahilRakhaiya05/Grok-Build-GUI) 1.0.4 (MIT). Full host — voice included. Built first for Cursor; also runs in VS Code.

### Identity

- Publisher `SergeyOhanyan`, extension id `SergeyOhanyan.grok-build`
- Display name **Grok Build for Cursor and VSCode**
- GitHub Releases VSIX: `grok-build-1.0.5.vsix`
- Open VSX and VS Code Marketplace publish are manual and separate
- Does not overlay or share an id with `sahilrakhaiya.grok-build-gui`

### Added

- Windows `System.Speech` STT (sync `Recognize()` + stop-file) and optional SAPI TTS after voice-submitted turns
- `grok.voiceEngine` (`auto` / `windows` / `xai`) plus send-phrase, TTS, and xAI fallback settings
- Chat clipboard + undo: webview `e.code` handlers, host `vscode.env.clipboard` bridge, and `focusedView == grok.chat || grok.chatFocus` keybindings
- ACP screenshot / image vision (`image` content blocks), clipboard image paste, and path-less drag-drop
- Windows file-picker fix (`canSelectFolders: false`) and `/C:/…` drop-path normalization
- Chat scroll so new agent text stays below tool groups

### Docs

- README rewritten for this fork (VSIX install, voice, attach/vision, clipboard)

### Packaging

- Full-build VSIX via `npm run package:fork` (Marketplace stubs are opt-in with `MARKETPLACE_BUNDLE=1`)

## 1.0.4 — 2026-06-10

> Marketplace packaging — strips dev metadata from the VSIX, removes credential-looking sample code and env-file reads, and ships a minimal changelog for validation.

## 1.0.3 — 2026-06-10

> Marketplace-only build — strips voice/STT/WebSocket code and uses a minimal README for security scanning.

## 1.0.2 — 2026-06-10

> Marketplace packaging fix — removed remote install script examples from README and excluded dev artifacts from the VSIX.

## 1.0.1 — 2026-06-10

> Marketplace packaging fix — bundled extension, removed remote-install script strings from the VSIX.

### Fixed

- Bundle extension for Marketplace upload (no `node_modules` in VSIX)
- Sanitize onboarding UI and metadata for Marketplace security scanning

## 1.0.0 — 2026-06-10

> Initial release of Grok Build - XAI by Sahil Rakhaiya.

### Highlights

- VS Code sidebar for `grok agent stdio` over the Agent Client Protocol
- Plan / Agent / YOLO modes with client-side plan-mode enforcement
- Header model picker, effort controls, and session history
- File context chips, voice input, inline image/video generation
- Edit approval cards with diff preview

### Owner

- Repository: [github.com/SahilRakhaiya05/Grok-Build-GUI](https://github.com/SahilRakhaiya05/Grok-Build-GUI)
- Maintainer: **Sahil Rakhaiya**