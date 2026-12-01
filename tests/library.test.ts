import { describe, expect, test } from "bun:test";
import { channelFollowed, createPlaylistWithVideo, parsePlaylists, setChannelFollowed, setPlaylistVideo, videoPlaylists } from "../src/library";

const INSTANCE = "https://home.test/apps/ytzero";
const CHANNEL = "UCabcdefghijklmnopqrstuv";
const VIDEO = "dQw4w9WgXcQ";

type Call = { url: string; init: RequestInit };
function fake(...answers: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const [status, body] = answers.shift() ?? [500, null];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("subscription in YT Zero", () => {
  test("reads whether the profile follows the channel, under the installation prefix", async () => {
    const { calls, fetcher } = fake([200, { channel: { followed: 1 } }]);
    expect(await channelFollowed(INSTANCE, CHANNEL, fetcher)).toEqual({ ok: true, value: true });
    expect(calls[0].url).toBe(`https://home.test/apps/ytzero/api/channels/${CHANNEL}`);
    expect(calls[0].init.credentials).toBe("include");
  });

  test("a channel the instance has never seen is not followed", async () => {
    const { fetcher } = fake([404, { error: "not found" }]);
    expect(await channelFollowed(INSTANCE, CHANNEL, fetcher)).toEqual({ ok: true, value: false });
  });

  test("asks to sign in when the instance does not know the browser", async () => {
    const { fetcher } = fake([401, null]);
    expect(await channelFollowed(INSTANCE, CHANNEL, fetcher)).toEqual({ ok: false, error: "Sign in to YT Zero in this browser first." });
  });

  test("follows and unfollows", async () => {
    const { calls, fetcher } = fake([200, { ok: true }]);
    expect(await setChannelFollowed(INSTANCE, CHANNEL, false, fetcher)).toEqual({ ok: true, value: false });
    expect(calls[0].url).toBe(`https://home.test/apps/ytzero/api/channels/${CHANNEL}/follow`);
    expect(calls[0].init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ followed: false });
  });

  test("refuses ids that are not channel ids", async () => {
    const { calls, fetcher } = fake();
    expect((await setChannelFollowed(INSTANCE, "../../admin", true, fetcher)).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("playlists in YT Zero", () => {
  test("lists the playlists, ticked where the video is", async () => {
    const { calls, fetcher } = fake([200, { playlists: [{ id: 3, name: "Saved for later", has_video: 1 }, { id: 7, name: " Music ", has_video: 0 }, { id: "x", name: "broken" }] }]);
    expect(await videoPlaylists(INSTANCE, VIDEO, fetcher)).toEqual({ ok: true, value: [{ id: 3, name: "Saved for later", hasVideo: true }, { id: 7, name: "Music", hasVideo: false }] });
    expect(calls[0].url).toBe(`https://home.test/apps/ytzero/api/playlists?video_id=${VIDEO}`);
  });

  test("adds the video and takes it out again", async () => {
    const { calls, fetcher } = fake([200, { ok: true }], [200, { ok: true }]);
    expect(await setPlaylistVideo(INSTANCE, 7, VIDEO, true, fetcher)).toEqual({ ok: true, value: true });
    expect(await setPlaylistVideo(INSTANCE, 7, VIDEO, false, fetcher)).toEqual({ ok: true, value: false });
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["POST", "https://home.test/apps/ytzero/api/playlists/7/videos"],
      ["DELETE", `https://home.test/apps/ytzero/api/playlists/7/videos/${VIDEO}`],
    ]);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ video_id: VIDEO });
  });

  test("creates a playlist holding the video", async () => {
    const { calls, fetcher } = fake([200, { playlist: { id: 9, name: "Cooking" } }], [200, { ok: true }]);
    expect(await createPlaylistWithVideo(INSTANCE, "  Cooking ", VIDEO, fetcher)).toEqual({ ok: true, value: { id: 9, name: "Cooking", hasVideo: true } });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ name: "Cooking" });
    expect(calls[1].url).toBe("https://home.test/apps/ytzero/api/playlists/9/videos");
  });

  test("reports a failure from the instance", async () => {
    const { fetcher } = fake([500, { error: "boom" }]);
    expect(await setPlaylistVideo(INSTANCE, 7, VIDEO, true, fetcher)).toEqual({ ok: false, error: "Something went wrong in YT Zero." });
  });

  test("ignores rows without an id or a name", () => {
    expect(parsePlaylists(null)).toEqual([]);
    expect(parsePlaylists({ playlists: [{ id: 1, name: "" }, { id: 0, name: "Zero" }] })).toEqual([]);
  });
});
