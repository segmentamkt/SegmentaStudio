/**
 * Skill «Reacción en pantalla dividida» — planificación (sin efectos secundarios).
 *
 * Formato: el video al que se reacciona arriba, la persona que reacciona abajo.
 *  1. Gancho: la persona dice su frase («Este video está brutal») con su voz;
 *     arriba se ve el primer cuadro del video, quieto. La palabra gancho
 *     («BRUTAL») aparece grande, en naranja, sobre la línea divisoria y se queda
 *     ~2 s (ver REACTION_TIMING).
 *  2. Reacción: arriba arranca el video con su sonido; abajo la persona sigue
 *     mirándolo en silencio (su toma real; si se acaba, se repite la parte en
 *     silencio con un fundido, nunca se acelera ni se ralentiza).
 *
 * Reglas heredadas de editor-segmenta: voz a 1,0×, palabras con el tiempo real
 * de la voz, una palabra visible a la vez, blanco y naranja, sin rótulos inventados.
 * Esta skill es la excepción pedida por el usuario a «sin pantalla partida»:
 * aquí se parte la pantalla, pero sin deformar a nadie (escala uniforme y recorte).
 */
import { planCuts, sameWord, normalizeToken, snapWordsToSilences } from "../cortes-pausas";
import { planKineticCaptions, normalizeWord, type KineticWord } from "../subtitulos-cineticos";
import type { NormalizedBox } from "../../face-detect";

export type SpokenWord = { text: string; startSeconds: number; endSeconds: number };
export type Range = { start: number; end: number };

/**
 * Tiempos del estilo. Base de la investigación (2026-11-20):
 *  - La decisión de seguir mirando se toma en los primeros ~3 s y el texto del
 *    gancho rinde más si aparece dentro del primer segundo (guías de Buffer,
 *    Captions, Skeepers; Emplifi: persona en pantalla y voz en los primeros 3 s
 *    suben la retención).
 *  - Netflix fija 5/6 s como mínimo para leer un subtítulo; una sola palabra
 *    grande se lee en ~0,3 s, pero para que «pegue» y se recuerde se sostiene
 *    1,5–2,5 s. Elegimos 2 s: cubre el cambio al video de arriba sin estorbarlo.
 */
export const REACTION_TIMING = {
  /** Aire antes de la primera palabra del gancho (como la skill de cortes). */
  leadInSeconds: .15,
  /** Respiración tras la última palabra del gancho antes de que arranque el video. */
  tailSeconds: .30,
  /** Una pausa así de larga separa el gancho de lo demás que se diga en la toma. */
  hookPauseSeconds: .70,
  /** Tiempo en pantalla de la palabra gancho. */
  hookWordSeconds: 2.0,
  /** Ideal: la palabra gancho aparece antes de esto (si no, se avisa). */
  hookWordIdealStartSeconds: 2.0,
  /** Un gancho hablado más largo que esto deja de ser gancho (se avisa). */
  hookMaxSeconds: 4.0,
  /** Tope duro: el gancho nunca se extiende más allá de esto aunque no haya pausa. */
  hookHardMaxSeconds: 6.0,
  /** Fundido al repetir la parte en silencio de la toma de reacción. */
  loopCrossfadeSeconds: .5,
  /** Tramo en silencio mínimo para poder repetirlo sin que se note. */
  minLoopSeconds: 2.0,
  maxLoops: 8,
  /** Límite de Studio para un video final. */
  maxOutputSeconds: 120,
} as const;

/** Geometría a 1080 × 1920. Las fracciones son del alto de cada mitad. */
export const REACTION_LAYOUT = {
  width: 1080,
  height: 1920,
  /** Parte del alto para el video de arriba (0,5 = mitad exacta). */
  split: .5,
  /** Línea divisoria naranja (px). */
  dividerPx: 6,
  dividerColor: "0xFF7A00",
  /** Dónde queda el centro de la cabeza dentro de cada mitad. */
  topHeadCenter: { x: .5, y: .44 },
  bottomHeadCenter: { x: .5, y: .40 },
  /** Espacio junto a la línea para la palabra del gancho: ninguna cabeza entra ahí. */
  seamClearancePx: 84,
  /** Barra superior de Reels/TikTok: la cabeza de arriba no se mete bajo ella. */
  topUiClearancePx: 60,
  /** Escala de la palabra gancho sobre el tamaño de énfasis (138 px → ~200 px). */
  hookWordScale: 1.45,
  /** La palabra gancho crece un 6 % mientras se sostiene: no se ve «muerta» en sus 2 s. */
  hookWordGrow: .06,
} as const;

/** Palabras sin carga de sentido: la palabra gancho nunca es una de estas. */
const WEAK_WORDS = new Set(`a al de del el la las lo los un una unos unas y o u e en con por para que se es su sus tu te mi me ya no si sí le les nos ni
pero como más muy este esta esto eso esa ese estos estas todo toda hay hace tiene ser son está están porque cuando donde también entonces aquí así
acá ahí bien solo sólo usted ustedes yo tú él ella ellos ellas nosotros va van voy fue era`.split(/\s+/).map(normalizeWord));

export type HookPlan = {
  /** Inicio y fin del gancho en segundos de la toma de reacción. */
  start: number;
  end: number;
  words: SpokenWord[];
  /** Índice de la palabra gancho dentro de `words`. */
  keywordIndex: number;
  /** Lo dicho antes del gancho que se descartó (cuenta regresiva, «¿ya?»…). */
  droppedLead: string[];
  /** Palabras dichas después del gancho (abajo se usará la parte en silencio). */
  wordsAfterHook: SpokenWord[];
  warnings: string[];
};

export type HookOptions = {
  /** Duración de la toma de reacción. */
  durationSeconds: number;
  /** Texto del gancho tal como se iba a decir («Este video está brutal»): ancla el inicio y el fin. */
  script?: string;
  /** Palabra gancho elegida a mano («brutal»). */
  keyword?: string;
  /** Fin del gancho elegido a mano (segundos de la toma). */
  hookEndSeconds?: number;
  /**
   * Silencios medidos en el audio de la toma (skill de cortes). El reconocedor
   * alarga la última palabra hasta la siguiente; con esto el gancho termina
   * donde termina la voz y no queda un hueco muerto antes del video.
   */
  silences?: Range[];
};

const fmt = (value: number) => value.toFixed(1).replace(".", ",");

function chooseKeyword(words: SpokenWord[], keyword?: string) {
  if (keyword) {
    const wanted = normalizeToken(keyword);
    for (let index = words.length - 1; index >= 0; index -= 1) {
      if (sameWord(normalizeToken(words[index].text), wanted)) return index;
    }
  }
  const marked = words.findIndex((word) => word.text.includes("*"));
  if (marked >= 0) return marked;
  // En español lo nuevo va al final: la última palabra con sentido es el remate («está BRUTAL»).
  for (let index = words.length - 1; index >= 0; index -= 1) {
    const normalized = normalizeWord(words[index].text);
    if (/\d/.test(words[index].text) || (normalized.length >= 4 && !WEAK_WORDS.has(normalized))) return index;
  }
  return words.length - 1;
}

/** Encuentra el gancho dentro de la toma de reacción. */
export function planHook(spoken: SpokenWord[], options: HookOptions): HookPlan {
  const words = snapWordsToSilences(spoken, options.silences ?? [])
    .filter((word) => word.text.trim() && Number.isFinite(word.startSeconds) && Number.isFinite(word.endSeconds) && word.endSeconds >= word.startSeconds)
    .sort((a, b) => a.startSeconds - b.startSeconds);
  if (!words.length) throw new Error("No se reconoció voz en la toma de reacción: el gancho necesita que digas tu frase al inicio.");
  const duration = options.durationSeconds;
  // La skill de cortes ya sabe quitar la cuenta regresiva y la preparación del inicio.
  const cuts = planCuts({ window: { start: 0, end: duration }, silences: [], hasAudio: true, words, script: options.script });
  const first = Math.min(words.length - 1, cuts.droppedLead.length);
  let last = first;
  if (options.hookEndSeconds !== undefined) {
    while (last + 1 < words.length && words[last + 1].startSeconds < options.hookEndSeconds) last += 1;
  } else {
    // Regla de pausa, con tope duro: una narración continua no se convierte en un gancho eterno.
    const fits = (index: number) => words[index].endSeconds - words[first].startSeconds <= REACTION_TIMING.hookHardMaxSeconds;
    while (last + 1 < words.length && words[last + 1].startSeconds - words[last].endSeconds < REACTION_TIMING.hookPauseSeconds && fits(last + 1)) last += 1;
    // El texto del gancho manda solo si su final cae dentro del tope (el ancla busca la ÚLTIMA
    // vez que se dijo la palabra final: si la repetiste 30 s después, no es el gancho).
    const scripted = options.script && cuts.boundary === "libreto" ? Math.max(first, words.length - 1 - cuts.droppedTail.length) : -1;
    if (scripted >= first && fits(scripted)) last = scripted;
  }
  const hookWords = words.slice(first, last + 1);
  const next = words[last + 1];
  const start = Math.max(0, hookWords[0].startSeconds - REACTION_TIMING.leadInSeconds);
  const end = Math.min(duration, hookWords[hookWords.length - 1].endSeconds + REACTION_TIMING.tailSeconds, next ? next.startSeconds - .05 : Infinity);
  const keywordIndex = chooseKeyword(hookWords, options.keyword);
  const warnings: string[] = [];
  if (options.keyword && !sameWord(normalizeToken(hookWords[keywordIndex].text), normalizeToken(options.keyword))) {
    warnings.push(`No se oyó «${options.keyword}» en el gancho; se usó «${hookWords[keywordIndex].text}».`);
  }
  if (end - start > REACTION_TIMING.hookMaxSeconds) warnings.push(`El gancho dura ${fmt(end - start)} s; funciona mejor en 1–3 s (una frase corta).`);
  const keywordAt = hookWords[keywordIndex].startSeconds - start;
  if (keywordAt > REACTION_TIMING.hookWordIdealStartSeconds) warnings.push(`La palabra gancho llega a los ${fmt(keywordAt)} s; rinde más si se dice en los primeros 1–2 s.`);
  const wordsAfterHook = words.slice(last + 1);
  return { start, end, words: hookWords, keywordIndex, droppedLead: words.slice(0, first).map((word) => word.text), wordsAfterHook, warnings };
}

export type BottomSegment = Range & {
  /** Cómo entra este tramo: corte seco o fundido (repetición de la parte en silencio). */
  transition: "cut" | "dissolve";
};

export type ReactionPlan = {
  hook: HookPlan;
  /** Segundos del gancho (la persona habla, arriba el primer cuadro quieto). */
  hookSeconds: number;
  /** Segundos del video de arriba reproduciéndose. */
  playSeconds: number;
  totalSeconds: number;
  /** Tramo del video de arriba (segundos de su archivo). */
  source: Range;
  /** Tramos de la toma de reacción, en orden, para la mitad de abajo. */
  bottom: BottomSegment[];
  /** Segundos finales con el último cuadro de abajo quieto (solo si no alcanzó la toma). */
  bottomFreezeSeconds: number;
  /** Subtítulos del gancho en segundos del video final (una palabra a la vez). */
  captions: KineticWord[];
  keyword: { text: string; startSeconds: number; endSeconds: number };
  /** Acentos sonoros en segundos del video final. */
  sfx: Array<{ atSeconds: number; kind: "emphasis" }>;
  warnings: string[];
};

export type ReactionPlanInput = {
  hook: HookPlan;
  reactorDurationSeconds: number;
  source: { durationSeconds: number; startSeconds?: number; endSeconds?: number };
  maxOutputSeconds?: number;
  /**
   * true: abajo la toma sigue tal cual tras el gancho aunque la persona siga
   * hablando (sin sonido). Por defecto se salta a la parte en silencio.
   */
  continuousBottom?: boolean;
};

/** Plan completo: tiempos de cada mitad, subtítulos del gancho y acentos. */
export function planReaction(input: ReactionPlanInput): ReactionPlan {
  const { hook } = input;
  const timing = REACTION_TIMING;
  const warnings = [...hook.warnings];
  const hookSeconds = hook.end - hook.start;
  const sourceStart = Math.max(0, input.source.startSeconds ?? 0);
  const sourceEnd = Math.min(input.source.durationSeconds, input.source.endSeconds ?? input.source.durationSeconds);
  if (!(sourceEnd - sourceStart >= .5)) throw new Error("El video de arriba necesita al menos medio segundo.");
  const maxOutput = Math.min(timing.maxOutputSeconds, input.maxOutputSeconds ?? timing.maxOutputSeconds);
  const playSeconds = Math.min(sourceEnd - sourceStart, maxOutput - hookSeconds);
  if (playSeconds < .5) throw new Error(`Tu frase inicial dura ${fmt(hookSeconds)} s y no deja tiempo para el video de arriba (límite de ${maxOutput} s): di una frase corta y luego quédate en silencio.`);
  if (playSeconds < sourceEnd - sourceStart - .01) warnings.push(`El video de arriba dura ${fmt(sourceEnd - sourceStart)} s; se usan los primeros ${fmt(playSeconds)} s (límite de ${maxOutput} s por video).`);
  const totalSeconds = hookSeconds + playSeconds;

  // Abajo: el gancho y luego la toma sigue (la persona mirando). Si después del
  // gancho habló, se salta a la parte en silencio para no verla hablar sin sonido.
  const reactorEnd = input.reactorDurationSeconds;
  const spokenAfter = hook.wordsAfterHook.length;
  // El tramo en silencio más largo después del gancho (entre palabras, o hasta el final de la toma).
  let quiet: Range | null = null;
  if (spokenAfter && !input.continuousBottom) {
    let cursor = hook.end;
    const consider = (start: number, end: number) => { if (end - start > (quiet ? quiet.end - quiet.start : 0)) quiet = { start, end }; };
    for (const word of hook.wordsAfterHook) {
      consider(cursor, word.startSeconds - .15);
      cursor = Math.max(cursor, word.endSeconds + .3);
    }
    consider(Math.min(cursor, reactorEnd), reactorEnd);
    if (quiet && (quiet as Range).end - (quiet as Range).start < timing.minLoopSeconds) quiet = null;
  }
  const quietRange = quiet as Range | null;
  const bottom: BottomSegment[] = [];
  let covered = 0;
  if (!quietRange) {
    // Sin palabras después (o sin ningún silencio útil): la toma sigue tal cual.
    const end = Math.min(reactorEnd, hook.start + totalSeconds);
    bottom.push({ start: hook.start, end, transition: "cut" });
    covered = end - hook.start;
    if (spokenAfter) warnings.push(`Después del gancho se oyen ${spokenAfter} palabras más${input.continuousBottom ? "" : " y no hay 2 s seguidos de silencio"}: abajo la toma sigue tal cual, así que se te verá hablando sin sonido.`);
  } else {
    bottom.push({ start: hook.start, end: hook.end, transition: "cut" });
    covered = hookSeconds;
    const end = Math.min(quietRange.end, quietRange.start + totalSeconds - covered);
    bottom.push({ start: quietRange.start, end, transition: "cut" });
    covered += end - quietRange.start;
    warnings.push(`Después del gancho se oyen ${spokenAfter} palabras más: abajo se usa el tramo en silencio más largo de tu toma (${fmt(quietRange.end - quietRange.start)} s) para que no se te vea hablando sin sonido.`);
  }
  let bottomFreezeSeconds = 0;
  const missing = () => totalSeconds - covered;
  if (missing() > 1 / 30) {
    const loop = quietRange ?? { start: hook.end, end: reactorEnd };
    const loopLength = loop.end - loop.start;
    const takeIsShort = reactorEnd - hook.start < totalSeconds - 1 / 30;
    if (loopLength >= timing.minLoopSeconds) {
      let loops = 0;
      while (missing() > 1 / 30 && loops < timing.maxLoops) {
        // Cada repetición entra con un fundido: suma su largo menos el solapamiento.
        const end = Math.min(loop.end, loop.start + missing() + timing.loopCrossfadeSeconds);
        bottom.push({ start: loop.start, end, transition: "dissolve" });
        covered += end - loop.start - timing.loopCrossfadeSeconds;
        loops += 1;
      }
      warnings.push(`${takeIsShort ? "Tu toma de reacción es más corta que el video" : "El tramo en silencio de tu toma es más corto que el video"}: esa parte (${fmt(loopLength)} s) se repite ${loops} ${loops === 1 ? "vez" : "veces"} con un fundido. Para que se vea 100 % natural, graba mirando el video completo sin hablar.`);
    }
    if (missing() > 1 / 30) {
      bottomFreezeSeconds = missing();
      covered = totalSeconds;
      warnings.push(`Faltaron ${fmt(bottomFreezeSeconds)} s de toma de reacción: abajo queda el último cuadro quieto al final. Graba mirando el video completo.`);
    }
  }

  // Subtítulos del gancho: una palabra a la vez con su tiempo real; la palabra gancho manda.
  const shift = (seconds: number) => seconds - hook.start;
  const cue = {
    startSeconds: shift(hook.words[0].startSeconds),
    endSeconds: shift(hook.words[hook.words.length - 1].endSeconds) + .08,
    text: hook.words.map((word) => word.text).join(" "),
    words: hook.words.map((word) => ({ text: word.text, startSeconds: shift(word.startSeconds), endSeconds: shift(word.endSeconds) })),
  };
  const planned = planKineticCaptions([cue], { durationSeconds: totalSeconds, autoEmphasis: false });
  if (!planned.length) throw new Error("El gancho no tiene palabras que mostrar.");
  const keywordAt = shift(hook.words[hook.keywordIndex].startSeconds);
  const keywordWord = planned.reduce((best, word) => Math.abs(word.startSeconds - keywordAt) < Math.abs(best.startSeconds - keywordAt) ? word : best, planned[0]);
  const keywordStart = keywordWord.startSeconds;
  const keywordEnd = Math.min(totalSeconds, keywordStart + timing.hookWordSeconds);
  const keyword = { ...keywordWord, text: keywordWord.text.toLocaleUpperCase("es"), style: "enfasis" as const, endSeconds: keywordEnd, sizeScale: REACTION_LAYOUT.hookWordScale, holdGrow: REACTION_LAYOUT.hookWordGrow };
  // Una sola palabra a la vez: lo que se diga mientras la palabra gancho está en pantalla no se subtitula encima.
  const captions = [...planned.filter((word) => word !== keywordWord && (word.endSeconds <= keywordStart + 1e-6 || word.startSeconds >= keywordEnd)), keyword]
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const hidden = planned.filter((word) => word !== keywordWord && word.startSeconds > keywordStart && word.startSeconds < keywordEnd);
  if (hidden.length) warnings.push(`Mientras «${keyword.text}» está en pantalla no se muestran ${hidden.map((word) => `«${word.text}»`).join(", ")} (se oyen igual).`);
  return {
    hook, hookSeconds, playSeconds, totalSeconds,
    source: { start: sourceStart, end: sourceStart + playSeconds },
    bottom, bottomFreezeSeconds, captions,
    keyword: { text: keyword.text, startSeconds: keywordStart, endSeconds: keywordEnd },
    sfx: [{ atSeconds: keywordStart, kind: "emphasis" }],
    warnings,
  };
}

/** Duración que producen los tramos de abajo (para verificar que cuadra con el video final). */
export function bottomOutputSeconds(plan: Pick<ReactionPlan, "bottom" | "bottomFreezeSeconds">) {
  return plan.bottom.reduce((total, segment, index) => total + segment.end - segment.start - (index > 0 && segment.transition === "dissolve" ? REACTION_TIMING.loopCrossfadeSeconds : 0), 0) + plan.bottomFreezeSeconds;
}

export type PanelCrop = {
  /** Tamaño al que se escala la fuente (uniforme: nunca deforma). */
  scaleWidth: number;
  scaleHeight: number;
  /** Lado que fija la escala: el otro se calcula con la proporción real (-2 en FFmpeg). */
  fitBy: "width" | "height";
  cropX: number;
  cropY: number;
  panelWidth: number;
  panelHeight: number;
  /** >1 cuando la fuente se amplía (menos resolución de la que se muestra). */
  upscale: number;
  /** Cabeza dentro del panel (px) o null si no se detectó. */
  headInPanel: { left: number; top: number; right: number; bottom: number } | null;
  /** true si la cabeza cabe entera en el panel. */
  headFits: boolean;
  headSource: "rostro" | "respaldo";
};

export type PanelCropInput = {
  sourceWidth: number;
  sourceHeight: number;
  panelWidth: number;
  panelHeight: number;
  head: NormalizedBox | null;
  target: { x: number; y: number };
  /** Px del panel que la cabeza no debe ocupar arriba / abajo (texto, interfaz de la app). */
  clearTop?: number;
  clearBottom?: number;
};

const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
const clamp = (value: number, minimum: number, maximum: number) => Math.max(minimum, Math.min(maximum, value));

/**
 * Encuadre de una mitad: escala uniforme para llenar el panel y recorte que
 * pone la cabeza donde debe ir, sin cortarla y sin meterla bajo el texto.
 */
export function planPanelCrop(input: PanelCropInput): PanelCrop {
  const { sourceWidth, sourceHeight, panelWidth, panelHeight, head } = input;
  const fitBy = panelWidth / sourceWidth >= panelHeight / sourceHeight ? "width" : "height";
  const scale = fitBy === "width" ? panelWidth / sourceWidth : panelHeight / sourceHeight;
  const scaleWidth = fitBy === "width" ? panelWidth : even(sourceWidth * scale);
  const scaleHeight = fitBy === "height" ? panelHeight : even(sourceHeight * scale);
  const vertical = sourceHeight >= sourceWidth;
  // Sin rostro detectado (perfil, gorra, de espaldas): en un video vertical la cabeza suele ir en el tercio superior.
  const center = head ? { x: (head.x0 + head.x1) / 2, y: (head.y0 + head.y1) / 2 } : { x: .5, y: vertical ? .30 : .40 };
  let cropX = clamp(center.x * scaleWidth - input.target.x * panelWidth, 0, scaleWidth - panelWidth);
  let cropY = clamp(center.y * scaleHeight - input.target.y * panelHeight, 0, scaleHeight - panelHeight);
  let headInPanel: PanelCrop["headInPanel"] = null;
  let headFits = true;
  if (head) {
    const top = head.y0 * scaleHeight;
    const bottom = head.y1 * scaleHeight;
    const clearTop = input.clearTop ?? 0;
    const clearBottom = input.clearBottom ?? 0;
    // Primero, la cabeza fuera de las zonas reservadas; después, que nunca quede cortada.
    if (top - cropY < clearTop) cropY = top - clearTop;
    if (bottom - cropY > panelHeight - clearBottom) cropY = Math.min(cropY + bottom - cropY - (panelHeight - clearBottom), top - clearTop);
    if (top < cropY) cropY = top;
    if (bottom > cropY + panelHeight) cropY = Math.min(top, bottom - panelHeight);
    cropY = clamp(cropY, 0, scaleHeight - panelHeight);
    headInPanel = { left: head.x0 * scaleWidth - cropX, top: top - cropY, right: head.x1 * scaleWidth - cropX, bottom: bottom - cropY };
    headFits = headInPanel.top >= -1 && headInPanel.bottom <= panelHeight + 1 && headInPanel.left >= -1 && headInPanel.right <= panelWidth + 1;
  }
  cropX = Math.round(cropX);
  cropY = Math.round(cropY);
  return { scaleWidth, scaleHeight, fitBy, cropX, cropY, panelWidth, panelHeight, upscale: Number(scale.toFixed(3)), headInPanel, headFits, headSource: head ? "rostro" : "respaldo" };
}

/** Altura (px) de la línea divisoria en el video final. */
export function seamY(layout: { height: number; split: number } = REACTION_LAYOUT) {
  return even(layout.height * layout.split);
}
