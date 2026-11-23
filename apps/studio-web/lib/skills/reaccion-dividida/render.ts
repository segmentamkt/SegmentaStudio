/**
 * Skill «Reacción en pantalla dividida» — render con FFmpeg en una sola pasada.
 *
 * Arriba: el video al que se reacciona (primer cuadro quieto durante el gancho,
 * luego en movimiento con su sonido). Abajo: la toma de reacción (con voz solo
 * en el gancho). Línea naranja entre ambas y la capa de subtítulos cinéticos
 * centrada sobre la línea. Cada parte del audio se lleva a −14 LUFS por separado
 * para que la voz y el video suenen al mismo nivel, con limitador a −1 dBFS.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { capture } from "../../cloud-video-renderer";
import { ffmpegInputArgs } from "../../ffmpeg-input";
import { LOUDNESS_TARGET_LUFS, loudnessGainDb, parseLoudnormInput } from "../../sequential-cloud-video-renderer";
import { buildSoundDesignGraph } from "../../sound-design";
import { buildKineticLayer, kineticInputArgs, kineticOverlayFilter } from "../subtitulos-cineticos";
import { REACTION_LAYOUT, REACTION_TIMING, seamY, type PanelCrop, type ReactionPlan } from "./plan";

const fixed = (value: number) => Math.max(0, value).toFixed(3);
const OUTPUT_FPS = 30;
const PEAK_LIMIT = .891;

export type VideoProbe = { width: number; height: number; durationSeconds: number; hasAudio: boolean; hdr: boolean; videoCodec: string | null; audioCodec: string | null };

/** Medidas reales de un video (ancho y alto ya girados como se ven en el teléfono). */
export async function probeVideo(command: string, url: string): Promise<VideoProbe> {
  const result = await capture(command, ["-hide_banner", "-nostdin", ...ffmpegInputArgs(url), "-i", url], { timeoutMs: 30_000 });
  const video = result.stderr.match(/Stream #[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/);
  const duration = result.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!video || !duration) throw new Error("No se pudo leer el video (formato no reconocido).");
  const rotation = Number(result.stderr.match(/rotation of (-?\d+(?:\.\d+)?) degrees/)?.[1] ?? result.stderr.match(/rotate\s*:\s*(-?\d+)/)?.[1] ?? 0);
  const quarter = Math.abs(Math.round(rotation / 90)) % 2 === 1;
  const width = Number(video[1]);
  const height = Number(video[2]);
  return {
    width: quarter ? height : width, height: quarter ? width : height,
    durationSeconds: Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]),
    hasAudio: /Stream #[^\n]*Audio:/.test(result.stderr),
    hdr: /arib-std-b67|smpte2084/.test(result.stderr),
    videoCodec: result.stderr.match(/Stream #[^\n]*Video:\s*([a-zA-Z0-9_]+)/)?.[1] ?? null,
    audioCodec: result.stderr.match(/Stream #[^\n]*Audio:\s*([a-zA-Z0-9_]+)/)?.[1] ?? null,
  };
}

/** Escala uniforme + recorte del panel. El lado libre usa -2: la proporción real manda, nunca se deforma. */
export function panelFilter(crop: PanelCrop) {
  const scale = crop.fitBy === "width" ? `scale=${crop.scaleWidth}:-2:flags=lanczos` : `scale=-2:${crop.scaleHeight}:flags=lanczos`;
  return `${scale},crop=${crop.panelWidth}:${crop.panelHeight}:'min(${crop.cropX},iw-${crop.panelWidth})':'min(${crop.cropY},ih-${crop.panelHeight})',setsar=1`;
}

async function measureLoudness(command: string, inputArgs: string[], chain: string, deadline: number) {
  const timeoutMs = Math.min(60_000, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error("La reacción excedió el tiempo seguro de exportación.");
  const result = await capture(command, [
    "-hide_banner", "-nostdin", "-nostats", ...inputArgs,
    "-filter_complex", `[0:a]${chain},loudnorm=I=${LOUDNESS_TARGET_LUFS}:TP=-1:LRA=11:print_format=json[m]`,
    "-map", "[m]", "-vn", "-f", "null", "-",
  ], { timeoutMs });
  return result.code === 0 ? parseLoudnormInput(result.stderr) : null;
}

export type ReactionRenderInput = {
  command: string;
  reactorUrl: string;
  sourceUrl: string;
  reactorProbe: VideoProbe;
  sourceProbe: VideoProbe;
  plan: ReactionPlan;
  topCrop: PanelCrop;
  bottomCrop: PanelCrop;
  output: string;
  /** Carpeta temporal para la capa de palabras. */
  workDir: string;
  fontDir: string;
  deadline: number;
  crf?: number;
  maxKbps?: number;
  preset?: string;
  /** Volumen del acento al aparecer la palabra gancho (0 = sin efecto). */
  sfxVolume?: number;
};

export async function renderReaction(input: ReactionRenderInput) {
  const { command, plan } = input;
  const H = plan.hookSeconds;
  const P = plan.playSeconds;
  const T = plan.totalSeconds;
  const xf = REACTION_TIMING.loopCrossfadeSeconds;
  const filters: string[] = [];
  const args = ["-y", "-hide_banner", "-nostdin", "-loglevel", "error"];

  // Entradas: un tramo de la toma de reacción por entrada, luego el video de arriba.
  plan.bottom.forEach((segment) => args.push("-ss", fixed(segment.start), "-t", fixed(segment.end - segment.start), ...ffmpegInputArgs(input.reactorUrl), "-i", input.reactorUrl));
  const sourceIndex = plan.bottom.length;
  args.push("-ss", fixed(plan.source.start), "-t", fixed(P), ...ffmpegInputArgs(input.sourceUrl), "-i", input.sourceUrl);
  let nextInput = sourceIndex + 1;
  const silentIndex = input.sourceProbe.hasAudio ? -1 : nextInput++;
  if (silentIndex >= 0) args.push("-f", "lavfi", "-t", fixed(P), "-i", "anullsrc=r=48000:cl=stereo");

  // Mitad de abajo: tramos con corte seco o fundido; último cuadro quieto si faltó toma.
  const bottomPanel = panelFilter(input.bottomCrop);
  plan.bottom.forEach((segment, index) => {
    filters.push(`[${index}:v]fps=${OUTPUT_FPS},setpts=PTS-STARTPTS,trim=duration=${fixed(segment.end - segment.start)},${bottomPanel},format=yuv420p[b${index}]`);
  });
  let bottomLabel = "b0";
  let bottomLength = plan.bottom[0].end - plan.bottom[0].start;
  for (let index = 1; index < plan.bottom.length; index += 1) {
    const segment = plan.bottom[index];
    const out = `bj${index}`;
    if (segment.transition === "dissolve") {
      filters.push(`[${bottomLabel}]settb=AVTB[bx${index}];[b${index}]settb=AVTB[by${index}];[bx${index}][by${index}]xfade=transition=fade:duration=${fixed(xf)}:offset=${fixed(bottomLength - xf)}[${out}]`);
      bottomLength += segment.end - segment.start - xf;
    } else {
      filters.push(`[${bottomLabel}][b${index}]concat=n=2:v=1:a=0[${out}]`);
      bottomLength += segment.end - segment.start;
    }
    bottomLabel = out;
  }
  const freeze = Math.max(0, T - bottomLength);
  filters.push(`[${bottomLabel}]${freeze > 1 / OUTPUT_FPS ? `tpad=stop_mode=clone:stop_duration=${fixed(freeze)},` : ""}trim=duration=${fixed(T)},setpts=PTS-STARTPTS[bottom]`);

  // Mitad de arriba: el primer cuadro quieto mientras se dice el gancho, luego el video.
  filters.push(`[${sourceIndex}:v]fps=${OUTPUT_FPS},setpts=PTS-STARTPTS,trim=duration=${fixed(P)},${panelFilter(input.topCrop)},format=yuv420p,tpad=start_mode=clone:start_duration=${fixed(H)},trim=duration=${fixed(T)}[top]`);

  const seam = seamY(REACTION_LAYOUT);
  const half = REACTION_LAYOUT.dividerPx / 2;
  filters.push(`[top][bottom]vstack=inputs=2,drawbox=x=0:y=${seam - half}:w=iw:h=${REACTION_LAYOUT.dividerPx}:color=${REACTION_LAYOUT.dividerColor}:t=fill[stack]`);

  // Palabras del gancho sobre la línea divisoria.
  let videoLabel = "stack";
  const layer = await buildKineticLayer(plan.captions, {
    directory: join(input.workDir, "palabras"), fontDir: input.fontDir, durationSeconds: T,
    frameWidth: REACTION_LAYOUT.width, frameHeight: REACTION_LAYOUT.height, centerY: REACTION_LAYOUT.split,
  });
  if (layer) {
    args.push(...kineticInputArgs(layer));
    filters.push(kineticOverlayFilter({ videoLabel, inputIndex: nextInput++, layer, outputLabel: "vwords" }));
    videoLabel = "vwords";
  }
  filters.push(`[${videoLabel}]format=yuv420p[vout]`);

  // Audio: voz del gancho y luego el sonido del video, cada uno medido y llevado a −14 LUFS.
  const voiceChain = `atrim=0:${fixed(H)},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,acompressor=threshold=-18dB:ratio=2:attack=5:release=60`;
  const sourceChain = `atrim=0:${fixed(P)},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo`;
  const voiceLufs = input.reactorProbe.hasAudio
    ? await measureLoudness(command, ["-ss", fixed(plan.bottom[0].start), "-t", fixed(H), ...ffmpegInputArgs(input.reactorUrl), "-i", input.reactorUrl], voiceChain, input.deadline)
    : null;
  const sourceLufs = input.sourceProbe.hasAudio
    ? await measureLoudness(command, ["-ss", fixed(plan.source.start), "-t", fixed(P), ...ffmpegInputArgs(input.sourceUrl), "-i", input.sourceUrl], sourceChain, input.deadline)
    : null;
  const voiceGain = loudnessGainDb(voiceLufs);
  const sourceGain = loudnessGainDb(sourceLufs);
  // Fundidos de 30 ms en la unión: sin «clic» al pasar de la voz al video.
  filters.push(input.reactorProbe.hasAudio
    ? `[0:a]${voiceChain},volume=${voiceGain.toFixed(2)}dB,afade=t=in:st=0:d=0.02,afade=t=out:st=${fixed(H - .03)}:d=0.03,apad=whole_dur=${fixed(H)}[avoice]`
    : `anullsrc=r=48000:cl=stereo,atrim=0:${fixed(H)},aformat=sample_fmts=fltp:channel_layouts=stereo[avoice]`);
  filters.push(`[${silentIndex >= 0 ? silentIndex : sourceIndex}:a]${sourceChain},volume=${sourceGain.toFixed(2)}dB,afade=t=in:st=0:d=0.03,apad=whole_dur=${fixed(P)}[asource]`);
  filters.push("[avoice][asource]concat=n=2:v=0:a=1[amain]");
  let audioLabel = "amain";
  let sfxCount = 0;
  const sfxVolume = input.sfxVolume ?? .35;
  if (sfxVolume > 0 && plan.sfx.length) {
    const sound = buildSoundDesignGraph({
      inputLabel: audioLabel, outputLabel: "asfx", durationSeconds: T, volume: sfxVolume,
      cues: plan.sfx.map((cue) => ({ atSeconds: cue.atSeconds, kind: cue.kind, preset: "pop" as const, strength: .8 })),
    });
    filters.push(...sound.filters);
    audioLabel = sound.outputLabel;
    sfxCount = sound.renderedCueCount;
  }
  filters.push(`[${audioLabel}]alimiter=limit=${PEAK_LIMIT}:level=false:latency=1[aout]`);

  const crf = input.crf ?? 18;
  const maxKbps = input.maxKbps ?? 10_000;
  args.push(
    "-filter_complex", filters.join(";"), "-map", "[vout]", "-map", "[aout]", "-t", fixed(T),
    "-c:v", "libx264", "-preset", input.preset ?? "medium", "-crf", String(crf),
    "-maxrate", `${maxKbps}k`, "-bufsize", `${maxKbps * 2}k`, "-g", "60", "-pix_fmt", "yuv420p",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", input.output,
  );
  await runFfmpeg(command, args, input.deadline);
  return {
    durationSeconds: T,
    words: layer?.words ?? 0,
    sfxCount,
    loudness: {
      targetLufs: LOUDNESS_TARGET_LUFS,
      voice: { measuredLufs: voiceLufs, gainDb: Number(voiceGain.toFixed(2)) },
      source: { measuredLufs: sourceLufs, gainDb: Number(sourceGain.toFixed(2)) },
    },
    bottomFreezeSeconds: freeze > 1 / OUTPUT_FPS ? Number(freeze.toFixed(2)) : 0,
  };
}

function runFfmpeg(command: string, args: string[], deadline: number) {
  return new Promise<void>((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error("La reacción excedió el tiempo seguro de exportación."));
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let diagnostic = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, remaining);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (part: string) => { diagnostic = (diagnostic + part).slice(-16_000); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error("La edición no alcanzó a terminar en el tiempo del servidor: usa videos en 1080p a 30 fps o un video de arriba más corto."));
      else if (code === 0) resolve();
      else reject(new Error(`FFmpeg detuvo la reacción: ${diagnostic.slice(-1200)}`));
    });
  });
}
