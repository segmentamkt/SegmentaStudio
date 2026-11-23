import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ffmpegPath from "ffmpeg-static";
import { detectFaces, groupDetections, loadFaceCascade } from "../lib/face-detect";
import { wordFrames } from "../lib/skills/subtitulos-cineticos";
import {
  bottomOutputSeconds, planHook, planPanelCrop, planReaction, probeVideo, renderReaction,
  REACTION_LAYOUT, REACTION_TIMING, seamY, type SpokenWord,
} from "../lib/skills/reaccion-dividida";

const say = (text: string, start: number, end: number): SpokenWord => ({ text, startSeconds: start, endSeconds: end });

/** «tres, dos, uno» → pausa → «Este video está brutal» → silencio mirando el video. */
const take = [
  say("tres", .2, .45), say("dos", .7, .95), say("uno", 1.2, 1.45),
  say("Este", 2.4, 2.6), say("video", 2.62, 2.95), say("está", 2.97, 3.2), say("brutal", 3.22, 3.7),
];

test("finds the hook after the countdown and picks the punch word", () => {
  const hook = planHook(take, { durationSeconds: 30 });
  assert.deepEqual(hook.words.map((word) => word.text), ["Este", "video", "está", "brutal"]);
  assert.deepEqual(hook.droppedLead, ["tres", "dos", "uno"]);
  assert.equal(hook.words[hook.keywordIndex].text, "brutal");
  assert.ok(Math.abs(hook.start - (2.4 - REACTION_TIMING.leadInSeconds)) < 1e-9);
  assert.ok(Math.abs(hook.end - (3.7 + REACTION_TIMING.tailSeconds)) < 1e-9);
  assert.deepEqual(hook.wordsAfterHook, []);
  assert.deepEqual(hook.warnings, []);
});

test("a chosen keyword wins, and a missing one is reported instead of invented", () => {
  assert.equal(planHook(take, { durationSeconds: 30, keyword: "video" }).words[1].text, "video");
  assert.equal(planHook(take, { durationSeconds: 30, keyword: "video" }).keywordIndex, 1);
  const missing = planHook(take, { durationSeconds: 30, keyword: "increíble" });
  assert.equal(missing.words[missing.keywordIndex].text, "brutal");
  assert.ok(missing.warnings.some((warning) => warning.includes("increíble")));
});

test("words said after a long pause are not part of the hook", () => {
  const hook = planHook([...take, say("jajaja", 9, 9.6), say("mira", 12, 12.3)], { durationSeconds: 30 });
  assert.equal(hook.words.length, 4);
  assert.deepEqual(hook.wordsAfterHook.map((word) => word.text), ["jajaja", "mira"]);
  assert.ok(hook.end <= 9 - .05);
});

test("the hook ends where the voice ends, not where the recognizer stretched the last word", () => {
  // The recognizer gives «brutal» until 4.9 s, but the audio is silent from 3.7 s.
  const stretched = [...take.slice(0, 6), say("brutal", 3.22, 4.9)];
  const hook = planHook(stretched, { durationSeconds: 30, silences: [{ start: 3.7, end: 9 }] });
  assert.ok(Math.abs(hook.end - (3.7 + REACTION_TIMING.tailSeconds)) < 1e-9, `hook end ${hook.end}`);
});

test("no speech means no hook: the take is rejected with a clear message", () => {
  assert.throws(() => planHook([], { durationSeconds: 10 }), /No se reconoció voz/);
});

test("the hook word stays ~2 s, uppercase and bigger, and only one word is ever on screen", () => {
  const hook = planHook(take, { durationSeconds: 40 });
  const plan = planReaction({ hook, reactorDurationSeconds: 40, source: { durationSeconds: 20 } });
  assert.equal(plan.keyword.text, "BRUTAL");
  assert.ok(Math.abs(plan.keyword.endSeconds - plan.keyword.startSeconds - REACTION_TIMING.hookWordSeconds) < 1e-9);
  const keyword = plan.captions.find((word) => word.text === "BRUTAL");
  assert.equal(keyword?.style, "enfasis");
  assert.equal(keyword?.sizeScale, REACTION_LAYOUT.hookWordScale);
  // It appears with its sound (output seconds start at the hook) and bridges into the video.
  assert.ok(Math.abs(plan.keyword.startSeconds - (3.22 - hook.start)) < 1e-9);
  assert.ok(plan.keyword.endSeconds > plan.hookSeconds);
  for (let index = 1; index < plan.captions.length; index += 1) {
    assert.ok(plan.captions[index].startSeconds >= plan.captions[index - 1].endSeconds - 1e-9, "two words overlap");
  }
  assert.deepEqual(plan.sfx, [{ atSeconds: plan.keyword.startSeconds, kind: "emphasis" }]);
  // While held, the hook word grows slowly (never jumps) and its frames add up to the exact time on screen.
  assert.equal(keyword?.holdGrow, REACTION_LAYOUT.hookWordGrow);
  const frames = wordFrames("enfasis", 2, { holdGrow: REACTION_LAYOUT.hookWordGrow });
  assert.ok(Math.abs(frames.reduce((total, frame) => total + frame.seconds, 0) - 2) < 1e-6);
  const held = frames.slice(Math.ceil(.16 * 30), -2); // after the pop-in entry, before the two-frame exit
  assert.ok(held.length > 30);
  for (let index = 1; index < held.length; index += 1) assert.ok(held[index].scale >= held[index - 1].scale - 1e-9);
  assert.ok(Math.max(...held.map((frame) => frame.scale)) <= 1 + REACTION_LAYOUT.hookWordGrow + 1e-9);
});

test("timeline: hook + the whole video, bottom footage continuous when the take is long enough", () => {
  const hook = planHook(take, { durationSeconds: 40 });
  const plan = planReaction({ hook, reactorDurationSeconds: 40, source: { durationSeconds: 20 } });
  assert.ok(Math.abs(plan.hookSeconds - 1.75) < 1e-9);
  assert.equal(plan.playSeconds, 20);
  assert.equal(plan.totalSeconds, plan.hookSeconds + 20);
  assert.equal(plan.bottom.length, 1);
  assert.equal(plan.bottomFreezeSeconds, 0);
  assert.ok(Math.abs(bottomOutputSeconds(plan) - plan.totalSeconds) < 1e-6);
});

test("a short reaction take repeats its silent part with a dissolve, never slowed down", () => {
  const hook = planHook(take, { durationSeconds: 10 });
  const plan = planReaction({ hook, reactorDurationSeconds: 10, source: { durationSeconds: 25 } });
  assert.ok(plan.bottom.slice(1).every((segment) => segment.transition === "dissolve" && segment.start === hook.end));
  assert.ok(plan.bottom.length > 2);
  assert.ok(Math.abs(bottomOutputSeconds(plan) - plan.totalSeconds) < 1e-6);
  assert.equal(plan.bottomFreezeSeconds, 0);
  assert.ok(plan.warnings.some((warning) => warning.includes("se repite")));
});

test("with too little silent footage the last frame holds instead of looping a blink", () => {
  const hook = planHook(take, { durationSeconds: 5 });
  const plan = planReaction({ hook, reactorDurationSeconds: 5, source: { durationSeconds: 8 } });
  assert.equal(plan.bottom.length, 1);
  assert.ok(plan.bottomFreezeSeconds > 0);
  assert.ok(Math.abs(bottomOutputSeconds(plan) - plan.totalSeconds) < 1e-6);
  assert.ok(plan.warnings.some((warning) => warning.includes("último cuadro quieto")));
});

test("if the person keeps talking after the hook, the bottom jumps to the silent part", () => {
  const hook = planHook([...take, say("increíble", 5, 5.6)], { durationSeconds: 60 });
  const plan = planReaction({ hook, reactorDurationSeconds: 60, source: { durationSeconds: 10 } });
  assert.equal(plan.bottom.length, 2);
  assert.ok(Math.abs(plan.bottom[1].start - 5.9) < 1e-9);
  assert.equal(plan.bottomFreezeSeconds, 0);
  // One word right before stopping the recording must not throw away 40 s of real silent footage.
  const late = planHook([...take, say("listo", 43, 43.5)], { durationSeconds: 45 });
  const latePlan = planReaction({ hook: late, reactorDurationSeconds: 45, source: { durationSeconds: 38 } });
  assert.equal(latePlan.bottomFreezeSeconds, 0);
  assert.ok(Math.abs(latePlan.bottom[1].start - late.end) < 1e-9 && latePlan.bottom[1].end <= 43 - .15 + 1e-9);
  assert.ok(Math.abs(bottomOutputSeconds(latePlan) - latePlan.totalSeconds) < 1e-6);
  // Talking all the way: no silent stretch, so the take simply continues (never a frozen frame).
  const chatter = Array.from({ length: 30 }, (_, index) => say("bla", 4.6 + index, 5.4 + index));
  const talky = planReaction({ hook: planHook([...take, ...chatter], { durationSeconds: 36 }), reactorDurationSeconds: 36, source: { durationSeconds: 20 } });
  assert.equal(talky.bottom.length, 1);
  assert.equal(talky.bottomFreezeSeconds, 0);
  assert.ok(talky.warnings.some((warning) => warning.includes("sin sonido")));
  const continuous = planReaction({ hook, reactorDurationSeconds: 60, source: { durationSeconds: 10 }, continuousBottom: true });
  assert.equal(continuous.bottom.length, 1);
  assert.ok(continuous.warnings.some((warning) => warning.includes("sin sonido")));
});

test("long source videos are cut to Studio's 2-minute limit and the cut is reported", () => {
  const hook = planHook(take, { durationSeconds: 200 });
  const plan = planReaction({ hook, reactorDurationSeconds: 200, source: { durationSeconds: 180 } });
  assert.ok(Math.abs(plan.totalSeconds - REACTION_TIMING.maxOutputSeconds) < 1e-9);
  assert.ok(plan.warnings.some((warning) => warning.includes("límite")));
});

test("panel framing scales uniformly and never cuts the head or puts it under the hook word", () => {
  const panel = { panelWidth: 1080, panelHeight: 960 };
  const head = { x0: .35, y0: .52, x1: .65, y1: .75 };
  const bottom = planPanelCrop({ sourceWidth: 720, sourceHeight: 1280, ...panel, head, target: REACTION_LAYOUT.bottomHeadCenter, clearTop: REACTION_LAYOUT.seamClearancePx });
  assert.equal(bottom.fitBy, "width");
  assert.equal(bottom.upscale, 1.5);
  assert.ok(Math.abs(bottom.scaleHeight / bottom.scaleWidth - 1280 / 720) < .002, "aspect ratio changed");
  assert.ok(bottom.headFits);
  assert.ok(bottom.headInPanel!.top >= REACTION_LAYOUT.seamClearancePx - 1);
  // A head right at the top of the source frame is never cropped away.
  const high = planPanelCrop({ sourceWidth: 1080, sourceHeight: 1920, ...panel, head: { x0: .4, y0: .01, x1: .6, y1: .2 }, target: REACTION_LAYOUT.topHeadCenter, clearTop: 60, clearBottom: 84 });
  assert.equal(high.cropY, 0);
  assert.ok(high.headFits);
  // Horizontal source: fills the panel by height and centers on the face horizontally.
  const wide = planPanelCrop({ sourceWidth: 1920, sourceHeight: 1080, ...panel, head: { x0: .7, y0: .2, x1: .85, y1: .55 }, target: REACTION_LAYOUT.topHeadCenter });
  assert.equal(wide.fitBy, "height");
  assert.ok(wide.cropX > 0 && wide.headFits);
  // No face found: a safe fallback (head zone of a vertical video), flagged as such.
  assert.equal(planPanelCrop({ sourceWidth: 720, sourceHeight: 1280, ...panel, head: null, target: REACTION_LAYOUT.topHeadCenter }).headSource, "respaldo");
});

test("the face detector loads OpenCV's cascade and finds nothing on a blank frame", () => {
  const cascade = loadFaceCascade();
  assert.equal(cascade.stages.length, 25);
  assert.equal(cascade.features.length, 2913);
  assert.deepEqual(detectFaces(new Uint8Array(120 * 200).fill(128), 120, 200, cascade), []);
  // Overlapping detections are merged; isolated ones need enough neighbors.
  const box = (x: number) => ({ x, y: 10, w: 50, h: 50, neighbors: 1 });
  assert.equal(groupDetections([box(10), box(12), box(11), box(200)], 2).length, 1);
});

test("renders a 1080×1920 split reaction with the exact planned duration and audio", { timeout: 120_000 }, async () => {
  if (!ffmpegPath) return;
  const directory = await mkdtemp(join(tmpdir(), "reaccion-"));
  try {
    const reactor = join(directory, "reaccion.mp4");
    const source = join(directory, "video.mp4");
    const make = (output: string, size: string, seconds: number, tone: number) => spawnSync(ffmpegPath!, [
      "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=30:duration=${seconds}`,
      "-f", "lavfi", "-i", `sine=frequency=${tone}:sample_rate=48000:duration=${seconds}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", output,
    ]);
    assert.equal(make(reactor, "360x640", 4, 300).status, 0);
    assert.equal(make(source, "640x360", 3, 700).status, 0);
    const [reactorProbe, sourceProbe] = await Promise.all([probeVideo(ffmpegPath, reactor), probeVideo(ffmpegPath, source)]);
    const hook = planHook([say("Esto", .3, .5), say("está", .52, .7), say("brutal", .72, 1.1)], { durationSeconds: reactorProbe.durationSeconds });
    const plan = planReaction({ hook, reactorDurationSeconds: reactorProbe.durationSeconds, source: { durationSeconds: sourceProbe.durationSeconds } });
    const seam = seamY(REACTION_LAYOUT);
    const topCrop = planPanelCrop({ sourceWidth: sourceProbe.width, sourceHeight: sourceProbe.height, panelWidth: 1080, panelHeight: seam, head: null, target: REACTION_LAYOUT.topHeadCenter });
    const bottomCrop = planPanelCrop({ sourceWidth: reactorProbe.width, sourceHeight: reactorProbe.height, panelWidth: 1080, panelHeight: 1920 - seam, head: null, target: REACTION_LAYOUT.bottomHeadCenter });
    const output = join(directory, "final.mp4");
    const result = await renderReaction({
      command: ffmpegPath, reactorUrl: reactor, sourceUrl: source, reactorProbe, sourceProbe, plan, topCrop, bottomCrop,
      output, workDir: join(directory, "trabajo"), fontDir: join(process.cwd(), "assets", "fonts"),
      deadline: Date.now() + 100_000, preset: "ultrafast",
    });
    assert.equal(result.words, 3);
    const probe = await probeVideo(ffmpegPath, output);
    assert.equal(probe.width, 1080);
    assert.equal(probe.height, 1920);
    assert.ok(probe.hasAudio);
    assert.ok(Math.abs(probe.durationSeconds - plan.totalSeconds) < .1, `duration ${probe.durationSeconds} vs ${plan.totalSeconds}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the hook never swallows the take: repeated last word, misheard ending and nonstop narration stay bounded", () => {
  const again = [...take, say("no,", 30, 30.2), say("está", 30.25, 30.5), say("brutal", 30.55, 30.9)];
  const scripted = planHook(again, { durationSeconds: 45, script: "Este video está brutal" });
  assert.deepEqual(scripted.words.map((word) => word.text), ["Este", "video", "está", "brutal"]);
  assert.ok(scripted.end - scripted.start < 2);
  const misheard = planHook([say("Este", .5, .7), say("video", .72, 1), say("está", 1.02, 1.2), say("genial", 1.22, 1.7), say("qué", 30, 30.3), say("locura", 30.35, 30.9)], { durationSeconds: 45, script: "Este video está brutal" });
  assert.equal(misheard.words.length, 4);
  const nonstop = Array.from({ length: 60 }, (_, index) => say(`w${index}`, .5 + index * .5, .9 + index * .5));
  const bounded = planHook(nonstop, { durationSeconds: 40 });
  assert.ok(bounded.end - bounded.start <= REACTION_TIMING.hookHardMaxSeconds + .5);
  // A hook that leaves no room for the video is an error the user can act on, not a broken render.
  assert.throws(() => planReaction({ hook: bounded, reactorDurationSeconds: 40, source: { durationSeconds: 20 }, maxOutputSeconds: 6 }), /no deja tiempo/);
});
