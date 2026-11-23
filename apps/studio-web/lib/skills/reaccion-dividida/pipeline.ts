/**
 * La reacción completa de principio a fin, igual en la nube (Studio) y en la
 * prueba local: medir la voz, encontrar el gancho, buscar las caras,
 * encuadrar cada mitad y renderizar. Las palabras reconocidas llegan de fuera
 * (el navegador en Studio, Whisper local en la prueba).
 */
import { detectHeadInRange } from "../../face-detect";
import { measureVoiceActivity } from "../cortes-pausas";
import { planHook, planPanelCrop, planReaction, REACTION_LAYOUT, seamY, type SpokenWord } from "./plan";
import { probeVideo, renderReaction } from "./render";

export type ReactionPipelineInput = {
  command: string;
  reactorUrl: string;
  sourceUrl: string;
  words: SpokenWord[];
  output: string;
  workDir: string;
  fontDir: string;
  deadline: number;
  hookText?: string;
  keyword?: string;
  hookEndSeconds?: number;
  sourceStartSeconds?: number;
  sourceEndSeconds?: number;
  continuousBottom?: boolean;
  maxOutputSeconds?: number;
  preset?: string;
  crf?: number;
  maxKbps?: number;
  /** Tope de tamaño del MP4: el bitrate se calcula con la duración real del plan. */
  maxBytes?: number;
  /** Tope de píxeles por cuadro de cada fuente (la nube no alcanza a decodificar 4K a tiempo). */
  maxSourcePixels?: number;
  onProgress?: (progress: number, stage: string) => void | Promise<void>;
};

export async function runReactionPipeline(input: ReactionPipelineInput) {
  const progress = async (value: number, stage: string) => { await input.onProgress?.(value, stage); };
  await progress(5, "Midiendo tus dos videos");
  const [reactorProbe, sourceProbe] = await Promise.all([probeVideo(input.command, input.reactorUrl), probeVideo(input.command, input.sourceUrl)]);
  if (input.maxSourcePixels) {
    // En la nube, decodificar 4K no cabe en el tiempo del servidor: mejor decirlo que cortar a mitad.
    for (const [name, probe] of [["Tu toma de reacción", reactorProbe], ["El video de arriba", sourceProbe]] as const) {
      if (probe.width * probe.height > input.maxSourcePixels) {
        throw new Error(`${name} está en ${probe.width}×${probe.height} (4K). Grábalo o expórtalo en 1080p: en el iPhone, Ajustes → Cámara → Grabar video → 1080p.`);
      }
    }
  }
  await progress(12, "Escuchando dónde termina tu frase");
  // Voz real medida: el gancho termina donde termina la voz, no donde el reconocedor cree.
  const voice = reactorProbe.hasAudio
    ? await measureVoiceActivity(input.command, input.reactorUrl, { start: 0, end: reactorProbe.durationSeconds }, input.deadline)
    : null;
  const hook = planHook(input.words, {
    durationSeconds: reactorProbe.durationSeconds, script: input.hookText || undefined, keyword: input.keyword || undefined,
    hookEndSeconds: input.hookEndSeconds, silences: voice?.silences,
  });
  const plan = planReaction({
    hook, reactorDurationSeconds: reactorProbe.durationSeconds,
    source: { durationSeconds: sourceProbe.durationSeconds, startSeconds: input.sourceStartSeconds, endSeconds: input.sourceEndSeconds },
    continuousBottom: input.continuousBottom, maxOutputSeconds: input.maxOutputSeconds,
  });
  await progress(22, "Buscando las caras para encuadrar");
  const [reactorFace, sourceFace] = await Promise.all([
    detectHeadInRange(input.command, input.reactorUrl, { start: plan.bottom[0].start, end: Math.min(reactorProbe.durationSeconds - .05, plan.bottom[plan.bottom.length - 1].end) }),
    detectHeadInRange(input.command, input.sourceUrl, { start: plan.source.start, end: Math.min(sourceProbe.durationSeconds - .05, plan.source.end) }),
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
  await progress(35, "Montando la pantalla dividida");
  const rendered = await renderReaction({
    command: input.command, reactorUrl: input.reactorUrl, sourceUrl: input.sourceUrl, reactorProbe, sourceProbe,
    plan, topCrop, bottomCrop, output: input.output, workDir: input.workDir, fontDir: input.fontDir,
    deadline: input.deadline, preset: input.preset, crf: input.crf,
    maxKbps: input.maxKbps ?? (input.maxBytes ? Math.max(1500, Math.min(10_000, Math.floor((input.maxBytes * 8 / plan.totalSeconds - 192_000) / 1000))) : undefined),
  });
  const warnings = [...plan.warnings];
  if (topCrop.upscale > 1.01 || bottomCrop.upscale > 1.01) {
    warnings.push(`Se amplió la imagen (arriba ×${topCrop.upscale}, abajo ×${bottomCrop.upscale}): el MP4 es 1080×1920 reescalado, no Full HD nativo.`);
  }
  if (!sourceProbe.hasAudio) warnings.push("El video de arriba no tiene sonido.");
  return { plan, reactorProbe, sourceProbe, topCrop, bottomCrop, reactorFace, sourceFace, rendered, warnings };
}
