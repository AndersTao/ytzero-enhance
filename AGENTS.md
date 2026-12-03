# Repository working guide

This file applies to the entire `ytzero-enhance` repository. Keep it current when a product decision, integration contract, build workflow, or non-obvious browser workaround changes.

## Project purpose

YT Zero Enhance is the browser-extension companion for the self-hosted YT Zero application. It supports Chromium browsers, Firefox, and Safari on macOS/iOS/iPadOS from one TypeScript codebase.

The sibling `../ytzero` repository owns the application-side bridge. Its relevant contract is documented in `../ytzero/docs/browser-extension-integration.md`, and its configuration element is emitted by `../ytzero/ui/src/App.tsx`. Do not modify the sibling repository unless the user explicitly puts it in scope.

## Source layout

- `src/background.ts` — extension background messaging, paired-instance registry, redirects, captures, and page/player coordination.
- `src/content.ts` — top-page bridge plus embedded player controls and shortcuts. It runs in all matching frames.
- `src/instances.ts` — embedded configuration parsing, instance URL inference, matching, and settings URLs.
- `src/contract.ts` — validated, versioned application/player bridge contract and security boundaries.
- `src/core.ts` — browser-independent URL, settings, filename, timestamp, and screenshot geometry helpers.
- `src/popup.ts` and `src/options.ts` — extension UI behavior.
- `static/` — popup/options HTML and CSS; `static/icons/icon.svg` is the icon source of truth.
- `_locales/{en,pl,de}` — browser locale catalogs. Every user-facing key must exist in all three locales.
- `manifests/` — per-browser Manifest V3 inputs.
- `scripts/build.ts` — builds all browser targets, generates raster icons, syncs Safari resources, validates manifests, and creates ZIP packages.
- `PRIVACY.md` — authoritative English privacy policy linked from the README and store listings.
- `safari/YT Zero Enhance/` — checked-in containing-app/Xcode wrapper.
- `tests/` — Bun unit tests and browser UI preview fixtures.

## YT Zero pairing contract

- A signed-in YT Zero page inserts `#ytzero-enhance-configuration` as JSON inside `<body>` on every application route, not only watch pages.
- Pairing must work from any authenticated YT Zero page, including `/`, settings, history, plugin/future routes, and watch pages.
- In `src/popup.ts`, read and validate the embedded configuration before accepting an instance. The application manifest URL is used as the preferred base-URL hint.
- `inferInstanceUrl()` must retain support for an installation prefix such as `/apps/ytzero`, including when a reverse proxy exposes the app below a path.
- Do not trust configuration solely because an element has the expected ID. Always validate format, version, bridge version, events, and field shapes through the contract helpers.
- Pairing an instance requests optional host access only after the user initiates the action. Keep host permissions and origin matching as narrow as the browser APIs allow.
- Firefox loses the user-action status after an awaited promise. Inspect and validate the active pairing candidate while the popup opens, then invoke `permissions.request()` synchronously from the Connect button handler before awaiting any pairing work.
- Static content scripts run only on the required embedded-player hosts. Register `content.js` dynamically for the exact origins of paired instances and unregister it when the last instance on an origin is removed; never restore a static `<all_urls>` match.
- Do not add the `tabs` permission: `activeTab`, paired-origin access and the fixed player-host permissions cover the current tab operations.
- Multiple instances are supported. Each page uses its matching instance/profile; only supported video-link redirects use the default instance.

## Source-site handoff

- Redirects listen to both `webNavigation.onCommitted` and `onHistoryStateUpdated`: the source site switches videos in-page, so a click on a video there never commits a new document. Back/Forward (`forward_back` qualifier) never redirects, so leaving the instance with Back does not bounce the user again.
- On `www.youtube.com` watch pages the top-frame content script puts a YT Zero button after the subscribe button (`src/handoff.ts`), only when a default instance is set. It pauses the source player and opens the video in the default instance at the reached position (no position for live broadcasts); Ctrl/Cmd-click opens a new tab. The explicit click ignores the no-redirect marker.
- The same row replaces the source site's own subscribe button (hidden with CSS only while our buttons are shown) with a blue subscribe button and an "Add to playlist" button, both acting on the default instance (`src/watchActions.ts`, API calls in `src/library.ts`). Subscribe follows/unfollows the channel with `PUT /api/channels/:id/follow`; its state comes from `GET /api/channels/:id` (404 = not followed). The channel id is read from the page's own player (`movie_player.getPlayerResponse()` in the `MAIN` world, checked against the video id) because the DOM only carries the handle. The playlist menu lists `GET /api/playlists?video_id=` with a tick where the video is, toggles with `POST /api/playlists/:id/videos` / `DELETE …/videos/:videoId`, and can create a playlist holding the video. The content script cannot call the instance itself (page CORS), so it sends `ytze-library` messages to the background, which accepts them only from a source-site top frame, only for the video in the tab's address, and a follow only for the channel it reads from that tab's player itself.
- The page must not be able to drive these buttons: every state-changing handler ignores events with `isTrusted === false`. The menu stays in plain page DOM, not a shadow root, because the source site's hotkeys skip a key only when its target is a field and a shadow root retargets it to the host; instead window-level capture listeners (which run before the page's own) stop keys typed in the menu and handle Escape.
- A source-site player embedded on another site (an `/embed/` frame whose tab is neither the source site nor a paired instance) gets the same three buttons in its top-right corner (`src/embedActions.ts`), shown while the video is not playing, for 3 s after the pointer moves and while a button or the menu is in use. The frame asks the background (`ytze-embed-actions`) whether it qualifies; the tab's address is only readable on sites the extension may access, which are exactly the excluded ones. Library requests from such a frame are bound to the frame's own video, and the channel is read from that frame's player, which knows it only once the video plays (the subscribe button asks again on `playing`). The YT Zero button there asks the background to open the instance in a new tab (`open` action), since a frame cannot move its page.
- The embedding page is untrusted and could fade or cover the frame to steer a click (clickjacking). Subscribe and playlist actions in an embed therefore act only when IntersectionObserver v2 (`trackVisibility`) has reported the bar or menu as fully visible for at least 600 ms and the pointer has rested on that very control (a playlist row is its label) for 350 ms (restarted whenever it leaves the control or the frame), or Enter/Space was pressed on that focused control just before the click (listened for on the window, ahead of the menu’s own key handling). Our own toast sits under them, since anything over them counts as covering them. Browsers without it (Firefox, Safari today) get only the YT Zero button.
- Every hand-over to an instance watch page (automatic redirect, popup redirect, handoff button) appends `#ytRedirected` via `withRedirectedMarker()`. The YT Zero watch page reads it to offer a way back to the source video at the current position, with `#ytNoRedirect` so it is not redirected again.

- "Save for later" is a `contextMenus` item on source-site video links (any page) and on source-site watch pages (`src/saveForLater.ts`). It POSTs `{ video_id }` to the default instance's `/api/saved-for-later` with `credentials: "include"`, relying on the paired instance's host access; the instance keeps the videos in a "Saved for later" playlist shown as a row on Main. The result is shown as a per-tab badge and, on source-site pages, a toast from the top-frame content script (`ytze-toast`).

## Embedded player interaction decisions

- Treat validated `context.video.contentType` (`default`, `short`, or `livestream`) as the source of truth for player presentation. Missing or unknown values retain the legacy `/shorts` and native-live fallbacks; valid context changes apply in place without reloading the iframe.
- Shorts controls start hidden and must only reveal after pointer movement or a click/tap on the player. Autoplay, pause events, initial setup, and context changes while scrolling must not reveal them.

- Player presentation has three modes: standard, live, and shorts. The background derives shorts mode from the paired top-page `/shorts` route and verifies live mode through a narrowly scoped `MAIN`-world player probe; the iframe also keeps DOM/media fallbacks.
- Live mode shows a live-edge control, uses the seekable DVR window for progress, disables frame stepping and 2× hold, and keeps playback at 1×. Shorts mode uses compact circular controls, a lighter timeline, hides the expanded volume slider, elapsed-time label, and PiP button, and routes Up/Down from a focused iframe to the parent short-form navigator.
- Clamp the live DVR end to buffered or already observed playable media with a small safety margin. Some manifests advertise a `seekable.end()` slightly ahead of the position the native player accepts, which otherwise creates a false future section that snaps back after seeking.
- A single click on the player surface toggles play/pause.
- A double-click anywhere on the iframe surface toggles fullscreen, except when the event comes from the custom controls. Do not depend on the upstream player's `.html5-video-player` class for the double-click target.
- Fullscreen must toggle both ways with the standard Fullscreen API and with Safari's native video fallback (`webkitEnterFullscreen` / `webkitExitFullscreen`).
- The custom control bar intentionally has no cinema button and no frame-capture button.
- The captions button opens a local-player-style menu with an on/off switch and the validated `player.captions.availableLanguages` catalog. Choosing a language must update the native caption track without reloading the iframe; use a narrowly validated background `scripting.executeScript` call in the frame's `MAIN` world. Feature-detect the current `captions` options, use an exact native track when available, otherwise use a validated `translationLanguages` entry and a translatable source track, and disable captions with an empty track.
- Apply the profile caption default only once per embedded player. A user toggle or language selection is local to that player and must not be overwritten by later context updates. Serialize caption operations so a delayed default cannot win a race with user input.
- Treat the result of that player operation as the caption switch's source of truth. Support both the classic `.ytp-subtitles-button` and current `.ytmClosedCaptioningButtonButton` only for initial state or operation verification; native button state must not overwrite a completed custom operation.
- Keep `C` as the quick captions toggle and keep the selected language local to the current embedded player. The profile's default language remains owned by YT Zero.
- Frame capture functionality must remain available through the `S` shortcut, extension popup, background messages, and the `capture-frame` bridge command. Removing a controls button does not authorize removing capture logic.
- The `T` shortcut may request YT Zero theatre/cinema behavior on the containing application page even though there is no cinema button in the embedded controls.
- Keep keyboard shortcuts usable without focusing the embedded iframe first, subject to editable-target guards.
- Do not add native `title` tooltips to the embedded player surface. Keep controls accessible with `aria-label` and use the player-owned progress tooltip or toast for visible feedback; browser tooltips cover the video and conflict with those surfaces.
- Native upstream UI suppression must preserve video, captions, loading, and advertisement layers and tolerate both classic and experimental controls.
- Do not declare `player.css` as a static manifest content-script stylesheet. The background must validate the exact embedded frame and paired parent tab before inserting it with `scripting.insertCSS`; unpaired embeds must receive neither the stylesheet nor custom control DOM.

## Extension lifecycle and cross-browser behavior

- Treat an invalidated extension context as a teardown signal. Content scripts from an older extension build must remove controls/listeners instead of continuing with a dead runtime.
- Keep Chrome callback APIs and Firefox promise APIs behind the helpers in `src/webext.ts`.
- Messages crossing page/extension isolated worlds use validated JSON-string details. Preserve synchronous ownership/claim behavior for screenshot events.
- Keep the macOS frame-capture command on physical `Control+Shift+S` (`MacCtrl+Shift+S` in manifests), not `Option+Shift+S`; Option-based letter shortcuts intercept characters such as Polish `Ś` in editable fields.
- Avoid adding remotely hosted executable code; store packages must contain reviewable code.
- Keep Firefox `browser_specific_settings.gecko.data_collection_permissions.required` set to `["none"]`. AMO requires the declaration even though the extension does not collect or transmit data; the build check enforces it.
- Keep Firefox `strict_min_version` at 128 or newer while the manifest uses `optional_host_permissions`; this applies to desktop and the inherited Android minimum.
- Avoid `innerHTML` assignments in production extension code. AMO flags them even for controlled markup; construct UI nodes and replace trusted SVG children through DOM APIs instead.
- Public-facing copy must not use the upstream platform's brand name or mechanically substitute an abbreviation. Describe the behavior naturally with terms such as supported video links, embedded player, source site, or player hosts. Technical domains, manifest permissions, code identifiers, and selectors may retain their required literal values.

## Generated files and Safari

Do not hand-edit or commit generated output:

- `dist/`
- `artifacts/`
- `static/icons/icon-*.png`

GitHub releases are built by `.github/workflows/release.yml` after pushing a `vX.Y.Z` tag. The tag must exactly match `package.json`; the workflow runs checks, packages all browser targets and uploads the generated archives as release assets.
- `safari/YT Zero Enhance/Shared (Extension)/Resources/`
- generated Safari app icon PNGs

Use `bun run build` to regenerate them. `bun run safari:project` replaces the generated Xcode wrapper, so use it only when converter-level project structure must change. Once Team/signing values are configured, normal builds should synchronize resources without overwriting signing state.

The logo must match the canonical app icon from `../ytzero/app/src/app-icon.ts`: color `#0a5fff`, the rounded play path, and the same 112/288 layout. Keep `static/icons/icon.svg` synchronized with `scripts/build.ts`; the build check enforces it and Resvg generates clean toolbar and app sizes.

Never commit certificates, private keys, provisioning profiles, archives, Xcode user data, or local signing state.

## Validation

Use Bun 1.3 or newer. Before handing off a change, run:

```bash
bun run check
```

This performs TypeScript checking, all Bun tests, all browser builds, locale validation, and manifest validation. Add or update a focused regression test for behavior changes. Keep UI preview fixtures consistent with production controls and onboarding copy.

For release packaging, run:

```bash
bun run package
```

The version in `package.json` and every `manifests/*.json` file must match. Artifact filenames derive from `package.json`.

## Documentation and repository policy

- README is the primary public guide and should remain suitable for an international audience.
- Do not copy or create a wiki in this repository.
- Keep manual installation instructions for Chromium, Edge, Firefox, Safari macOS, and Safari iPhone/iPad in README.
- Store badges remain commented out until their listings are public. Use official artwork and replace the placeholder listing URLs only after publication.
- Update `PRIVACY.md` for any data, permission, host-access, or disclosure change.
- Update `docs/embedded-player-compatibility.md` for browser/player limitations or workarounds.
- Preserve unrelated user changes in the worktree and do not stage, commit, or rewrite them unless asked.
