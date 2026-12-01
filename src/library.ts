import { instanceApiUrl } from "./core";
import { t } from "./i18n";

/*
 * The default instance's own subscription and playlists, used by the
 * subscribe and "Add to playlist" buttons on a source-site watch page. The
 * content script cannot reach the instance itself (the page's CORS rules
 * apply to it), so it asks the background, which holds host access to the
 * paired instance and sends the instance's sign-in cookie.
 */
export type LibraryPlaylist = { id: number; name: string; hasVideo: boolean };
export type LibraryResult<T> = { ok: true; value: T } | { ok: false; error: string };

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
export const PLAYLIST_NAME_MAX = 150;

export function validVideoId(value: unknown): value is string {
  return typeof value === "string" && VIDEO_ID.test(value);
}

export function validChannelId(value: unknown): value is string {
  return typeof value === "string" && CHANNEL_ID.test(value);
}

export function validPlaylistId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type Answer = { status: number; body: any };

/** The instance's answer, or a message for the user when there is none. */
async function request(instanceUrl: string, path: string, init: RequestInit, fetcher: typeof fetch, search = ""): Promise<Answer | string> {
  const endpoint = instanceApiUrl(instanceUrl, path, search);
  if (!endpoint) return t("saveForLaterNoInstance");
  try {
    const response = await fetcher(endpoint, {
      ...init,
      credentials: "include",
      headers: init.body ? { "Content-Type": "application/json" } : undefined,
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    return t("libraryFailed");
  }
}

function failed(answer: Answer | string): { ok: false; error: string } | null {
  if (typeof answer === "string") return { ok: false, error: answer };
  if (answer.status === 401) return { ok: false, error: t("saveForLaterSignIn") };
  if (answer.status < 200 || answer.status >= 300) return { ok: false, error: t("libraryFailed") };
  return null;
}

/** Whether the active profile follows the channel. A channel the instance has never seen is not followed. */
export async function channelFollowed(instanceUrl: string, channelId: string, fetcher: typeof fetch = fetch): Promise<LibraryResult<boolean>> {
  if (!validChannelId(channelId)) return { ok: false, error: t("libraryFailed") };
  const answer = await request(instanceUrl, `/channels/${channelId}`, { method: "GET" }, fetcher);
  if (typeof answer !== "string" && answer.status === 404) return { ok: true, value: false };
  return failed(answer) ?? { ok: true, value: Number((answer as Answer).body?.channel?.followed ?? 0) !== 0 };
}

export async function setChannelFollowed(instanceUrl: string, channelId: string, followed: boolean, fetcher: typeof fetch = fetch): Promise<LibraryResult<boolean>> {
  if (!validChannelId(channelId)) return { ok: false, error: t("libraryFailed") };
  const answer = await request(instanceUrl, `/channels/${channelId}/follow`, { method: "PUT", body: JSON.stringify({ followed }) }, fetcher);
  return failed(answer) ?? { ok: true, value: followed };
}

export function parsePlaylists(body: unknown): LibraryPlaylist[] {
  const rows = (body as { playlists?: unknown } | null)?.playlists;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    const id = Number(row?.id);
    const name = typeof row?.name === "string" ? row.name.trim() : "";
    return validPlaylistId(id) && name ? [{ id, name, hasVideo: Number(row?.has_video ?? 0) !== 0 }] : [];
  });
}

/** The profile's playlists, each marked with whether it holds the video. */
export async function videoPlaylists(instanceUrl: string, videoId: string, fetcher: typeof fetch = fetch): Promise<LibraryResult<LibraryPlaylist[]>> {
  if (!validVideoId(videoId)) return { ok: false, error: t("libraryFailed") };
  const answer = await request(instanceUrl, "/playlists", { method: "GET" }, fetcher, `?video_id=${videoId}`);
  return failed(answer) ?? { ok: true, value: parsePlaylists((answer as Answer).body) };
}

/** Puts the video in the playlist or takes it out. The instance imports a video it does not have yet. */
export async function setPlaylistVideo(instanceUrl: string, playlistId: number, videoId: string, present: boolean, fetcher: typeof fetch = fetch): Promise<LibraryResult<boolean>> {
  if (!validPlaylistId(playlistId) || !validVideoId(videoId)) return { ok: false, error: t("libraryFailed") };
  const answer = present
    ? await request(instanceUrl, `/playlists/${playlistId}/videos`, { method: "POST", body: JSON.stringify({ video_id: videoId }) }, fetcher)
    : await request(instanceUrl, `/playlists/${playlistId}/videos/${videoId}`, { method: "DELETE" }, fetcher);
  return failed(answer) ?? { ok: true, value: present };
}

/** A new playlist holding the video. */
export async function createPlaylistWithVideo(instanceUrl: string, name: string, videoId: string, fetcher: typeof fetch = fetch): Promise<LibraryResult<LibraryPlaylist>> {
  const trimmed = name.trim().slice(0, PLAYLIST_NAME_MAX);
  if (!trimmed || !validVideoId(videoId)) return { ok: false, error: t("libraryFailed") };
  const created = await request(instanceUrl, "/playlists", { method: "POST", body: JSON.stringify({ name: trimmed }) }, fetcher);
  const error = failed(created);
  if (error) return error;
  const [playlist] = parsePlaylists({ playlists: [(created as Answer).body?.playlist] });
  if (!playlist) return { ok: false, error: t("libraryFailed") };
  const added = await setPlaylistVideo(instanceUrl, playlist.id, videoId, true, fetcher);
  return added.ok ? { ok: true, value: { ...playlist, hasVideo: true } } : added;
}
