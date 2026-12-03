import { DEFAULT_SETTINGS, embeddedPlayerModeForPage, handoffWatchUrl, isRedirectableYouTubeUrl, localContentUrl, normalizeSettings, screenshotFilename, withRedirectedMarker, youtubeVideoId } from "./core";
import { EnhanceConfiguration, PLAYBACK_QUALITY_ORDER, validateEnhanceConfiguration, validateEnhanceContext, validatePlayerCommand, validatePlayerEvent, validateScreenshotRequest } from "./contract";
import { defaultPairedInstance, PairedInstance, PairedInstances, pairedInstanceForPage, PAIRED_INSTANCES_KEY } from "./instances";
import { PAIRED_INSTANCE_CONTENT_SCRIPT_ID, pairedInstanceContentScriptMatches } from "./content-registration";
import { t } from "./i18n";
import { callApi, ext } from "./webext";
import { operateYouTubeCaptions } from "./youtube-captions";
import { isSourceSiteTopPage } from "./handoff";
import { channelFollowed, createPlaylistWithVideo, setChannelFollowed, setPlaylistVideo, validChannelId, validVideoId, videoPlaylists } from "./library";
import { SAVE_FOR_LATER_LINK_MENU, SAVE_FOR_LATER_PAGE_MENU, SAVE_FOR_LATER_TARGETS, saveForLater, saveForLaterVideoId, type SaveOutcome } from "./saveForLater";

async function settings() {
  const stored = await callApi<Record<string, unknown>>(ext.storage.sync, "get", DEFAULT_SETTINGS);
  return normalizeSettings(stored as any);
}

async function pairedInstances(): Promise<PairedInstances> {
  const stored = await callApi<any>(ext.storage.local, "get", PAIRED_INSTANCES_KEY).catch(() => ({}));
  return stored?.[PAIRED_INSTANCES_KEY] && typeof stored[PAIRED_INSTANCES_KEY] === "object" ? stored[PAIRED_INSTANCES_KEY] : {};
}

async function savePairedInstances(instances: PairedInstances) {
  await callApi(ext.storage.local, "set", { [PAIRED_INSTANCES_KEY]: instances });
  await queuePairedInstanceContentScriptSync(instances);
}

async function syncPairedInstanceContentScript(instances: PairedInstances) {
  if (
    typeof ext.scripting?.getRegisteredContentScripts !== "function"
    || typeof ext.scripting?.registerContentScripts !== "function"
    || typeof ext.scripting?.unregisterContentScripts !== "function"
  ) throw new Error("Dynamic content script registration is unavailable");

  const registered = await callApi<any[]>(ext.scripting, "getRegisteredContentScripts", {});
  if (registered.some((script) => script.id === PAIRED_INSTANCE_CONTENT_SCRIPT_ID)) {
    await callApi(ext.scripting, "unregisterContentScripts", { ids: [PAIRED_INSTANCE_CONTENT_SCRIPT_ID] });
  }
  const matches = (await Promise.all(pairedInstanceContentScriptMatches(instances).map(async (pattern) => (
    await callApi<boolean>(ext.permissions, "contains", { origins: [pattern] }).catch(() => false) ? pattern : null
  )))).filter((pattern): pattern is string => Boolean(pattern));
  if (!matches.length) return;
  await callApi(ext.scripting, "registerContentScripts", [{
    id: PAIRED_INSTANCE_CONTENT_SCRIPT_ID,
    matches,
    js: ["content.js"],
    runAt: "document_idle",
    allFrames: false,
  }]);
}

let pairedInstanceContentScriptSync = Promise.resolve();
function queuePairedInstanceContentScriptSync(instances: PairedInstances) {
  pairedInstanceContentScriptSync = pairedInstanceContentScriptSync.catch(() => {}).then(() => syncPairedInstanceContentScript(instances));
  return pairedInstanceContentScriptSync;
}

async function configurationState(sender?: any) {
  const [instances, local] = await Promise.all([pairedInstances(), settings()]);
  const pageUrl = sender?.frameId === 0 ? sender?.url : sender?.tab?.url;
  const matched = pageUrl ? pairedInstanceForPage(instances, pageUrl) : null;
  const instance = matched ?? (sender?.frameId === 0 && pageUrl ? null : defaultPairedInstance(instances, local.instanceUrl));
  return { configuration: instance?.blocked ? null : instance?.configuration ?? null, instance, instances: Object.values(instances), defaultUrl: local.instanceUrl };
}

// Remove data from the superseded public-endpoint implementation. Paired
// configurations below are sourced exclusively from authenticated page DOM.
void callApi(ext.storage.local, "remove", ["ytzeRemoteConfiguration", "ytzeConfigurationDiagnostic", "ytzeConfigurationBlocked", "ytzeConfigurationFetchedAt"]).catch(() => {});
void pairedInstances().then(queuePairedInstanceContentScriptSync).catch(() => {});

async function redirect(details: any) {
  if (details.frameId !== 0 || !isRedirectableYouTubeUrl(details.url)) return;
  // Going back to a source-site page the user just left must not bounce them
  // to the instance again.
  if (Array.isArray(details.transitionQualifiers) && details.transitionQualifiers.includes("forward_back")) return;
  const config = await settings();
  if (!config.redirectEnabled) return;
  const destination = withRedirectedMarker(localContentUrl(details.url, config.instanceUrl));
  if (destination) await callApi(ext.tabs, "update", details.tabId, { url: destination }).catch(() => {});
}

const REDIRECT_FILTER = { url: [{ hostSuffix: "youtube.com" }, { hostEquals: "youtu.be" }] };
ext.webNavigation.onCommitted.addListener(redirect, REDIRECT_FILTER);
// The source site switches videos in-page (History API) without a new
// document, so a click on a video there only fires this event.
ext.webNavigation.onHistoryStateUpdated?.addListener(redirect, REDIRECT_FILTER);

async function createContextMenus() {
  if (!ext.contextMenus?.create) return;
  await callApi(ext.contextMenus, "removeAll").catch(() => {});
  const title = t("saveForLater");
  // Reads lastError, so a menu that is somehow there already is no error.
  const done = () => void ext.runtime?.lastError;
  ext.contextMenus.create({ id: SAVE_FOR_LATER_LINK_MENU, title, contexts: ["link"], targetUrlPatterns: SAVE_FOR_LATER_TARGETS }, done);
  ext.contextMenus.create({ id: SAVE_FOR_LATER_PAGE_MENU, title, contexts: ["page", "video"], documentUrlPatterns: SAVE_FOR_LATER_TARGETS }, done);
}
// Install and startup can both fire as the browser starts; one at a time, or
// both clear the menus before either adds them and the second add clashes.
let contextMenusInstalled: Promise<void> = Promise.resolve();
function installContextMenus() {
  contextMenusInstalled = contextMenusInstalled.then(createContextMenus, createContextMenus);
}
ext.runtime?.onInstalled?.addListener(installContextMenus);
ext.runtime?.onStartup?.addListener(installContextMenus);

async function reportSave(tabId: number | undefined, outcome: SaveOutcome) {
  if (typeof tabId !== "number") return;
  await ext.action?.setBadgeBackgroundColor?.({ tabId, color: outcome.tone === "success" ? "#0a5fff" : "#b42318" });
  await ext.action?.setBadgeText?.({ tabId, text: outcome.tone === "success" ? "✓" : "!" });
  setTimeout(() => void ext.action?.setBadgeText?.({ tabId, text: null }), 3_000);
  await callApi(ext.tabs, "sendMessage", tabId, { type: "ytze-toast", ...outcome }, { frameId: 0 }).catch(() => {});
}

ext.contextMenus?.onClicked?.addListener(async (info: any, tab: any) => {
  if (info.menuItemId !== SAVE_FOR_LATER_LINK_MENU && info.menuItemId !== SAVE_FOR_LATER_PAGE_MENU) return;
  const config = await settings();
  await reportSave(tab?.id, await saveForLater(saveForLaterVideoId(info), config.instanceUrl));
});

/** The channel of the video the source-site player has loaded, read from the page's own player. */
async function sourceChannelId(tabId: number, videoId: string, frameId = 0): Promise<string | null> {
  const results = await callApi<any[]>(ext.scripting, "executeScript", {
    target: { tabId, frameIds: [frameId] },
    world: "MAIN",
    args: [videoId],
    func: (expected: string) => {
      const player = document.getElementById("movie_player") as any;
      const candidates = [player?.getPlayerResponse?.()?.videoDetails, (window as any).ytInitialPlayerResponse?.videoDetails];
      const details = candidates.find((entry) => entry?.videoId === expected);
      return typeof details?.channelId === "string" ? details.channelId : null;
    },
  }).catch(() => []);
  const channelId = results?.[0]?.result;
  return validChannelId(channelId) ? channelId : null;
}

/**
 * A source-site player embedded on some other site: the video it plays, or
 * null. Not one on the source site itself, nor on an instance page, whose
 * embeds are YT Zero's own player. A tab's address is only known on sites the
 * extension may access, and those are the ones ruled out here.
 */
async function foreignEmbedVideoId(sender: any): Promise<string | null> {
  if (sender.tab?.id == null || !sender.frameId || !isYouTubeFrameUrl(sender.url || "")) return null;
  const page = sender.tab.url || "";
  if (isSourceSiteTopPage(page) || pairedInstanceForPage(await pairedInstances(), page)) return null;
  const videoId = youtubeVideoIdFromFrame(sender.url);
  return validVideoId(videoId) ? videoId : null;
}

/*
 * The subscribe and "Add to playlist" buttons on a source-site watch page, or
 * in a source-site player embedded on another site. Every request must be
 * about the video the tab (or that frame) shows, and a follow about that
 * video's channel, so the page cannot steer the instance elsewhere.
 */
async function library(message: any, sender: any) {
  const tabId = sender.tab?.id;
  const embedded = sender.frameId ? await foreignEmbedVideoId(sender) : null;
  if (tabId == null || (!embedded && (sender.frameId !== 0 || !isSourceSiteTopPage(sender.url || "")))) throw new Error(t("libraryFailed"));
  const videoId = embedded ?? youtubeVideoId(sender.url);
  const frameId = embedded ? sender.frameId : 0;
  if (!validVideoId(videoId) || message.videoId !== videoId) throw new Error(t("libraryFailed"));
  const { instanceUrl } = await settings();
  switch (message.action) {
    case "channel": {
      const channelId = await sourceChannelId(tabId, videoId, frameId);
      if (!channelId) return { ok: false, retry: true };
      const followed = await channelFollowed(instanceUrl, channelId);
      return followed.ok ? { ok: true, channelId, followed: followed.value } : followed;
    }
    case "open": {
      // The embed's YT Zero button: a new tab, since a frame cannot move the page it sits in.
      const seconds = typeof message.seconds === "number" ? message.seconds : 0;
      const destination = withRedirectedMarker(handoffWatchUrl(`https://www.youtube.com/watch?v=${videoId}`, instanceUrl, seconds));
      if (!embedded || !destination) break;
      await callApi(ext.tabs, "create", { url: destination, openerTabId: tabId, ...(typeof sender.tab.index === "number" ? { index: sender.tab.index + 1 } : {}) });
      return { ok: true, value: true };
    }
    case "follow": {
      const channelId = await sourceChannelId(tabId, videoId, frameId);
      if (!channelId || channelId !== message.channelId) break;
      return setChannelFollowed(instanceUrl, channelId, message.followed === true);
    }
    case "playlists":
      return videoPlaylists(instanceUrl, videoId);
    case "playlist-video":
      return setPlaylistVideo(instanceUrl, message.playlistId, videoId, message.present === true);
    case "create-playlist":
      return createPlaylistWithVideo(instanceUrl, typeof message.name === "string" ? message.name : "", videoId);
  }
  return { ok: false, error: t("libraryFailed") };
}

ext.commands?.onCommand.addListener(async (command: string) => {
  if (command === "toggle-redirect") {
    const current = await settings();
    await callApi(ext.storage.sync, "set", { redirectEnabled: !current.redirectEnabled });
    await ext.action?.setBadgeText?.({ text: current.redirectEnabled ? "" : "ON" });
    await ext.action?.setBadgeBackgroundColor?.({ color: "#ef4444" });
  }
  if (command === "capture-frame") {
    await triggerActiveCapture();
  }
});

ext.action?.onClicked.addListener(() => ext.runtime.openOptionsPage());

ext.runtime.onMessage.addListener((message: any, sender: any, sendResponse: (value: any) => void) => {
  if (message?.type === "ytze-capture-frame") {
    void captureFrame(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-page-configuration") {
    void storePageConfiguration(message.configuration, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-page-configuration-error") {
    void storePageConfigurationError(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-pair-instance") {
    void pairInstance(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-set-default-instance") {
    void setDefaultInstance(message.url).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-remove-instance") {
    void removeInstance(message.url).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-list-instances") {
    void configurationState(sender).then(sendResponse);
    return true;
  }
  if (message?.type === "ytze-get-configuration-state") {
    void configurationState(sender).then(sendResponse);
    return true;
  }
  if (message?.type === "ytze-bridge-context") {
    void routeBridgeContext(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-authorize-player-frame") {
    void authorizePlayerFrame(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, authorized: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-player-initialized") {
    void requestPlayerContext(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-remove-player-styles") {
    void removePlayerStyles(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-apply-preferred-quality") {
    void applyPreferredQuality(sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-set-youtube-captions") {
    void setYouTubeCaptions(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-bridge-screenshot") {
    void captureBridgeScreenshot(message.request, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-player-ended" && sender.tab?.id != null) {
    void callApi(ext.tabs, "sendMessage", sender.tab.id, { type: "ytze-exit-fullscreen" }, { frameId: 0 }).catch(() => {});
  }
  if (
    message?.type === "ytze-player-page-shortcut"
    && sender.tab?.id != null
    && youtubeFrameMatches(sender.url, youtubeVideoIdFromFrame(sender.url))
    && ["shorts-prev", "shorts-next"].includes(message.key)
  ) {
    void callApi(ext.tabs, "sendMessage", sender.tab.id, { type: "ytze-dispatch-page-shortcut", key: message.key }, { frameId: 0 }).catch(() => {});
    sendResponse({ ok: true });
  }
  if (message?.type === "ytze-player-event") {
    void routePlayerEvent(message.event, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-player-command") {
    void routePlayerCommand(message.command, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-embed-actions") {
    void Promise.all([foreignEmbedVideoId(sender), settings()])
      .then(([videoId, local]) => sendResponse({ allowed: Boolean(videoId && local.instanceUrl) }), () => sendResponse({ allowed: false }));
    return true;
  }
  if (message?.type === "ytze-library") {
    void library(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "ytze-trigger-active-capture") {
    void triggerActiveCapture().then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
});

async function pairedPlayerFrame(message: any, sender: any) {
  if (sender.tab?.id == null || sender.frameId == null || !youtubeFrameMatches(sender.url, message.videoId)) {
    throw new Error(t("invalidPlayerFrame"));
  }
  const [instances, local] = await Promise.all([pairedInstances(), settings()]);
  const paired = pairedInstanceForPage(instances, sender.tab.url || "");
  if (!paired || paired.blocked || paired.configuration.enabled !== true || !local.enhancePlayer) throw new Error(t("unpairedPage"));
  return { paired, tabId: sender.tab.id, frameId: sender.frameId };
}

async function authorizePlayerFrame(message: any, sender: any) {
  const frame = await pairedPlayerFrame(message, sender);
  await callApi(ext.scripting, "insertCSS", {
    target: { tabId: frame.tabId, frameIds: [frame.frameId] },
    files: ["player.css"],
  });
  const live = await detectLivePlayerFrame(sender);
  const mode = live ? "live" : embeddedPlayerModeForPage(sender.tab.url || "");
  return { ok: true, authorized: true, mode };
}

async function requestPlayerContext(message: any, sender: any) {
  const frame = await pairedPlayerFrame(message, sender);
  await callApi(ext.tabs, "sendMessage", frame.tabId, { type: "ytze-request-context" }, { frameId: 0 }).catch(() => {});
  return { ok: true };
}

async function removePlayerStyles(message: any, sender: any) {
  if (sender.tab?.id == null || sender.frameId == null || !youtubeFrameMatches(sender.url, message.videoId)) throw new Error(t("invalidPlayerFrame"));
  await callApi(ext.scripting, "removeCSS", {
    target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
    files: ["player.css"],
  }).catch(() => {});
  return { ok: true };
}

async function detectLivePlayerFrame(sender: any): Promise<boolean> {
  const results = await callApi<any[]>(ext.scripting, "executeScript", {
    target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
    world: "MAIN",
    func: () => {
      const player = document.querySelector(".html5-video-player") as any;
      const video = document.querySelector("video");
      return video?.duration === Infinity
        || player?.classList?.contains("ytp-live") === true
        || player?.getVideoData?.()?.isLive === true;
    },
  }).catch(() => []);
  return results?.[0]?.result === true;
}

function youtubeFrameMatches(url: string | undefined, videoId: unknown) {
  return typeof url === "string" && typeof videoId === "string" && isYouTubeFrameUrl(url) && url.includes(videoId);
}

function youtubeVideoIdFromFrame(url: string | undefined) {
  if (!url) return null;
  try { return new URL(url).pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})/)?.[1] ?? null; }
  catch { return null; }
}

async function routePlayerEvent(input: unknown, sender: any) {
  const event = validatePlayerEvent(input);
  const frameVideoId = youtubeVideoIdFromFrame(sender.url);
  if (sender.tab?.id == null || !event || event.videoId !== frameVideoId) throw new Error(t("invalidPlayerFrame"));
  const instances = await pairedInstances();
  if (!pairedInstanceForPage(instances, sender.tab.url || "")) throw new Error(t("unpairedPage"));
  await callApi(ext.tabs, "sendMessage", sender.tab.id, { type: "ytze-dispatch-player-event", event }, { frameId: 0 });
  return { ok: true };
}

async function routePlayerCommand(input: unknown, sender: any) {
  const { instance } = await assertPairedTopPage(sender);
  const command = validatePlayerCommand(input);
  if (!command) throw new Error("Invalid player command");
  const frames = await callApi<any[]>(ext.webNavigation, "getAllFrames", { tabId: sender.tab.id }).catch(() => []);
  const target = frames.find((frame) => frame.frameId !== 0 && youtubeFrameMatches(frame.url, command.videoId));
  if (!target) throw new Error(t("activeEmbeddedPlayerNotFound"));
  const result = await callApi<any>(ext.tabs, "sendMessage", sender.tab.id, { type: "ytze-execute-player-command", command }, { frameId: target.frameId });
  return { ...result, instanceUrl: instance.url };
}

async function applyPreferredQuality(sender: any) {
  if (sender.tab?.id == null || sender.frameId == null || !isYouTubeFrameUrl(sender.url || "")) throw new Error(t("invalidPlayerFrame"));
  const state = await configurationState(sender);
  const maximum = state.configuration?.player.preferredQuality;
  if (!maximum) return { ok: false, error: t("missingQualityConfiguration") };
  const results = await callApi<any[]>(ext.scripting, "executeScript", {
    target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
    world: "MAIN",
    args: [maximum, PLAYBACK_QUALITY_ORDER],
    func: (maximumQuality: string, qualityOrder: string[]) => {
      const player = document.querySelector(".html5-video-player") as any;
      const available = player?.getAvailableQualityLevels?.();
      if (!Array.isArray(available) || !available.length) return null;
      const maximumIndex = maximumQuality === "auto" ? 0 : qualityOrder.indexOf(maximumQuality);
      const threshold = maximumIndex < 0 ? 0 : maximumIndex;
      const selected = qualityOrder.slice(threshold).find((quality) => available.includes(quality));
      if (!selected) return null;
      player.setPlaybackQualityRange?.(selected, selected);
      player.setPlaybackQuality?.(selected);
      return selected;
    },
  });
  return { ok: true, quality: results?.[0]?.result ?? null };
}

async function setYouTubeCaptions(message: any, sender: any) {
  if (sender.tab?.id == null || sender.frameId == null || !isYouTubeFrameUrl(sender.url || "")) throw new Error(t("invalidPlayerFrame"));
  const enabled = message.enabled === true;
  const language = typeof message.language === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(message.language) ? message.language : "";
  const label = typeof message.label === "string" ? message.label.trim().slice(0, 120) : language;
  if (enabled && !language) throw new Error(t("invalidCaptionLanguage"));
  const results = await callApi<any[]>(ext.scripting, "executeScript", {
    target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
    world: "MAIN",
    args: [enabled, language, label],
    func: operateYouTubeCaptions,
  });
  return results?.[0]?.result ?? { ok: false, error: t("captionsUnavailable") };
}

function isYouTubeFrameUrl(url: string) {
  try {
    const parsed = new URL(url);
    return ["www.youtube.com", "youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"].includes(parsed.hostname) && parsed.pathname.startsWith("/embed/");
  } catch { return false; }
}

async function assertPairedTopPage(sender: any) {
  const instances = await pairedInstances();
  const instance = pairedInstanceForPage(instances, sender.url || "");
  if (sender.frameId !== 0 || sender.tab?.id == null || !instance) throw new Error(t("unpairedPage"));
  return { instances, instance };
}

async function pairInstance(message: any, sender: any) {
  if (sender.tab || (sender.url && !String(sender.url).startsWith(ext.runtime.getURL("")))) throw new Error(t("pairingOnlyFromExtension"));
  let url: string;
  try {
    url = new URL(String(message.url)).toString().replace(/\/$/, "");
  } catch { throw new Error(t("invalidInstanceAddress")); }
  const validation = validateEnhanceConfiguration(message.configuration);
  if (!validation.ok) throw new Error(validation.diagnostic);
  const instances = await pairedInstances();
  const now = Date.now();
  const current = instances[url];
  instances[url] = {
    url,
    name: String(message.name || new URL(url).hostname).trim().slice(0, 60),
    configuration: validation.value,
    diagnostic: undefined,
    blocked: false,
    pairedAt: current?.pairedAt ?? now,
    lastSeenAt: now,
  };
  await savePairedInstances(instances);
  const local = await settings();
  if (!local.instanceUrl || !instances[local.instanceUrl]) await callApi(ext.storage.sync, "set", { instanceUrl: url });
  return { ok: true, instance: instances[url], default: !local.instanceUrl || !instances[local.instanceUrl] };
}

async function setDefaultInstance(url: unknown) {
  const instances = await pairedInstances();
  if (typeof url !== "string" || !instances[url]) throw new Error(t("pairedInstanceNotFound"));
  await callApi(ext.storage.sync, "set", { instanceUrl: url });
  return { ok: true };
}

async function removeInstance(url: unknown) {
  const instances = await pairedInstances();
  if (typeof url !== "string" || !instances[url]) throw new Error(t("pairedInstanceNotFound"));
  const removed = instances[url];
  delete instances[url];
  await savePairedInstances(instances);
  const local = await settings();
  if (local.instanceUrl === url) {
    const next = defaultPairedInstance(instances, "");
    await callApi(ext.storage.sync, "set", { instanceUrl: next?.url ?? "", redirectEnabled: next ? local.redirectEnabled : false });
  }
  const sameOriginRemains = Object.values(instances).some((instance) => {
    try { return new URL(instance.url).origin === new URL(removed.url).origin; } catch { return false; }
  });
  if (!sameOriginRemains && ext.permissions) {
    const origin = new URL(removed.url).origin;
    await callApi(ext.permissions, "remove", { origins: [`${origin}/*`] }).catch(() => false);
  }
  return { ok: true };
}

async function storePageConfiguration(input: unknown, sender: any) {
  const { instances, instance } = await assertPairedTopPage(sender);
  const validation = validateEnhanceConfiguration(input);
  if (!validation.ok) throw new Error(validation.diagnostic);
  instances[instance.url] = { ...instance, configuration: validation.value, diagnostic: undefined, blocked: false, lastSeenAt: Date.now() };
  await savePairedInstances(instances);
  return { ok: true, instance: instances[instance.url] };
}

async function storePageConfigurationError(message: any, sender: any) {
  const { instances, instance } = await assertPairedTopPage(sender);
  instances[instance.url] = {
    ...instance,
    diagnostic: String(message.diagnostic || t("embeddedSettingsReadFailed")).slice(0, 300),
    blocked: Boolean(message.blocked),
    lastSeenAt: Date.now(),
  };
  await savePairedInstances(instances);
  return { ok: true };
}

async function routeBridgeContext(message: any, sender: any) {
  await assertPairedTopPage(sender);
  const context = validateEnhanceContext(message?.context);
  if (!context) throw new Error(t("invalidBridgeContext"));
  const frames = await callApi<any[]>(ext.webNavigation, "getAllFrames", { tabId: sender.tab.id }).catch(() => []);
  const targets = frames.filter((frame) => frame.frameId !== 0 && youtubeFrameMatches(frame.url, context.video.id));
  const contentTypeAuthoritative = message?.contentTypeAuthoritative === true;
  await Promise.all(targets.map((frame) => callApi(ext.tabs, "sendMessage", sender.tab.id, { type: "ytze-apply-context", context, contentTypeAuthoritative }, { frameId: frame.frameId }).catch(() => null)));
  return { ok: true, frames: targets.length };
}

async function captureBridgeScreenshot(input: unknown, sender: any) {
  await assertPairedTopPage(sender);
  const request = validateScreenshotRequest(input);
  if (!request) throw new Error(t("invalidScreenshotRequest"));
  const frames = await callApi<any[]>(ext.webNavigation, "getAllFrames", { tabId: sender.tab.id }).catch(() => []);
  const target = frames.find((frame) => frame.frameId !== 0 && youtubeFrameMatches(frame.url, request.video.id));
  if (!target) throw new Error(t("activeEmbeddedPlayerNotFound"));
  return callApi<any>(ext.tabs, "sendMessage", sender.tab.id, { type: "ytze-capture-with-settings", request }, { frameId: target.frameId });
}

async function triggerActiveCapture() {
  const tabs = await callApi<any[]>(ext.tabs, "query", { active: true, currentWindow: true });
  if (tabs[0]?.id == null) return { ok: false, error: t("activeTabNotFound") };
  const frames = await callApi<any[]>(ext.webNavigation, "getAllFrames", { tabId: tabs[0].id }).catch(() => []);
  for (const frame of frames.filter((item) => item.frameId !== 0)) {
    const result = await callApi<any>(ext.tabs, "sendMessage", tabs[0].id, { type: "ytze-trigger-capture" }, { frameId: frame.frameId }).catch(() => null);
    if (result?.ok) return { ok: true };
  }
  return { ok: false, error: t("activeEmbeddedPlayerNotFound") };
}

async function captureFrame(message: any, sender: any) {
  if (sender.tab?.id == null) throw new Error(t("activeTabNotFound"));
  if (!youtubeFrameMatches(sender.url, message.videoId)) throw new Error(t("captureOutsideYouTubeRejected"));
  const tabId = sender.tab.id;
  const config = await settings();
  const resolved = await callApi<any>(ext.tabs, "sendMessage", tabId, {
    type: "ytze-resolve-frame",
    videoId: message.videoId,
    innerRect: message.rect,
    innerViewport: message.viewport,
  }, { frameId: 0 });
  if (!resolved?.rect) throw new Error(t("playerPositionFailed"));

  await callApi(ext.tabs, "sendMessage", tabId, { type: "ytze-capture-visibility", hidden: true }, { frameId: sender.frameId });
  await new Promise((resolve) => setTimeout(resolve, 100));
  let imageUrl: string;
  try {
    imageUrl = await callApi<string>(ext.tabs, "captureVisibleTab", sender.tab.windowId, { format: "png" });
  } finally {
    callApi(ext.tabs, "sendMessage", tabId, { type: "ytze-capture-visibility", hidden: false }, { frameId: sender.frameId }).catch(() => {});
  }
  const requested = message.captureSettings;
  const screenshotFormat = requested?.format === "webp" || requested?.format === "jpeg" || requested?.format === "png" ? requested.format : config.screenshotFormat;
  const screenshotQuality = Number.isFinite(Number(requested?.quality)) ? Math.min(1, Math.max(.1, Number(requested.quality))) : config.screenshotQuality;
  const filenameTemplate = typeof requested?.filenameTemplate === "string" ? requested.filenameTemplate.slice(0, 300) : config.screenshotFilename;
  const extension = screenshotFormat === "jpeg" ? "jpg" : screenshotFormat;
  const filename = screenshotFilename(filenameTemplate, message.metadata ?? {}, extension);
  await callApi(ext.tabs, "sendMessage", tabId, {
    type: "ytze-crop-download",
    imageUrl,
    rect: resolved.rect,
    filename,
    format: screenshotFormat,
    quality: screenshotQuality,
  }, { frameId: 0 });
  return { ok: true, filename };
}
