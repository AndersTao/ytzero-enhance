import { handoffWatchUrl, withRedirectedMarker, youtubeVideoId } from "./core";
import { t } from "./i18n";
import { closePlaylistMenu, createPlaylistButton, createSubscribeButton, WATCH_ACTIONS_STYLE } from "./watchActions";

/*
 * Buttons in place of the subscribe button on a source-site watch page:
 * subscribe (in YT Zero), "Add to playlist" (YT Zero playlists) and YT Zero.
 * The last pauses the source player and opens the same video in the default
 * instance at the position reached; Ctrl/Cmd-click opens it in a new tab.
 */
export const WATCH_ACTIONS_ID = "ytze-watch-actions";
export const HANDOFF_BUTTON_ID = "ytze-handoff-button";
const HANDOFF_STYLE_ID = "ytze-handoff-style";
const ANCHOR_SELECTOR = "ytd-watch-metadata #subscribe-button";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const PLAY_PATH = "M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z";

export const HANDOFF_BUTTON_STYLE = `
#${HANDOFF_BUTTON_ID}{padding:0 16px 0 10px;background:#0a5fff;color:#fff}
#${HANDOFF_BUTTON_ID}:hover{background:#004fe0}
#${HANDOFF_BUTTON_ID} svg{width:18px;height:18px;margin:0;fill:#fff;stroke:#fff;stroke-width:2;stroke-linejoin:round}`;

const STYLE = `
ytd-watch-metadata #subscribe-button{display:none!important}
#${WATCH_ACTIONS_ID}{display:inline-flex;align-items:center;gap:8px;flex:none;margin-left:12px}
${HANDOFF_BUTTON_STYLE}
${WATCH_ACTIONS_STYLE}`;

export function isSourceSiteTopPage(input: string): boolean {
  try {
    return new URL(input).hostname === "www.youtube.com";
  } catch { return false; }
}

/** Where the source player is now, or 0 for a live broadcast or no player. */
export function sourcePlayerSeconds(video: { currentTime: number; duration: number } | null, live: boolean): number {
  if (!video || live || !Number.isFinite(video.duration)) return 0;
  return video.currentTime;
}

function mainVideo() {
  return document.querySelector<HTMLVideoElement>("video.html5-main-video");
}

/** The blue YT Zero button; what it opens, and how, is up to the caller. */
export function createHandoffButton(open: (event: MouseEvent) => void) {
  const button = document.createElement("button");
  button.id = HANDOFF_BUTTON_ID;
  button.type = "button";
  button.className = "ytze-watch-button";
  button.setAttribute("aria-label", t("watchInYtZero"));
  const icon = document.createElementNS(SVG_NAMESPACE, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NAMESPACE, "path");
  path.setAttribute("d", PLAY_PATH);
  icon.append(path);
  button.append(icon, document.createTextNode("YT Zero"));
  button.addEventListener("click", open);
  return button;
}

function createButton(instanceUrl: () => string) {
  return createHandoffButton((event) => {
    const video = mainVideo();
    const live = Boolean(document.querySelector(".html5-video-player")?.classList.contains("ytp-live"));
    const destination = withRedirectedMarker(handoffWatchUrl(location.href, instanceUrl(), sourcePlayerSeconds(video, live)));
    if (!destination) return;
    video?.pause();
    if (event.metaKey || event.ctrlKey) window.open(destination, "_blank", "noopener");
    else location.assign(destination);
  });
}

function ensureStyle() {
  if (document.getElementById(HANDOFF_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = HANDOFF_STYLE_ID;
  style.textContent = STYLE;
  (document.head ?? document.documentElement).append(style);
}

/** Keep the button in place across in-page navigation. Returns a teardown. */
export function installHandoffButton(instanceUrl: () => string): () => void {
  let pending = 0;
  const render = () => {
    pending = 0;
    const existing = document.getElementById(WATCH_ACTIONS_ID);
    const url = instanceUrl();
    const videoId = youtubeVideoId(location.href);
    const anchor = url && videoId && handoffWatchUrl(location.href, url, 0) ? document.querySelector(ANCHOR_SELECTOR) : null;
    if (!anchor || !videoId) {
      existing?.remove();
      closePlaylistMenu();
      // Without our buttons the page keeps its own subscribe button.
      document.getElementById(HANDOFF_STYLE_ID)?.remove();
      return;
    }
    if (existing && existing.previousElementSibling === anchor && existing.dataset.videoId === videoId) return;
    existing?.remove();
    closePlaylistMenu();
    ensureStyle();
    const actions = document.createElement("span");
    actions.id = WATCH_ACTIONS_ID;
    actions.dataset.videoId = videoId;
    actions.append(createSubscribeButton(videoId), createPlaylistButton(videoId), createButton(instanceUrl));
    anchor.after(actions);
  };
  const schedule = () => {
    if (!pending) pending = window.setTimeout(render, 200);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("yt-navigate-finish", schedule);
  render();
  return () => {
    observer.disconnect();
    document.removeEventListener("yt-navigate-finish", schedule);
    if (pending) window.clearTimeout(pending);
    closePlaylistMenu();
    document.getElementById(WATCH_ACTIONS_ID)?.remove();
    document.getElementById(HANDOFF_STYLE_ID)?.remove();
  };
}
