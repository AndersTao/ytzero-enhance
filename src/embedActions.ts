import { createHandoffButton, HANDOFF_BUTTON_ID, HANDOFF_BUTTON_STYLE, sourcePlayerSeconds } from "./handoff";
import { t } from "./i18n";
import { showPageToast } from "./toast";
import { type ClickGuard, closePlaylistMenu, createPlaylistButton, createSubscribeButton, PLAYLIST_BUTTON_ID, PLAYLIST_MENU_ID, SUBSCRIBE_BUTTON_ID, SUBSCRIBE_RETRY_EVENT, WATCH_ACTIONS_STYLE } from "./watchActions";
import { callApi, ext } from "./webext";

/*
 * The watch page's three buttons in a source-site player embedded on some
 * other site: subscribe and "Add to playlist" in YT Zero, and YT Zero, which
 * pauses the player and opens the video in the default instance in a new tab
 * (the frame cannot take the page it sits in elsewhere). They sit in the
 * player's top-right corner and come and go with the player's own controls.
 * Never on an instance page: its embeds are YT Zero's own player.
 *
 * The page around the frame is anyone's, and it could fade the player out or
 * cover it to steer a click onto subscribe or a playlist. Those act only
 * while the browser vouches that what was clicked is in plain view
 * (IntersectionObserver's visibility tracking); where it cannot, as in
 * Firefox and Safari today, only the YT Zero button is offered, which merely
 * opens a tab.
 */
export const EMBED_ACTIONS_ID = "ytze-embed-actions";
const EMBED_STYLE_ID = "ytze-embed-style";
// The toast stays under the bar and menu (see STYLE): anything over them,
// even its shadow, would count as covering them and hold their clicks back.
// Smaller than this, three buttons would cover the video.
const MIN_WIDTH = 400;
const MIN_HEIGHT = 220;
// How long a bar or menu must have been in plain view before a click on it counts.
const STEADY_MS = 600;
// How long the pointer must have rested on a control before a click on it counts.
const REST_MS = 350;
// How soon after Enter or Space the click it makes arrives.
const KEY_CLICK_MS = 500;
// How long the buttons stay after the pointer last moved over a playing video.
const IDLE_MS = 3_000;

const STYLE = `
${WATCH_ACTIONS_STYLE}
${HANDOFF_BUTTON_STYLE}
#${EMBED_ACTIONS_ID}{position:fixed;top:60px;right:12px;z-index:2147483000;display:flex;gap:8px;transition:opacity .25s}
#${EMBED_ACTIONS_ID}[hidden]{display:none}
#${PLAYLIST_MENU_ID}{z-index:2147483001!important}
#ytze-toast{z-index:2147482000!important}
#${EMBED_ACTIONS_ID}[data-hidden="true"]{opacity:0;pointer-events:none}
#${EMBED_ACTIONS_ID} .ytze-watch-button{height:32px;padding:0 14px;font-size:13px;line-height:32px;box-shadow:0 1px 4px rgba(0,0,0,.4)}
#${EMBED_ACTIONS_ID} #${HANDOFF_BUTTON_ID}{padding:0 14px 0 10px}
#${EMBED_ACTIONS_ID} #${PLAYLIST_BUTTON_ID}{background:rgba(0,0,0,.65);color:#fff}
#${EMBED_ACTIONS_ID} #${PLAYLIST_BUTTON_ID}:hover{background:rgba(0,0,0,.8)}
#${EMBED_ACTIONS_ID} #${SUBSCRIBE_BUTTON_ID}[data-followed="true"]{background:rgba(0,0,0,.65);color:#9dbcff}
#${EMBED_ACTIONS_ID} #${SUBSCRIBE_BUTTON_ID}[data-followed="true"]:hover{background:rgba(0,0,0,.8)}
`;

/** Whether the background lets this frame show the buttons: an embed on a page that is neither the source site nor an instance. */
export async function embedActionsAllowed(): Promise<boolean> {
  const answer = await callApi<any>(ext.runtime, "sendMessage", { type: "ytze-embed-actions" }).catch(() => null);
  return answer?.allowed === true;
}

const VISIBILITY_TRACKED = typeof IntersectionObserverEntry !== "undefined" && "isVisible" in IntersectionObserverEntry.prototype;

/**
 * Whether a click in the bar or menu may act. The bar or menu holding it must
 * have been fully on screen, uncovered and unfaded for a little while, so the
 * page cannot uncover it just in time; and the pointer must have rested on
 * that very control for a moment, so the page cannot slide the frame under a
 * pointer about to click something of its own. A click the keyboard makes
 * needs Enter or Space pressed on that control, which has focus, just before.
 */
function visibilityGate() {
  const visibleSince = new WeakMap<Element, number>();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const visible = (entry as IntersectionObserverEntry & { isVisible?: boolean }).isVisible === true;
      if (!visible) visibleSince.delete(entry.target);
      else if (!visibleSince.has(entry.target)) visibleSince.set(entry.target, entry.time);
    }
  }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
  // A playlist row's box sits in its label: the row is one control.
  const control = (element: Element | null) => element?.closest("label") ?? element?.closest("button, input") ?? null;
  let hovered: Element | null = null;
  let hoveredSince = 0;
  // The last Enter or Space, for a click the keyboard makes on the control it was pressed on.
  let pressed: { target: Element | null; at: number } | null = null;
  const forget = () => {
    hovered = null;
    hoveredSince = 0;
  };
  const over = (event: PointerEvent) => {
    const next = control(event.target as Element | null);
    // Arriving from outside the frame, or onto another control, starts the wait over.
    if (next !== hovered || !event.relatedTarget) {
      hovered = next;
      hoveredSince = event.timeStamp;
    }
  };
  const out = (event: PointerEvent) => {
    const to = event.relatedTarget as Node | null;
    if (!to || !hovered?.contains(to)) forget();
  };
  const down = () => { pressed = null; };
  const key = (event: KeyboardEvent) => {
    pressed = event.key === "Enter" || event.key === " " ? { target: event.target as Element | null, at: event.timeStamp } : null;
  };
  document.addEventListener("pointerover", over, true);
  document.addEventListener("pointerout", out, true);
  document.addEventListener("pointerdown", down, true);
  // On the window, which hears keys before the menu's own listeners stop them.
  window.addEventListener("keydown", key, true);
  const mayAct: ClickGuard = (target) => {
    const holder = target.closest(`#${EMBED_ACTIONS_ID}, #${PLAYLIST_MENU_ID}`);
    const since = holder ? visibleSince.get(holder) : undefined;
    if (since === undefined || performance.now() - since < STEADY_MS) return false;
    const aimed = control(target);
    if (!aimed) return false;
    const now = performance.now();
    if (pressed && now - pressed.at < KEY_CLICK_MS && pressed.target && aimed.contains(pressed.target) && document.activeElement === pressed.target) return true;
    return hovered === aimed && now - hoveredSince >= REST_MS;
  };
  return {
    mayAct,
    watch: (element: Element) => observer.observe(element),
    stop: () => {
      observer.disconnect();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    },
  };
}

function player() {
  return document.getElementById("movie_player");
}

/** Shows the buttons in this embedded player. Returns a teardown. */
export function installEmbedActions(videoId: string): () => void {
  const style = document.createElement("style");
  style.id = EMBED_STYLE_ID;
  style.textContent = STYLE;
  (document.head ?? document.documentElement).append(style);

  const gate = VISIBILITY_TRACKED ? visibilityGate() : null;
  const subscribe = gate ? createSubscribeButton(videoId, gate.mayAct) : null;
  const handoff = createHandoffButton((event) => {
    if (!event.isTrusted) return;
    const video = document.querySelector<HTMLVideoElement>("video.html5-main-video, video");
    const seconds = sourcePlayerSeconds(video, Boolean(player()?.classList.contains("ytp-live")));
    video?.pause();
    void callApi<any>(ext.runtime, "sendMessage", { type: "ytze-library", action: "open", videoId, seconds })
      .catch(() => null)
      .then((result) => { if (!result?.ok) showPageToast(result?.error || t("libraryFailed"), "error"); });
  });
  const actions = document.createElement("div");
  actions.id = EMBED_ACTIONS_ID;
  if (gate && subscribe) actions.append(subscribe, createPlaylistButton(videoId, gate.mayAct));
  actions.append(handoff);
  gate?.watch(actions);

  // Up while the video is not playing, for a while after the pointer moves
  // over the player, and while the pointer is on a button or the menu is
  // open; out of the way otherwise, as the player's own controls are.
  let stirred = 0;
  const update = () => {
    const room = window.innerWidth >= MIN_WIDTH && window.innerHeight >= MIN_HEIGHT;
    const video = document.querySelector<HTMLVideoElement>("video.html5-main-video, video");
    const playing = Boolean(video && !video.paused && !video.ended);
    const quiet = playing && !stirred && !actions.matches(":hover") && !document.getElementById(PLAYLIST_MENU_ID);
    actions.hidden = !room;
    actions.dataset.hidden = String(quiet);
  };
  const stir = () => {
    window.clearTimeout(stirred);
    stirred = window.setTimeout(() => { stirred = 0; update(); }, IDLE_MS);
    update();
  };
  const settle = () => {
    window.clearTimeout(stirred);
    stirred = 0;
    update();
  };
  let menu: Element | null = null;
  const attach = () => {
    if (!actions.isConnected) (document.body ?? document.documentElement).append(actions);
    const openMenu = document.getElementById(PLAYLIST_MENU_ID);
    if (gate && openMenu && openMenu !== menu) gate.watch(menu = openMenu);
    if (!openMenu) update();
  };
  const tree = new MutationObserver(attach);
  tree.observe(document.body ?? document.documentElement, { childList: true });
  const retry = () => subscribe?.dispatchEvent(new Event(SUBSCRIBE_RETRY_EVENT));
  const PLAYBACK_EVENTS = ["playing", "pause", "ended"] as const;
  for (const type of PLAYBACK_EVENTS) document.addEventListener(type, update, true);
  document.addEventListener("playing", retry, true);
  document.addEventListener("pointermove", stir, true);
  document.documentElement.addEventListener("pointerleave", settle);
  actions.addEventListener("pointerleave", update);
  window.addEventListener("resize", update);
  attach();

  return () => {
    tree.disconnect();
    gate?.stop();
    window.clearTimeout(stirred);
    for (const type of PLAYBACK_EVENTS) document.removeEventListener(type, update, true);
    document.removeEventListener("playing", retry, true);
    document.removeEventListener("pointermove", stir, true);
    document.documentElement.removeEventListener("pointerleave", settle);
    window.removeEventListener("resize", update);
    closePlaylistMenu();
    actions.remove();
    style.remove();
  };
}
