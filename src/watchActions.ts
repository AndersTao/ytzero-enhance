import { t } from "./i18n";
import { PLAYLIST_NAME_MAX, type LibraryPlaylist } from "./library";
import { showPageToast } from "./toast";
import { callApi, ext } from "./webext";

/*
 * The subscribe button and "Add to playlist" on a source-site watch page.
 * Both act on the default instance, not the source site: subscribing follows
 * the channel in YT Zero, and the playlist menu lists the profile's YT Zero
 * playlists, ticked where the video already is.
 */
export const SUBSCRIBE_BUTTON_ID = "ytze-subscribe-button";
export const PLAYLIST_BUTTON_ID = "ytze-playlist-button";
export const PLAYLIST_MENU_ID = "ytze-playlist-menu";
export const SUBSCRIBE_RETRY_EVENT = "ytze-subscribe-retry";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const CHECK_PATH = "M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z";
const PLAYLIST_ADD_PATH = "M14 10H3v2h11v-2zm0-4H3v2h11V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM3 16h7v-2H3v2z";
const KEY_EVENTS = ["keydown", "keypress", "keyup"] as const;
const CHANNEL_ATTEMPTS = 12;
const CHANNEL_RETRY_MS = 500;

export const WATCH_ACTIONS_STYLE = `
.ytze-watch-button{display:inline-flex;align-items:center;gap:6px;flex:none;box-sizing:border-box;height:36px;margin:0;padding:0 16px;border:0;border-radius:18px;font:500 14px/36px "Roboto","Arial",sans-serif;white-space:nowrap;cursor:pointer}
.ytze-watch-button:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.ytze-watch-button:disabled{cursor:default;opacity:.6}
.ytze-watch-button svg{width:20px;height:20px;margin-left:-4px;fill:currentColor}
#${SUBSCRIBE_BUTTON_ID}{background:#0a5fff;color:#fff}
#${SUBSCRIBE_BUTTON_ID}:hover:not(:disabled){background:#004fe0}
#${SUBSCRIBE_BUTTON_ID}[data-followed="true"]{background:rgba(10,95,255,.14);color:#0a5fff}
#${SUBSCRIBE_BUTTON_ID}[data-followed="true"]:hover{background:rgba(10,95,255,.22)}
html[dark] #${SUBSCRIBE_BUTTON_ID}[data-followed="true"]{background:rgba(10,95,255,.28);color:#9dbcff}
html[dark] #${SUBSCRIBE_BUTTON_ID}[data-followed="true"]:hover{background:rgba(10,95,255,.38)}
#${PLAYLIST_BUTTON_ID}{background:rgba(0,0,0,.05);color:#0f0f0f}
#${PLAYLIST_BUTTON_ID}:hover{background:rgba(0,0,0,.1)}
html[dark] #${PLAYLIST_BUTTON_ID}{background:rgba(255,255,255,.1);color:#f1f1f1}
html[dark] #${PLAYLIST_BUTTON_ID}:hover{background:rgba(255,255,255,.2)}
#${PLAYLIST_MENU_ID} .menu{box-sizing:border-box;width:280px;max-width:calc(100vw - 16px);padding:8px 0;border-radius:12px;background:#fff;color:#0f0f0f;box-shadow:0 4px 32px rgba(0,0,0,.3);font:400 14px/20px "Roboto","Arial",sans-serif}
#${PLAYLIST_MENU_ID} .menu.dark{background:#282828;color:#f1f1f1}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-title{padding:8px 16px 12px;font-size:16px;font-weight:500}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-list{max-height:300px;overflow-y:auto}
#${PLAYLIST_MENU_ID} .menu label{display:flex;align-items:center;gap:12px;padding:8px 16px;cursor:pointer}
#${PLAYLIST_MENU_ID} .menu label:hover{background:rgba(127,127,127,.15)}
#${PLAYLIST_MENU_ID} .menu input[type=checkbox]{width:18px;height:18px;margin:0;flex:none;accent-color:#0a5fff;cursor:pointer}
#${PLAYLIST_MENU_ID} .menu label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-status{padding:8px 16px;opacity:.7}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-status:empty{display:none}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-footer{margin-top:8px;padding:8px 16px 0;border-top:1px solid rgba(127,127,127,.25)}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-new{display:flex;align-items:center;gap:12px;width:100%;padding:8px 0;border:0;background:none;color:inherit;font:inherit;font-weight:500;text-align:left;cursor:pointer}
#${PLAYLIST_MENU_ID} .menu .ytze-menu-new svg{width:20px;height:20px;fill:currentColor}
#${PLAYLIST_MENU_ID} .menu form{display:flex;gap:8px;padding:4px 0}
#${PLAYLIST_MENU_ID} .menu [hidden]{display:none!important}
#${PLAYLIST_MENU_ID} .menu input[type=text]{flex:1;min-width:0;padding:6px 8px;border:0;border-bottom:1px solid currentColor;background:none;color:inherit;font:inherit;outline:none}
#${PLAYLIST_MENU_ID} .menu input[type=text]:focus{border-bottom-color:#0a5fff}
#${PLAYLIST_MENU_ID} .menu form button{padding:0 14px;height:32px;border:0;border-radius:16px;background:#0a5fff;color:#fff;font:500 14px "Roboto","Arial",sans-serif;cursor:pointer}
#${PLAYLIST_MENU_ID} .menu form button:disabled{opacity:.5;cursor:default}
`;

function askLibrary<T = any>(message: Record<string, unknown>): Promise<T | { ok: false; error: string }> {
  return callApi<T>(ext.runtime, "sendMessage", { type: "ytze-library", ...message })
    .catch(() => ({ ok: false as const, error: t("libraryFailed") }));
}

function icon(path: string) {
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(SVG_NAMESPACE, "path");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
}

/**
 * Whether a click on an element may act. Always on the source site's own
 * watch page; an embed on another site passes one that checks the page has
 * not hidden or covered the player to steer a click onto it.
 */
export type ClickGuard = (target: Element) => boolean;
const anyClick: ClickGuard = () => true;

function wait(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Follows or unfollows the video's channel in YT Zero. Starts disabled until the state is known. */
export function createSubscribeButton(videoId: string, mayAct: ClickGuard = anyClick) {
  const button = document.createElement("button");
  button.id = SUBSCRIBE_BUTTON_ID;
  button.type = "button";
  button.className = "ytze-watch-button";
  button.setAttribute("aria-label", t("subscribeInYtZero"));
  let channelId = "";
  let followed = false;
  let lastError = "";
  const show = () => {
    button.dataset.followed = String(followed);
    button.setAttribute("aria-pressed", String(followed));
    button.replaceChildren(...(followed ? [icon(CHECK_PATH)] : []), document.createTextNode(t(followed ? "subscribed" : "subscribe")));
  };
  const load = async () => {
    button.disabled = true;
    for (let attempt = 0; attempt < CHANNEL_ATTEMPTS; attempt++) {
      // The player switches to the new video a moment after an in-page navigation.
      if (attempt) await wait(CHANNEL_RETRY_MS);
      if (attempt && !button.isConnected) return;
      const state = await askLibrary<any>({ action: "channel", videoId });
      if (state.ok) {
        channelId = state.channelId;
        followed = state.followed === true;
        lastError = "";
        break;
      }
      lastError = state.error ?? "";
      if (!("retry" in state) || !state.retry) break;
    }
    show();
    button.disabled = false;
  };
  button.addEventListener("click", async (event) => {
    // Only the user's own click, never one the page makes up.
    if (!event.isTrusted || !mayAct(button)) return;
    if (!channelId) {
      if (lastError) showPageToast(lastError, "error");
      void load();
      return;
    }
    button.disabled = true;
    const next = !followed;
    const result = await askLibrary<any>({ action: "follow", videoId, channelId, followed: next });
    button.disabled = false;
    if (!result.ok) {
      showPageToast(result.error, "error");
      return;
    }
    followed = next;
    show();
    showPageToast(t(followed ? "subscribedToast" : "unsubscribedToast"), "success");
  });
  // An embedded player names the channel only once it plays; the embed asks
  // again then. Looking it up changes nothing, so anyone may ask.
  button.addEventListener(SUBSCRIBE_RETRY_EVENT, () => {
    if (!channelId && !button.disabled) void load();
  });
  show();
  void load();
  return button;
}

let closeOpenMenu: (() => void) | null = null;

export function closePlaylistMenu() {
  closeOpenMenu?.();
}

function playlistRow(playlist: LibraryPlaylist, videoId: string, mayAct: ClickGuard) {
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = playlist.hasVideo;
  const name = document.createElement("span");
  name.textContent = playlist.name;
  label.title = playlist.name;
  label.append(box, name);
  box.addEventListener("change", async (event) => {
    const present = box.checked;
    if (!event.isTrusted || !mayAct(box)) {
      box.checked = !present;
      return;
    }
    box.disabled = true;
    const result = await askLibrary<any>({ action: "playlist-video", playlistId: playlist.id, videoId, present });
    box.disabled = false;
    if (!result.ok) {
      box.checked = !present;
      showPageToast(result.error, "error");
      return;
    }
    showPageToast(`${t(present ? "addedToPlaylist" : "removedFromPlaylist")} ${playlist.name}`, "success");
  });
  return label;
}

function openPlaylistMenu(button: HTMLElement, videoId: string, mayAct: ClickGuard) {
  closePlaylistMenu();
  // Plain page DOM, not a shadow root: the source site's hotkeys skip an
  // event only when its target is a field, and a shadow root would hide that.
  const host = document.createElement("div");
  host.id = PLAYLIST_MENU_ID;
  Object.assign(host.style, { position: "fixed", zIndex: "2300", left: "0", top: "0" });
  const menu = document.createElement("div");
  menu.className = document.documentElement.hasAttribute("dark") ? "menu dark" : "menu";
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-label", t("addToPlaylist"));
  const title = document.createElement("div");
  title.className = "ytze-menu-title";
  title.textContent = t("saveVideoTo");
  const list = document.createElement("div");
  list.className = "ytze-menu-list";
  const status = document.createElement("div");
  status.className = "ytze-menu-status";
  status.textContent = t("loadingPlaylists");

  const footer = document.createElement("div");
  footer.className = "ytze-menu-footer";
  const newButton = document.createElement("button");
  newButton.type = "button";
  newButton.className = "ytze-menu-new";
  newButton.append(icon("M20 11h-7V4h-2v7H4v2h7v7h2v-7h7z"), document.createTextNode(t("newPlaylist")));
  const form = document.createElement("form");
  form.hidden = true;
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = PLAYLIST_NAME_MAX;
  nameInput.placeholder = t("playlistName");
  nameInput.setAttribute("aria-label", t("playlistName"));
  const create = document.createElement("button");
  create.type = "submit";
  create.textContent = t("createPlaylist");
  form.append(nameInput, create);
  footer.append(newButton, form);
  menu.append(title, list, status, footer);
  host.append(menu);

  newButton.addEventListener("click", () => {
    newButton.hidden = true;
    form.hidden = false;
    nameInput.focus();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!event.isTrusted || !mayAct(create)) return;
    const name = nameInput.value.trim();
    if (!name) return;
    create.disabled = true;
    nameInput.disabled = true;
    const result = await askLibrary<any>({ action: "create-playlist", name, videoId });
    create.disabled = false;
    nameInput.disabled = false;
    if (!result.ok) {
      showPageToast(result.error, "error");
      return;
    }
    status.textContent = "";
    list.append(playlistRow(result.value, videoId, mayAct));
    nameInput.value = "";
    form.hidden = true;
    newButton.hidden = false;
    newButton.focus();
    showPageToast(`${t("addedToPlaylist")} ${result.value.name}`, "success");
  });

  const place = () => {
    const anchor = button.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const left = Math.min(Math.max(8, anchor.left), window.innerWidth - width - 8);
    const below = anchor.bottom + 8;
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - height - 8);
    host.style.left = `${left}px`;
    host.style.top = `${top}px`;
  };
  const outside = (event: Event) => {
    const target = event.target as Node | null;
    if (target && !host.contains(target) && !button.contains(target)) close();
  };
  // The page reads keys in its own capture listeners, so ours sit on the
  // window, which sees them first: keys typed in the menu stay out of the
  // player's hotkeys, and Escape closes the menu wherever focus is.
  const keys = (event: KeyboardEvent) => {
    if (event.type === "keydown" && event.key === "Escape") {
      event.stopPropagation();
      close();
      button.focus();
      return;
    }
    if (host.contains(event.target as Node | null)) event.stopPropagation();
  };
  const close = () => {
    host.remove();
    document.removeEventListener("pointerdown", outside, true);
    for (const type of KEY_EVENTS) window.removeEventListener(type, keys, true);
    window.removeEventListener("scroll", place, true);
    window.removeEventListener("resize", place);
    button.setAttribute("aria-expanded", "false");
    closeOpenMenu = null;
  };
  closeOpenMenu = close;
  document.addEventListener("pointerdown", outside, true);
  for (const type of KEY_EVENTS) window.addEventListener(type, keys, true);
  window.addEventListener("scroll", place, true);
  window.addEventListener("resize", place);
  button.setAttribute("aria-expanded", "true");
  (document.body ?? document.documentElement).append(host);
  place();

  void askLibrary<any>({ action: "playlists", videoId }).then((result) => {
    if (!host.isConnected) return;
    if (!result.ok) {
      status.textContent = result.error;
    } else {
      status.textContent = result.value.length ? "" : t("noPlaylists");
      list.append(...result.value.map((playlist: LibraryPlaylist) => playlistRow(playlist, videoId, mayAct)));
      list.querySelector("input")?.focus();
    }
    place();
  });
}

/** Opens the profile's YT Zero playlists, like the source site's own "Save" menu. */
export function createPlaylistButton(videoId: string, mayAct: ClickGuard = anyClick) {
  const button = document.createElement("button");
  button.id = PLAYLIST_BUTTON_ID;
  button.type = "button";
  button.className = "ytze-watch-button";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.append(icon(PLAYLIST_ADD_PATH), document.createTextNode(t("addToPlaylist")));
  button.addEventListener("click", (event) => {
    if (!event.isTrusted || !mayAct(button)) return;
    if (document.getElementById(PLAYLIST_MENU_ID)) closePlaylistMenu();
    else openPlaylistMenu(button, videoId, mayAct);
  });
  return button;
}
