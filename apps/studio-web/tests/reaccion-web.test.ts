import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ffmpegPath from "ffmpeg-static";
import { explainDownloadFailure, parseVideoLink, VideoImportError } from "../lib/reaction-import";
import { nicheLinks, parseIsoDuration, rankTrends, searchYouTubeApi, type TrendVideo } from "../lib/reaction-trends";
import { assertReactionKey, newReactionId, partKeys, prepareSourceVideo, REACTION_ID_PATTERN, reactionFolder, signedMediaUrl, tidyReactionStorage } from "../lib/reaction-server";
import { ffmpegInputArgs, joinMediaParts } from "../lib/ffmpeg-input";
import { probeVideo } from "../lib/skills/reaccion-dividida";
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

test("a pasted share text keeps only the video link, without tracking parameters", () => {
  assert.deepEqual(parseVideoLink("Mira este reel 😂 https://www.instagram.com/reel/DAbc123/?igsh=MWQ1ZGUx jaja"), { url: "https://www.instagram.com/reel/DAbc123/", platform: "instagram" });
  assert.deepEqual(parseVideoLink("https://youtube.com/watch?v=abc123&si=track&t=12"), { url: "https://youtube.com/watch?v=abc123&t=12", platform: "youtube" });
  assert.equal(parseVideoLink("youtu.be/xyz?si=1").url, "https://youtu.be/xyz");
  assert.equal(parseVideoLink("https://vm.tiktok.com/ZM123/").platform, "tiktok");
  assert.equal(parseVideoLink("http://fb.watch/abc/").url, "https://fb.watch/abc/");
  assert.equal(parseVideoLink("https://www.facebook.com/watch/?v=123&ref=sharing").url, "https://www.facebook.com/watch/?v=123");
});

test("the server never opens addresses outside the known platforms", () => {
  for (const bad of ["https://evil.example.com/reel/1", "https://instagram.com.evil.io/x", "https://user:pw@instagram.com/reel/1", "http://169.254.169.254/latest", "no es un link", "https://www.instagram.com:8443/reel/1"]) {
    assert.throws(() => parseVideoLink(bad), VideoImportError, bad);
  }
});

test("platform refusals become clear messages that point to uploading the file", () => {
  const bot = explainDownloadFailure("ERROR: [youtube] abc: Sign in to confirm you’re not a bot", "youtube");
  assert.equal(bot.code, "blocked");
  assert.match(bot.message, /YouTube bloqueó.*Subir archivo/);
  assert.equal(explainDownloadFailure("ERROR: [Instagram] x: login required to access this content", "instagram").code, "login");
  assert.equal(explainDownloadFailure("ERROR: Private video", "youtube").code, "private");
  assert.equal(explainDownloadFailure("ERROR: Unsupported URL: https://www.instagram.com/", "instagram").status, 400);
  assert.equal(explainDownloadFailure("something odd", "tiktok").code, "failed");
  assert.equal(explainDownloadFailure("ERROR: [youtube] a404private: Requested format is not available", "youtube").code, "failed");
});

test("trending = views per hour well above the niche median; without dates, views decide", () => {
  const now = Date.parse("2026-11-20T12:00:00Z");
  const video = (id: string, views: number, hoursAgo: number | null): TrendVideo => ({
    id, platform: "youtube", title: id, channel: "c", url: `https://www.youtube.com/watch?v=${id}`, thumbnail: null,
    views, durationSeconds: 30, publishedAt: hoursAgo === null ? null : new Date(now - hoursAgo * 3_600_000).toISOString(), viewsPerHour: null, trending: false,
  });
  const ranked = rankTrends([video("slow", 10_000, 100), video("fast", 50_000, 10), video("mid", 6_000, 20), video("old", 90_000, 1000)], now);
  assert.deepEqual(ranked.map((item) => item.id), ["fast", "mid", "slow", "old"]); // 5000, 300, 100 and 90 views per hour
  assert.equal(ranked[0].viewsPerHour, 5000);
  assert.deepEqual(ranked.filter((item) => item.trending).map((item) => item.id), ["fast"]);
  const undated = rankTrends([video("a", 500, null), video("b", 200_000, null), video("c", 900, null)], now);
  assert.equal(undated[0].id, "b");
  assert.ok(undated.every((item) => !item.trending), "without a date there is no speed, so nothing is called trending");
  assert.equal(parseIsoDuration("PT1M5S"), 65);
  assert.equal(parseIsoDuration("PT45S"), 45);
  assert.equal(parseIsoDuration("bad"), null);
});

test("official YouTube search asks for short videos of the period and computes their speed", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/search?")) return Response.json({ items: [{ id: { videoId: "v1" } }, { id: { videoId: "v2" } }] });
    return Response.json({ items: [
      { id: "v1", snippet: { title: "Uno", channelTitle: "Canal", publishedAt: "2026-11-19T12:00:00Z", thumbnails: { high: { url: "https://i.ytimg.com/vi/v1/hq.jpg" } } }, statistics: { viewCount: "48000" }, contentDetails: { duration: "PT30S" } },
      { id: "v2", snippet: { title: "Dos", channelTitle: "Canal", publishedAt: "2026-11-13T12:00:00Z" }, statistics: { viewCount: "1000" }, contentDetails: { duration: "PT58S" } },
    ] });
  }) as typeof fetch;
  const videos = await searchYouTubeApi({ query: "marketing digital", region: "CO", period: "semana", apiKey: "k", fetchImpl, now: Date.parse("2026-11-20T12:00:00Z") });
  const search = new URL(calls[0]);
  assert.equal(search.searchParams.get("videoDuration"), "short");
  assert.equal(search.searchParams.get("order"), "viewCount");
  assert.equal(search.searchParams.get("regionCode"), "CO");
  assert.equal(search.searchParams.get("publishedAfter"), "2026-11-13T12:00:00.000Z");
  assert.equal(videos[0].id, "v1");
  assert.equal(videos[0].viewsPerHour, 2000);
  assert.equal(videos[0].durationSeconds, 30);
  assert.equal(videos[0].url, "https://www.youtube.com/watch?v=v1");
});

test("niche links open each network's own search", () => {
  const links = nicheLinks("Marketing Digital");
  assert.equal(links.instagram, "https://www.instagram.com/explore/tags/marketingdigital/");
  assert.match(nicheLinks("Diseño gráfico").instagram, /tags\/dise%C3%B1ografico\/$/);
  assert.match(links.tiktok, /tiktok\.com\/search\/video\?q=Marketing%20Digital/);
  assert.match(links.youtube, /youtube\.com\/results\?search_query=Marketing%20Digital\+%23shorts/);
});

test("each reaction lives in its own folder of its owner's storage", () => {
  const id = newReactionId(new Date("2026-11-20T21:30:05Z"));
  assert.match(id, /^20261120-213005-[a-f0-9]{8}$/);
  assert.ok(REACTION_ID_PATTERN.test(id));
  const folder = reactionFolder("user-1", id);
  assert.equal(folder, `user-1/reacciones/${id}`);
  assert.equal(assertReactionKey("user-1", id, `${folder}/arriba.mp4`), `${folder}/arriba.mp4`);
  for (const bad of [`user-2/reacciones/${id}/arriba.mp4`, `${folder}/../x.mp4`, `${folder}-otra/a.mp4`, `user-1/reacciones/otro/arriba.mp4`]) {
    assert.throws(() => assertReactionKey("user-1", id, bad), bad);
  }
  assert.throws(() => reactionFolder("user-1", "../../etc"));
});

test("a downloaded video is kept as is when it already plays everywhere, and converted when not", { timeout: 60_000 }, async () => {
  if (!ffmpegPath) return;
  const directory = await mkdtemp(join(tmpdir(), "reaccion-fuente-"));
  try {
    const mp4 = join(directory, "original.mp4");
    const webm = join(directory, "original.webm");
    const make = (output: string, codec: string[]) => spawnSync(ffmpegPath!, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x568:rate=30:duration=2", "-f", "lavfi", "-i", "sine=frequency=500:duration=2", ...codec, "-shortest", output]);
    assert.equal(make(mp4, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]).status, 0);
    assert.equal(make(webm, ["-c:v", "libvpx-vp9", "-b:v", "300k", "-c:a", "libopus"]).status, 0);
    const kept = await prepareSourceVideo(ffmpegPath, mp4, directory);
    assert.equal(kept.transcoded, false);
    assert.equal(kept.file, mp4);
    const converted = await prepareSourceVideo(ffmpegPath, webm, directory);
    assert.equal(converted.transcoded, true);
    assert.equal(converted.probe.videoCodec, "h264");
    assert.equal(converted.probe.audioCodec, "aac");
    assert.ok(Math.abs(converted.probe.durationSeconds - 2) < .2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a take bigger than the 50 MB storage limit travels in parts and is read back as one file", () => {
  assert.deepEqual(partKeys("u/reacciones/r/reaccion.mov", 1), ["u/reacciones/r/reaccion.mov"]);
  assert.deepEqual(partKeys("u/reacciones/r/reaccion.mov", 3), ["u/reacciones/r/reaccion.mov.p00", "u/reacciones/r/reaccion.mov.p01", "u/reacciones/r/reaccion.mov.p02"]);
  for (const bad of [0, 13, Number.NaN, -1]) assert.throws(() => partKeys("k", bad));
  assert.equal(joinMediaParts(["https://a/x?token=1"]), "https://a/x?token=1");
  assert.equal(joinMediaParts(["https://a/x?token=1", "https://a/y?token=2"]), "concat:https://a/x?token=1|https://a/y?token=2");
  assert.throws(() => joinMediaParts(["https://a/x|evil", "https://a/y"]));
  assert.throws(() => joinMediaParts(["file:///etc/passwd", "https://a/y"]));
  assert.deepEqual(ffmpegInputArgs("https://a/x"), []);
  assert.deepEqual(ffmpegInputArgs("concat:https://a/x|https://a/y"), ["-protocol_whitelist", "concat,file,subfile,http,https,tcp,tls,crypto"]);
});

test("signing a reaction video checks the owner's folder and every part", async () => {
  const id = newReactionId();
  const asked: string[][] = [];
  const storage = (missing = false) => ({ storage: { from: () => ({
    createSignedUrls: async (paths: string[]) => { asked.push(paths); return { data: paths.map((path, index) => ({ signedUrl: missing && index === 1 ? null : `https://s.example/${path}?token=t` })), error: null }; },
    list: async () => ({ data: [], error: null }), remove: async () => ({ error: null }),
  }) } });
  const key = `u1/reacciones/${id}/reaccion.mov`;
  const two = await signedMediaUrl(storage(), "u1", id, key, 2);
  assert.deepEqual(asked[0], [`${key}.p00`, `${key}.p01`]);
  assert.ok(two.url.startsWith("concat:https://s.example/"));
  await assert.rejects(signedMediaUrl(storage(), "u2", id, key, 1), /no corresponde/);
  await assert.rejects(signedMediaUrl(storage(true), "u1", id, key, 2), /No pudimos abrir/);
});

test("storage stays tidy without touching newer reactions or the files this one still needs", async () => {
  const ids = Array.from({ length: 15 }, (_, index) => `202611${String(index + 1).padStart(2, "0")}-120000-0000000${index.toString(16)}`);
  const current = ids[13];
  const newer = ids[14];
  const removed: string[] = [];
  const root = "u1/reacciones";
  const storage = { storage: { from: () => ({
    createSignedUrls: async () => ({ data: [], error: null }),
    list: async (path: string) => ({ data: path === root ? ids.map((name) => ({ name }))
      : path.endsWith(current) ? [{ name: "arriba.mov.p00" }, { name: "arriba.mov.p01" }, { name: "arriba.mp4" }, { name: "reaccion.mov" }, { name: "final.mp4" }]
      : [{ name: "arriba.mp4" }, { name: "final.mp4" }], error: null }),
    remove: async (paths: string[]) => { removed.push(...paths); return { error: null }; },
  }) } };
  await tidyReactionStorage(storage, "u1", current, [`${root}/${current}/reaccion.mov`], [`${root}/${current}/arriba.mov.p00`, `${root}/${current}/arriba.mov.p01`]);
  assert.ok(removed.includes(`${root}/${current}/reaccion.mov`), "the take is inside the MP4 now");
  assert.ok(removed.includes(`${root}/${current}/arriba.mp4`), "a stale source from an earlier attempt goes away");
  for (const kept of ["arriba.mov.p00", "arriba.mov.p01", "final.mp4"]) assert.ok(!removed.includes(`${root}/${current}/${kept}`), kept);
  assert.ok(!removed.some((path) => path.startsWith(`${root}/${newer}/`)), "a newer reaction may be in flight in another tab");
  assert.ok(removed.includes(`${root}/${ids[12]}/arriba.mp4`) && !removed.includes(`${root}/${ids[12]}/final.mp4`));
  assert.ok(!removed.includes(`${root}/${ids[2]}/final.mp4`), "the 11 previous finals stay");
  assert.ok(removed.includes(`${root}/${ids[1]}/final.mp4`) && removed.includes(`${root}/${ids[0]}/final.mp4`), "older ones are removed whole");
});

test("FFmpeg reads a video split in parts over HTTP exactly like the original", { timeout: 60_000 }, async () => {
  if (!ffmpegPath) return;
  const directory = await mkdtemp(join(tmpdir(), "reaccion-partes-"));
  const server = createServer((request, response) => {
    const file = join(directory, basename(String(request.url).split("?")[0]));
    const size = statSync(file).size;
    const range = request.headers.range?.match(/bytes=(\d+)-(\d*)/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : size - 1;
    response.writeHead(range ? 206 : 200, { "Content-Length": end - start + 1, "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) });
    createReadStream(file, { start, end }).pipe(response);
  });
  try {
    const original = join(directory, "toma.mp4");
    // moov atom at the end, like a phone recording: reading it requires seeking across parts.
    assert.equal(spawnSync(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", original]).status, 0);
    const bytes = await readFile(original);
    const third = Math.ceil(bytes.length / 3);
    for (let index = 0; index < 3; index += 1) await writeFile(join(directory, `toma.mp4.p0${index}`), bytes.subarray(index * third, (index + 1) * third));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    // The helper only accepts https (signed URLs); the local test server speaks http.
    const url = `concat:${[0, 1, 2].map((index) => `http://127.0.0.1:${port}/toma.mp4.p0${index}?token=a.b-c`).join("|")}`;
    const probe = await probeVideo(ffmpegPath, url);
    assert.equal(probe.width, 360);
    assert.ok(Math.abs(probe.durationSeconds - 4) < .1);
    // Async on purpose: a synchronous child would block this process, which is also the HTTP server.
    const md5 = (input: string) => new Promise<string>((resolve, reject) => {
      const child = spawn(ffmpegPath!, ["-v", "error", ...ffmpegInputArgs(input), "-i", input, "-map", "0:v", "-f", "md5", "-"], { stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (part: string) => { output += part; });
      child.on("error", reject);
      child.on("close", () => resolve(output.trim()));
    });
    const expected = await md5(original);
    assert.match(expected, /^MD5=[0-9a-f]{32}$/);
    assert.equal(await md5(url), expected);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
