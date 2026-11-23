/**
 * Skill independiente «Reacción en pantalla dividida» de Segmenta Studio.
 * Contrato y criterios de calidad: apps/studio-web/skills/reaccion-dividida/SKILL.md
 *
 *   planHook(palabras)        → dónde está el gancho en la toma de reacción y cuál es la palabra gancho
 *   planReaction(...)         → tiempos de cada mitad, subtítulos del gancho y acentos (puro)
 *   planPanelCrop(...)        → escala uniforme + recorte de cada mitad sin cortar la cabeza (puro)
 *   renderReaction(...)       → MP4 1080×1920 en una pasada de FFmpeg
 */
export { planHook, planReaction, planPanelCrop, bottomOutputSeconds, seamY, REACTION_LAYOUT, REACTION_TIMING } from "./plan";
export type { BottomSegment, HookOptions, HookPlan, PanelCrop, PanelCropInput, ReactionPlan, ReactionPlanInput, SpokenWord } from "./plan";
export { panelFilter, probeVideo, renderReaction } from "./render";
export type { ReactionRenderInput, VideoProbe } from "./render";
export { runReactionPipeline } from "./pipeline";
export type { ReactionPipelineInput } from "./pipeline";
