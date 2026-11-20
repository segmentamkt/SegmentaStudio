/**
 * Prueba aislada de la skill «Reacción en pantalla dividida» con dos videos locales.
 *
 *   npx tsx scripts/skills/reaccion-dividida-preview.ts --reaccion <tu-toma> --video <video-de-arriba> <carpeta-salida>
 *       [--palabras palabras.json]      palabras ya reconocidas de la toma de reacción
 *       [--gancho "Este video está brutal"]   texto del gancho (ancla inicio y fin)
 *       [--palabra-gancho brutal]       palabra que se queda grande en pantalla
 *       [--gancho-hasta 2.4]            fin del gancho a mano (segundos de la toma)
 *       [--desde 0] [--hasta 30]        tramo del video de arriba
 *       [--abajo-continua]              no saltar a la parte en silencio de la toma
 *       [--rapido]                      codificación rápida para revisar
 *
 * Reconoce la voz con el mismo modelo que Studio, planea el gancho, encuadra cada
 * mitad buscando la cara, renderiza el MP4 1080×1920 y deja plan.json, medidas
 * reales y una hoja de contacto. No sube nada ni usa claves.
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import ffmpegPath from "ffmpeg-static";
import { detectHeadInRange } from "../../lib/face-detect";
import { measureVoiceActivity } from "../../lib/skills/cortes-pausas";
import { planHook, planPanelCrop, planReaction, probeVideo, renderReaction, REACTION_LAYOUT, seamY, type SpokenWord } from "../../lib/skills/reaccion-dividida";
import { recognizeSpeech } from "./reconocer-voz";

function option(args: string[], name: string) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function ffmpeg(args: string[]) {
  const result = spawnSync(ffmpegPath!, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.stderr.slice(-1500));
  return result.stderr;
}

async function main() {
  const args = process.argv.slice(2);
  const reactor = option(args, "--reaccion");
  const source = option(args, "--video");
  const valueOptions = new Set(["--reaccion", "--video", "--palabras", "--gancho", "--palabra-gancho", "--gancho-hasta", "--desde", "--hasta"]);
  const outArg = args.filter((value, index) => !value.startsWith("--") && !valueOptions.has(args[index - 1])).pop();
  if (!reactor || !source || !outArg) {
    throw new Error("Uso: reaccion-dividida-preview.ts --reaccion <tu-toma> --video <video-de-arriba> <carpeta-salida> [opciones]");
  }
  if (!ffmpegPath) throw new Error("ffmpeg-static no está disponible.");
  const out = resolve(outArg);
  await mkdir(out, { recursive: true });
  const [reactorProbe, sourceProbe] = await Promise.all([probeVideo(ffmpegPath, resolve(reactor)), probeVideo(ffmpegPath, resolve(source))]);
  console.log(`Toma de reacción: ${reactorProbe.width}×${reactorProbe.height}, ${reactorProbe.durationSeconds.toFixed(2)} s${reactorProbe.hdr ? " (HDR)" : ""}`);
  console.log(`Video de arriba:  ${sourceProbe.width}×${sourceProbe.height}, ${sourceProbe.durationSeconds.toFixed(2)} s${sourceProbe.hdr ? " (HDR)" : ""}${sourceProbe.hasAudio ? "" : " · sin audio"}`);

  const wordsFile = option(args, "--palabras");
  let spoken: SpokenWord[];
  if (wordsFile) {
    const raw = JSON.parse(await readFile(wordsFile, "utf8")) as Array<{ text: string; startSeconds?: number; endSeconds?: number; startInSeconds?: number; endInSeconds?: number }>;
    spoken = raw.map((word) => ({ text: word.text, startSeconds: Number(word.startSeconds ?? word.startInSeconds), endSeconds: Number(word.endSeconds ?? word.endInSeconds) }));
  } else {
    const started = Date.now();
    const recognized = await recognizeSpeech(resolve(reactor));
    spoken = recognized.map((word) => ({ text: word.text, startSeconds: word.startInSeconds, endSeconds: word.endInSeconds }));
    await writeFile(join(out, "palabras-reaccion.json"), JSON.stringify(spoken, null, 2));
    console.log(`Voz reconocida: ${spoken.length} palabras (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  }

  // Voz real medida en el audio: el gancho termina donde termina la voz, no donde el reconocedor cree.
  const voice = reactorProbe.hasAudio
    ? await measureVoiceActivity(ffmpegPath, resolve(reactor), { start: 0, end: reactorProbe.durationSeconds }, Date.now() + 120_000)
    : null;
  const hookEnd = option(args, "--gancho-hasta");
  const hook = planHook(spoken, {
    silences: voice?.silences,
    durationSeconds: reactorProbe.durationSeconds,
    script: option(args, "--gancho"),
    keyword: option(args, "--palabra-gancho"),
    hookEndSeconds: hookEnd === undefined ? undefined : Number(hookEnd),
  });
  const from = option(args, "--desde");
  const to = option(args, "--hasta");
  const plan = planReaction({
    hook, reactorDurationSeconds: reactorProbe.durationSeconds,
    source: { durationSeconds: sourceProbe.durationSeconds, startSeconds: from === undefined ? undefined : Number(from), endSeconds: to === undefined ? undefined : Number(to) },
    continuousBottom: args.includes("--abajo-continua"),
  });
  console.log(`Gancho: «${hook.words.map((word) => word.text).join(" ")}» (${plan.hookSeconds.toFixed(2)} s) · palabra gancho «${plan.keyword.text}» de ${plan.keyword.startSeconds.toFixed(2)} a ${plan.keyword.endSeconds.toFixed(2)} s`);
  if (hook.droppedLead.length) console.log(`  Descartado antes del gancho: «${hook.droppedLead.join(" ")}»`);

  // Encuadre: la cara de cada video en el tramo que realmente se usa.
  const faceStarted = Date.now();
  const [reactorFace, sourceFace] = await Promise.all([
    detectHeadInRange(ffmpegPath, resolve(reactor), { start: plan.bottom[0].start, end: Math.min(reactorProbe.durationSeconds - .05, plan.bottom[plan.bottom.length - 1].end) }),
    detectHeadInRange(ffmpegPath, resolve(source), { start: plan.source.start, end: Math.min(sourceProbe.durationSeconds - .05, plan.source.end) }),
  ]);
  const seam = seamY(REACTION_LAYOUT);
  const topCrop = planPanelCrop({
    sourceWidth: sourceProbe.width, sourceHeight: sourceProbe.height, panelWidth: REACTION_LAYOUT.width, panelHeight: seam,
    head: sourceFace.head, target: REACTION_LAYOUT.topHeadCenter, clearTop: REACTION_LAYOUT.topUiClearancePx, clearBottom: REACTION_LAYOUT.seamClearancePx,
  });
  const bottomCrop = planPanelCrop({
    sourceWidth: reactorProbe.width, sourceHeight: reactorProbe.height, panelWidth: REACTION_LAYOUT.width, panelHeight: REACTION_LAYOUT.height - seam,
    head: reactorFace.head, target: REACTION_LAYOUT.bottomHeadCenter, clearTop: REACTION_LAYOUT.seamClearancePx,
  });
  console.log(`Encuadre (${((Date.now() - faceStarted) / 1000).toFixed(1)} s): arriba ${topCrop.headSource} ${sourceFace.detected}/${sourceFace.samples} · abajo ${bottomCrop.headSource} ${reactorFace.detected}/${reactorFace.samples}`);

  const workDir = join(out, ".trabajo");
  const output = join(out, "reaccion.mp4");
  const renderStarted = Date.now();
  const rendered = await renderReaction({
    command: ffmpegPath, reactorUrl: resolve(reactor), sourceUrl: resolve(source), reactorProbe, sourceProbe,
    plan, topCrop, bottomCrop, output, workDir, fontDir: join(process.cwd(), "assets", "fonts"),
    deadline: Date.now() + 900_000, preset: args.includes("--rapido") ? "veryfast" : "medium",
  });
  await rm(workDir, { recursive: true, force: true });
  console.log(`Render: ${rendered.durationSeconds.toFixed(2)} s en ${((Date.now() - renderStarted) / 1000).toFixed(1)} s · ${rendered.words} palabras · ${rendered.sfxCount} acento(s)`);

  // Medidas reales del archivo entregado.
  const info = ffmpeg(["-hide_banner", "-i", output, "-af", "ebur128=peak=true", "-f", "null", "-"]);
  const size = info.match(/Video:[^\n]*?\b(\d{3,5})x(\d{3,5})\b/);
  const duration = info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const integrated = info.match(/Integrated loudness:\s*I:\s*(-?[\d.]+) LUFS/);
  const truePeak = info.match(/True peak:\s*Peak:\s*(-?[\d.]+|-inf) dBFS/);
  const measured = {
    resolucion: size ? `${size[1]}×${size[2]}` : null,
    duracion_s: duration ? Number((Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])).toFixed(2)) : null,
    lufs_integrados: integrated ? Number(integrated[1]) : null,
    pico_real_dbfs: truePeak ? Number(truePeak[1]) : null,
  };
  console.log("Medidas del MP4:", measured);

  // Hoja de contacto: los momentos que deciden si el estilo funciona.
  const moments = [
    [.05, "inicio"], [plan.keyword.startSeconds + .2, "entra gancho"], [plan.hookSeconds - .05, "fin del gancho"],
    [plan.hookSeconds + .25, "arranca el video"], [Math.min(plan.keyword.endSeconds - .1, plan.totalSeconds - .1), "sale gancho"],
    [plan.hookSeconds + plan.playSeconds * .35, "reacción"], [plan.hookSeconds + plan.playSeconds * .7, "reacción"], [plan.totalSeconds - .1, "final"],
  ] as const;
  const select = moments.map(([time]) => `between(t,${Math.max(0, time).toFixed(3)},${(Math.max(0, time) + .034).toFixed(3)})`).join("+");
  ffmpeg(["-y", "-hide_banner", "-loglevel", "error", "-i", output, "-vf", `select='${select}',scale=270:480,tile=4x2:padding=6:color=0x222222`, "-frames:v", "1", "-update", "1", join(out, "hoja-contacto.jpg")]);

  const report = {
    medidas: measured,
    gancho: {
      frase: hook.words.map((word) => word.text).join(" "), segundos_en_toma: [Number(hook.start.toFixed(2)), Number(hook.end.toFixed(2))],
      duracion_s: Number(plan.hookSeconds.toFixed(2)), palabra: plan.keyword, descartado_antes: hook.droppedLead,
    },
    video_de_arriba: { tramo_s: [Number(plan.source.start.toFixed(2)), Number(plan.source.end.toFixed(2))], segundos: Number(plan.playSeconds.toFixed(2)) },
    abajo: { tramos: plan.bottom, ultimo_cuadro_quieto_s: rendered.bottomFreezeSeconds },
    encuadre: { arriba: topCrop, abajo: bottomCrop },
    volumen: rendered.loudness,
    momentos_hoja: moments.map(([time, label]) => ({ segundo: Number(time.toFixed(2)), momento: label })),
    subtitulos: plan.captions,
    avisos: plan.warnings,
  };
  await writeFile(join(out, "plan.json"), JSON.stringify(report, null, 2));
  if (topCrop.upscale > 1.01 || bottomCrop.upscale > 1.01) {
    console.log(`Aviso: la fuente se amplía (arriba ×${topCrop.upscale}, abajo ×${bottomCrop.upscale}); el MP4 es 1080×1920 reescalado, no Full HD nativo.`);
  }
  plan.warnings.forEach((warning) => console.log(`Aviso: ${warning}`));
  console.log(`Listo: ${output}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
