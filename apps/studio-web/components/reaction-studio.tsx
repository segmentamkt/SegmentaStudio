"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft, Camera, CheckCircle2, Download, ExternalLink, Flame, Link2, LoaderCircle,
  RotateCcw, Search, Sparkles, TrendingUp, TriangleAlert, UploadCloud, X,
} from "lucide-react";
import { Upload } from "tus-js-client";
import { createClient as createSupabaseClient } from "../lib/supabase/browser";
import { clearSpeechTranscriptionCache, transcribeTakeInBrowser } from "../lib/browser-transcription";

type TrendVideo = {
  id: string; title: string; channel: string; url: string; thumbnail: string | null;
  views: number | null; durationSeconds: number | null; viewsPerHour: number | null; trending: boolean;
};
type NicheLinks = { instagram: string; tiktok: string; youtube: string };
type TrendResult = { source: "youtube-api" | "youtube-busqueda"; videos: TrendVideo[]; links: NicheLinks; note?: string };
type SourceVideo = { objectKey: string; parts: number; url: string; title: string; author: string; platformName: string; sourceUrl: string | null; durationSeconds: number | null };
type FinishedReaction = {
  reactionId: string; url: string; durationSeconds: number; hook: string; keyword: string;
  hookSeconds: number; playSeconds: number; warnings: string[]; renderSeconds: number;
};
type SavedReaction = { reactionId: string; url: string; createdAt: string };
type Phase = "idle" | "subiendo" | "voz" | "editando" | "listo" | "error";

const ORANGE = "#FF7A00";
const REGIONS = [["CO", "Colombia"], ["MX", "México"], ["AR", "Argentina"], ["CL", "Chile"], ["PE", "Perú"], ["ES", "España"], ["US", "Estados Unidos"]] as const;
const PERIODS = [["dia", "Hoy"], ["semana", "Esta semana"], ["mes", "Este mes"]] as const;
const VIDEO_ACCEPT = "video/mp4,video/webm,video/quicktime,.mp4,.mov,.m4v,.webm";

/** Mismo formato que el servidor: 20261120-213000-1a2b3c4d (ordenable por fecha). */
function newReactionId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const random = Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${stamp}-${random}`;
}

function compact(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("es", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function seconds(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "";
  const total = Math.round(value);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function extensionFor(file: File) {
  const type = file.type || "";
  if (type.includes("quicktime") || /\.mov$/i.test(file.name)) return "mov";
  if (type.includes("webm") || /\.webm$/i.test(file.name)) return "webm";
  return "mp4";
}

function mimeFor(file: File) {
  const extension = extensionFor(file);
  return extension === "mov" ? "video/quicktime" : extension === "webm" ? "video/webm" : "video/mp4";
}

/** Duración real del archivo leída por el navegador. */
function readDuration(url: string) {
  return new Promise<number | null>((resolve) => {
    const video = document.createElement("video");
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.onloadedmetadata = null; video.onerror = null;
      video.removeAttribute("src"); video.load();
      resolve(value);
    };
    // Algunos navegadores nunca avisan con formatos que no saben abrir (HEVC): no se espera para siempre.
    const timer = window.setTimeout(() => finish(null), 12_000);
    video.preload = "metadata";
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = url;
  });
}

/** El almacenamiento acepta hasta 50 MB por archivo: lo más grande se sube en partes de 40 MB. */
const PART_BYTES = 40 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 12 * PART_BYTES;

function megabytes(bytes: number) { return `${(bytes / 1_048_576).toFixed(0)} MB`; }

function tooBigMessage(file: File) {
  return file.size > MAX_UPLOAD_BYTES
    ? `El archivo pesa ${megabytes(file.size)} y el máximo es ${megabytes(MAX_UPLOAD_BYTES)}. Grábalo en 1080p (no 4K) o más corto.`
    : "";
}

function uploadBlob(blob: Blob, objectKey: string, contentType: string, token: string, onProgress: (sent: number) => void) {
  const projectId = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split(".")[0];
  return new Promise<void>((resolve, reject) => {
    const upload = new Upload(blob, {
      endpoint: `https://${projectId}.storage.supabase.co/storage/v1/upload/resumable`,
      retryDelays: [0, 3000, 5000, 10000, 20000],
      headers: { authorization: `Bearer ${token}`, apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, "x-upsert": "true" },
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      storeFingerprintForResuming: false,
      chunkSize: 6 * 1024 * 1024,
      metadata: { bucketName: "kiko-videos", objectName: objectKey, contentType, cacheControl: "3600" },
      onError: (reason) => reject(new Error(/413|too large|Payload|exceeded/i.test(String(reason)) ? "El almacenamiento rechazó el archivo por tamaño. Grábalo en 1080p o más corto." : "No pudimos subir el video. Revisa tu conexión e inténtalo de nuevo.")),
      onProgress: (sent) => onProgress(sent),
      onSuccess: () => resolve(),
    });
    upload.start();
  });
}

/** Sube el video a la carpeta de la reacción; devuelve en cuántas partes quedó. */
async function uploadToStudio(file: File, objectKey: string, onProgress: (percent: number) => void) {
  const supabase = createSupabaseClient();
  const tooBig = tooBigMessage(file);
  if (tooBig) throw new Error(tooBig);
  const contentType = mimeFor(file);
  const parts = Math.max(1, Math.ceil(file.size / PART_BYTES));
  for (let index = 0; index < parts; index += 1) {
    const start = index * PART_BYTES;
    const blob = parts === 1 ? file : file.slice(start, Math.min(file.size, start + PART_BYTES), contentType);
    const key = parts === 1 ? objectKey : `${objectKey}.p${String(index).padStart(2, "0")}`;
    // Token fresco en cada parte: una subida larga no se queda con uno vencido.
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error("Tu sesión venció. Vuelve a iniciar sesión.");
    await uploadBlob(blob, key, contentType, session.access_token, (sent) => onProgress(Math.round((start + sent) / file.size * 100)));
  }
  return parts;
}

async function currentUserId() {
  const { data: { session } } = await createSupabaseClient().auth.getSession();
  if (!session) throw new Error("Tu sesión venció. Vuelve a iniciar sesión.");
  return session.user.id as string;
}

export function ReactionStudio() {
  const [reactionId, setReactionId] = useState(newReactionId);
  const [mode, setMode] = useState<"tendencias" | "link" | "archivo">("tendencias");
  const [query, setQuery] = useState("");
  const [region, setRegion] = useState("CO");
  const [period, setPeriod] = useState<"dia" | "semana" | "mes">("semana");
  const [trends, setTrends] = useState<TrendResult | null>(null);
  const [trendLinks, setTrendLinks] = useState<NicheLinks | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [link, setLink] = useState("");
  const [importing, setImporting] = useState("");
  const [importError, setImportError] = useState("");
  const [source, setSource] = useState<SourceVideo | null>(null);
  const [sourceUploading, setSourceUploading] = useState(0);
  const [reactionFile, setReactionFile] = useState<File | null>(null);
  const [reactionPreview, setReactionPreview] = useState("");
  const [reactionSeconds, setReactionSeconds] = useState<number | null>(null);
  const [keyword, setKeyword] = useState("");
  const [hookText, setHookText] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");
  const [finished, setFinished] = useState<FinishedReaction | null>(null);
  const [saved, setSaved] = useState<SavedReaction[]>([]);
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const sourceInput = useRef<HTMLInputElement>(null);
  const busy = phase === "subiendo" || phase === "voz" || phase === "editando";
  // Una reacción ya terminada no se pisa: si cambias el video de arriba después, empieza otra.
  const renderedIds = useRef(new Set<string>());
  const freshIdIfRendered = (id: string) => {
    if (!renderedIds.current.has(id)) return id;
    const next = newReactionId();
    setReactionId(next);
    return next;
  };

  const loadSaved = useCallback(() => {
    fetch("/api/reaccion/lista", { cache: "no-store" })
      .then(async (response) => response.ok ? await response.json() as { reactions?: SavedReaction[] } : { reactions: [] })
      .then((data) => setSaved(data.reactions ?? [])).catch(() => undefined);
  }, []);
  useEffect(() => { loadSaved(); }, [loadSaved]);
  useEffect(() => () => { if (reactionPreview) URL.revokeObjectURL(reactionPreview); }, [reactionPreview]);

  const search = async () => {
    setSearching(true); setSearchError("");
    try {
      const params = new URLSearchParams({ q: query, region, periodo: period });
      const response = await fetch(`/api/reaccion/tendencias?${params}`, { cache: "no-store" });
      const data = await response.json().catch(() => ({})) as TrendResult & { error?: string; links?: NicheLinks };
      if (data.links) setTrendLinks(data.links);
      if (!response.ok) throw new Error(data.error || "No pudimos buscar tendencias.");
      setTrends(data);
    } catch (reason) {
      setSearchError(reason instanceof Error ? reason.message : "No pudimos buscar tendencias.");
    } finally { setSearching(false); }
  };

  const importFromLink = async (url: string) => {
    setImporting(url); setImportError("");
    try {
      const id = freshIdIfRendered(reactionId);
      const response = await fetch("/api/reaccion/importar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, reactionId: id }) });
      const data = await response.json().catch(() => ({})) as SourceVideo & { error?: string; reactionId?: string; notes?: string[] };
      if (!response.ok || !data.objectKey) throw new Error(data.error || "No pudimos traer el video. Súbelo con «Subir archivo».");
      if (data.reactionId && data.reactionId !== id) setReactionId(data.reactionId);
      setSource({ objectKey: data.objectKey, parts: 1, url: data.url, title: data.title, author: data.author, platformName: data.platformName, sourceUrl: data.sourceUrl, durationSeconds: data.durationSeconds });
      setFinished(null);
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : "No pudimos traer el video.");
    } finally { setImporting(""); }
  };

  const uploadSource = async (file: File | undefined) => {
    if (!file) return;
    setImportError(""); setSourceUploading(1);
    try {
      const userId = await currentUserId();
      const objectKey = `${userId}/reacciones/${freshIdIfRendered(reactionId)}/arriba.${extensionFor(file)}`;
      const parts = await uploadToStudio(file, objectKey, (percent) => setSourceUploading(Math.max(1, percent)));
      const url = URL.createObjectURL(file);
      setSource({ objectKey, parts, url, title: file.name, author: "", platformName: "Tu archivo", sourceUrl: null, durationSeconds: await readDuration(url) });
      setFinished(null);
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : "No pudimos subir el video.");
    } finally { setSourceUploading(0); }
  };

  const pickReaction = async (file: File | undefined) => {
    if (!file) return;
    const tooBig = tooBigMessage(file);
    if (tooBig) { setError(tooBig); return; }
    if (reactionPreview) URL.revokeObjectURL(reactionPreview);
    const url = URL.createObjectURL(file);
    clearSpeechTranscriptionCache(); // otra toma: no se reutilizan palabras reconocidas de la anterior
    setReactionFile(file); setReactionPreview(url); setReactionSeconds(await readDuration(url)); setFinished(null); setError("");
  };

  const generate = async () => {
    if (!source || !reactionFile) return;
    setError(""); setFinished(null); setPhase("subiendo"); setProgress(0); setStage("Subiendo tu reacción");
    try {
      const userId = await currentUserId();
      const reactionKey = `${userId}/reacciones/${reactionId}/reaccion.${extensionFor(reactionFile)}`;
      const reactionParts = await uploadToStudio(reactionFile, reactionKey, (percent) => setProgress(Math.round(percent * .25)));
      setPhase("voz"); setStage("Reconociendo tu voz (en este dispositivo)");
      const duration = reactionSeconds ?? 60;
      const transcription = await transcribeTakeInBrowser({
        takeId: reactionKey, durationSeconds: duration, maxWords: 4,
        audioUrl: (window) => `/api/reaccion/audio?${new URLSearchParams({ reaccion: reactionId, key: reactionKey, partes: String(reactionParts), startSeconds: String(window.startSeconds), endSeconds: String(window.endSeconds), durationMs: String(Math.round(duration * 1000)) })}`,
        onProgress: (text, percent) => { setStage(text); if (percent !== undefined) setProgress(25 + Math.round(percent * .15)); },
      }).catch((reason: unknown) => {
        throw new Error(reason instanceof Error && /No reconocimos voz/.test(reason.message) ? "No se oyó tu frase al inicio de la toma. Di el gancho en voz alta y vuelve a intentarlo." : reason instanceof Error ? reason.message : "No pudimos reconocer tu voz.");
      });
      const words = (transcription.words ?? []).map((word) => ({ text: word.text, startSeconds: word.startInSeconds, endSeconds: word.endInSeconds }));
      setPhase("editando"); setStage("Editando la pantalla dividida"); setProgress(40);
      const response = await fetch("/api/reaccion/render", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: JSON.stringify({ reactionId, sourceKey: source.objectKey, sourceParts: source.parts, reactionKey, reactionParts, words, keyword: keyword.trim() || undefined, hookText: hookText.trim() || undefined }),
      });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error || "No pudimos empezar la edición.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let result: FinishedReaction | null = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as { type: string; progress?: number; stage?: string; reaction?: FinishedReaction; error?: string };
          if (event.type === "progress") { setProgress(40 + Math.round((event.progress ?? 0) * .6)); if (event.stage) setStage(event.stage); }
          if (event.type === "error") throw new Error(event.error || "La edición se detuvo.");
          if (event.type === "done" && event.reaction) result = event.reaction;
        }
      }
      if (!result) throw new Error("La conexión se cortó antes de terminar. Vuelve a intentarlo.");
      renderedIds.current.add(reactionId);
      setFinished(result); setPhase("listo"); setProgress(100); setStage("Reacción lista");
      loadSaved();
    } catch (reason) {
      setPhase("error"); setError(reason instanceof Error ? reason.message : "No pudimos editar la reacción.");
    }
  };

  const startOver = () => {
    if (reactionPreview) URL.revokeObjectURL(reactionPreview);
    setReactionId(newReactionId()); setSource(null); setReactionFile(null); setReactionPreview(""); setReactionSeconds(null);
    setKeyword(""); setHookText(""); setPhase("idle"); setProgress(0); setStage(""); setError(""); setFinished(null); setImportError("");
  };

  const previewWord = useMemo(() => (keyword.trim() || hookText.trim().split(/\s+/).pop() || "BRUTAL").toLocaleUpperCase("es"), [keyword, hookText]);

  return (
    <main className="min-h-screen bg-[#070910] pb-24 text-white">
      <header className="sticky top-0 z-40 border-b border-white/8 bg-[#070910]/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3 sm:px-7">
          <Link href="/" className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-white/10 bg-white/5 text-zinc-300" aria-label="Volver a Studio"><ArrowLeft size={17} /></Link>
          <div className="min-w-0">
            <p className="text-sm font-semibold sm:text-base">Reacción · pantalla dividida</p>
            <p className="text-[9px] uppercase tracking-[.22em] text-zinc-500">Segmenta Studio</p>
          </div>
          {(source || reactionFile || finished) && <button type="button" onClick={startOver} disabled={busy || Boolean(importing) || sourceUploading > 0} className="ml-auto flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-zinc-300 disabled:opacity-40"><RotateCcw size={14} />Empezar otra</button>}
        </div>
      </header>

      <div className="mx-auto grid max-w-6xl gap-5 px-4 pt-5 sm:px-7 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-5">
          {/* 1 · Video de arriba */}
          <section className="rounded-3xl border border-white/8 bg-white/[.025] p-4 sm:p-6">
            <StepTitle number={1} title="El video al que reaccionas" detail="Va arriba. Búscalo en tendencia, pega su link o súbelo." done={Boolean(source)} />
            {source ? (
              <div className="mt-4 flex flex-col gap-4 sm:flex-row">
                <video src={source.url} controls playsInline className="aspect-[9/16] w-full max-w-[220px] rounded-2xl bg-black object-cover" />
                <div className="min-w-0 flex-1 text-sm">
                  <p className="font-medium">{source.title || "Video listo"}</p>
                  <p className="mt-1 text-xs text-zinc-400">{[source.platformName, source.author, seconds(source.durationSeconds)].filter(Boolean).join(" · ")}</p>
                  {source.author && <p className="mt-3 rounded-xl border border-amber-300/15 bg-amber-300/5 p-3 text-xs leading-5 text-amber-100">Da crédito a <b>{source.author}</b> en tu publicación. Reusar videos ajenos puede traer reclamos de derechos.</p>}
                  <button type="button" disabled={busy} onClick={() => { setSource(null); setFinished(null); }} className="mt-3 rounded-xl border border-white/10 px-3 py-2 text-xs text-zinc-300 disabled:opacity-40">Cambiar video</button>
                </div>
              </div>
            ) : (
              <>
                <div className="mt-4 flex gap-1 rounded-2xl border border-white/8 bg-black/20 p-1" role="tablist">
                  {([["tendencias", "Tendencias", TrendingUp], ["link", "Pegar link", Link2], ["archivo", "Subir archivo", UploadCloud]] as const).map(([id, label, Icon]) => (
                    <button key={id} role="tab" aria-selected={mode === id} type="button" onClick={() => setMode(id)} className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-1.5 py-2.5 text-[11px] sm:text-xs ${mode === id ? "bg-white text-black font-semibold" : "text-zinc-400"}`}><Icon size={14} />{label}</button>
                  ))}
                </div>

                {mode === "tendencias" && (
                  <div className="mt-4">
                    <form className="flex flex-col gap-2 sm:flex-row" onSubmit={(event) => { event.preventDefault(); void search(); }}>
                      <label className="relative flex-1">
                        <span className="sr-only">Nicho</span>
                        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
                        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tu nicho: marketing, fitness, finanzas…" className="w-full rounded-xl border border-white/10 bg-white/5 py-3 pl-9 pr-3 text-sm outline-none focus:border-white/30" />
                      </label>
                      <div className="flex min-w-0 gap-2">
                        <select aria-label="País" value={region} onChange={(event) => setRegion(event.target.value)} className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/5 px-2 py-3 text-xs sm:flex-none">{REGIONS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
                        <select aria-label="Periodo" value={period} onChange={(event) => setPeriod(event.target.value as typeof period)} className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/5 px-2 py-3 text-xs sm:flex-none">{PERIODS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
                        <button type="submit" disabled={searching} className="flex shrink-0 items-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-black disabled:opacity-50" style={{ background: ORANGE }}>{searching ? <LoaderCircle size={15} className="animate-spin" /> : <Flame size={15} />}Buscar</button>
                      </div>
                    </form>
                    {searchError && <p className="mt-3 text-xs text-red-300">{searchError}</p>}
                    {trendLinks && (
                      <p className="mt-3 flex flex-wrap items-center gap-2 text-xs text-zinc-400">Busca también en:
                        {([["Instagram", trendLinks.instagram], ["TikTok", trendLinks.tiktok], ["YouTube", trendLinks.youtube]] as const).map(([name, href]) => (
                          <a key={name} href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-full border border-white/10 px-2.5 py-1 text-zinc-200">{name}<ExternalLink size={11} /></a>
                        ))}
                        <span className="text-zinc-500">→ copia el link del video y pégalo en «Pegar link».</span>
                      </p>
                    )}
                    {trends?.note && <p className="mt-2 text-[11px] text-zinc-500">{trends.note}</p>}
                    {trends && !trends.videos.length && <p className="mt-4 text-sm text-zinc-400">No encontramos videos cortos de ese nicho en el periodo. Prueba otra palabra o «Este mes».</p>}
                    {trends && trends.videos.length > 0 && (
                      <ul className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
                        {trends.videos.slice(0, 18).map((video) => (
                          <li key={video.id} className="overflow-hidden rounded-2xl border border-white/8 bg-black/30">
                            <a href={video.url} target="_blank" rel="noreferrer" className="relative block aspect-video bg-zinc-900">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              {video.thumbnail && <img src={video.thumbnail} alt="" className="h-full w-full object-cover" loading="lazy" referrerPolicy="no-referrer" />}
                              {video.trending && <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold text-black" style={{ background: ORANGE }}><Flame size={10} />En tendencia</span>}
                              {video.durationSeconds !== null && <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 text-[10px]">{seconds(video.durationSeconds)}</span>}
                            </a>
                            <div className="p-2.5">
                              <p className="line-clamp-2 text-xs font-medium leading-4">{video.title}</p>
                              <p className="mt-1 truncate text-[10px] text-zinc-500">{video.channel}</p>
                              <p className="mt-1 text-[10px] text-zinc-400">{compact(video.views)} vistas{video.viewsPerHour !== null ? ` · ${compact(video.viewsPerHour)}/h` : ""}</p>
                              <button type="button" disabled={Boolean(importing)} onClick={() => void importFromLink(video.url)} className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg bg-white px-2 py-2 text-[11px] font-semibold text-black disabled:opacity-50">
                                {importing === video.url ? <><LoaderCircle size={12} className="animate-spin" />Trayendo…</> : "Reaccionar a este"}
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {mode === "link" && (
                  <form className="mt-4 flex flex-col gap-2 sm:flex-row" onSubmit={(event) => { event.preventDefault(); if (link.trim()) void importFromLink(link.trim()); }}>
                    <input value={link} onChange={(event) => setLink(event.target.value)} inputMode="url" placeholder="Pega el link de Instagram, YouTube, TikTok…" className="flex-1 rounded-xl border border-white/10 bg-white/5 px-3 py-3 text-sm outline-none focus:border-white/30" />
                    <button type="submit" disabled={!link.trim() || Boolean(importing)} className="flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-black disabled:opacity-50" style={{ background: ORANGE }}>{importing ? <><LoaderCircle size={15} className="animate-spin" />Trayendo el video…</> : "Traer video"}</button>
                  </form>
                )}

                {mode === "archivo" && (
                  <div className="mt-4">
                    <input ref={sourceInput} type="file" accept={VIDEO_ACCEPT} className="hidden" onChange={(event) => { void uploadSource(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
                    <button type="button" disabled={sourceUploading > 0} onClick={() => sourceInput.current?.click()} className="flex w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-white/15 bg-black/20 px-4 py-8 text-sm text-zinc-300 disabled:opacity-60">
                      {sourceUploading ? <><LoaderCircle size={16} className="animate-spin" />Subiendo… {sourceUploading}%</> : <><UploadCloud size={18} />Elegir el video de tu teléfono o computador</>}
                    </button>
                  </div>
                )}

                {importing && <p className="mt-3 text-xs text-zinc-400">Descargando y preparando el video. Puede tardar hasta un minuto.</p>}
                {importError && (
                  <div className="mt-3 rounded-xl border border-red-400/20 bg-red-400/8 p-3 text-xs leading-5 text-red-100">
                    {importError}
                    {mode !== "archivo" && <button type="button" onClick={() => setMode("archivo")} className="ml-2 underline">Subir archivo</button>}
                  </div>
                )}
              </>
            )}
          </section>

          {/* 2 · Tu reacción */}
          <section className="rounded-3xl border border-white/8 bg-white/[.025] p-4 sm:p-6">
            <StepTitle number={2} title="Tu reacción" detail="Va abajo. Graba vertical, di tu frase corta y quédate mirando el video en silencio." done={Boolean(reactionFile)} />
            <ul className="mt-3 space-y-1 text-xs text-zinc-400">
              <li>• Di el gancho en 1–3 segundos: «Este video está <b style={{ color: ORANGE }}>brutal</b>».</li>
              <li>• Después quédate mirando, sin hablar, lo que dure el video (si tu toma es más corta, se repite la parte en silencio).</li>
              <li>• Graba en 1080p, no en 4K. Por ahora la reacción final dura hasta 60 segundos.</li>
            </ul>
            <input ref={cameraInput} type="file" accept="video/*" capture="user" className="hidden" onChange={(event) => { void pickReaction(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
            <input ref={galleryInput} type="file" accept={VIDEO_ACCEPT} className="hidden" onChange={(event) => { void pickReaction(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
            <div className="mt-4 flex flex-col gap-4 sm:flex-row">
              {reactionPreview && <video src={reactionPreview} controls playsInline className="aspect-[9/16] w-full max-w-[220px] rounded-2xl bg-black object-cover" />}
              <div className="flex flex-1 flex-col gap-2">
                <button type="button" disabled={busy} onClick={() => cameraInput.current?.click()} className="flex items-center justify-center gap-2 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black disabled:opacity-40"><Camera size={16} />{reactionFile ? "Grabar otra vez" : "Grabar mi reacción"}</button>
                <button type="button" disabled={busy} onClick={() => galleryInput.current?.click()} className="flex items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-zinc-200 disabled:opacity-40"><UploadCloud size={16} />Subir desde la galería</button>
                {reactionFile && <p className="text-[11px] text-zinc-500">{reactionFile.name} · {seconds(reactionSeconds)} · {(reactionFile.size / 1_048_576).toFixed(1)} MB</p>}
                <details className="mt-1 rounded-xl border border-white/8 bg-black/20 p-3 text-xs text-zinc-400">
                  <summary className="cursor-pointer text-zinc-300">Ajustes del gancho (opcional)</summary>
                  <label className="mt-3 block">Palabra que se queda grande
                    <input value={keyword} onChange={(event) => setKeyword(event.target.value)} maxLength={40} placeholder="Automática: la última palabra con sentido" className="mt-1 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white outline-none" />
                  </label>
                  <label className="mt-3 block">Tu frase exacta
                    <input value={hookText} onChange={(event) => setHookText(event.target.value)} maxLength={160} placeholder="Ej.: Este video está brutal" className="mt-1 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white outline-none" />
                  </label>
                  <p className="mt-2 text-[11px] text-zinc-500">Solo sirve para encontrar mejor tu frase; el texto en pantalla sale siempre de lo que dices.</p>
                </details>
              </div>
            </div>
          </section>

          {/* 3 · Generar */}
          <section className="rounded-3xl border border-white/8 bg-white/[.025] p-4 sm:p-6">
            <StepTitle number={3} title="Generar la edición" detail="Arriba el video, abajo tú, tu palabra gancho 2 s sobre la línea naranja." done={phase === "listo"} />
            {!finished && (
              <button type="button" disabled={!source || !reactionFile || busy} onClick={() => void generate()} className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl px-5 py-4 text-sm font-bold text-black disabled:cursor-not-allowed disabled:opacity-40" style={{ background: ORANGE }}>
                {busy ? <><LoaderCircle size={17} className="animate-spin" />{stage || "Trabajando…"}</> : <><Sparkles size={17} />Generar mi reacción</>}
              </button>
            )}
            {busy && (
              <div className="mt-3">
                <div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full transition-all" style={{ width: `${progress}%`, background: ORANGE }} /></div>
                <p className="mt-2 text-[11px] text-zinc-500">{progress}% · No cierres esta página. Una reacción de 30 s tarda 1–3 minutos.</p>
              </div>
            )}
            {!source || !reactionFile ? <p className="mt-2 text-[11px] text-zinc-500">{!source ? "Falta el video de arriba." : "Falta tu reacción."}</p> : null}
            {error && <div className="mt-3 flex items-start gap-2 rounded-xl border border-red-400/20 bg-red-400/8 p-3 text-xs leading-5 text-red-100"><TriangleAlert size={15} className="mt-0.5 shrink-0" /><span>{error}</span><button type="button" onClick={() => setError("")} className="ml-auto" aria-label="Cerrar"><X size={14} /></button></div>}
            {finished && (
              <div className="mt-4 flex flex-col gap-4 sm:flex-row">
                <video src={finished.url} controls playsInline autoPlay className="aspect-[9/16] w-full max-w-[280px] rounded-2xl bg-black" />
                <div className="min-w-0 flex-1 text-sm">
                  <p className="flex items-center gap-2 font-semibold text-emerald-300"><CheckCircle2 size={17} />Reacción lista</p>
                  <dl className="mt-3 space-y-1 text-xs text-zinc-400">
                    <div>Gancho: <span className="text-zinc-200">«{finished.hook}»</span> ({finished.hookSeconds.toFixed(1)} s)</div>
                    <div>Palabra gancho: <b style={{ color: ORANGE }}>{finished.keyword}</b> · 2 s en pantalla</div>
                    <div>Duración: {seconds(finished.durationSeconds)} · editada en {Math.round(finished.renderSeconds)} s</div>
                  </dl>
                  {finished.warnings.length > 0 && <ul className="mt-3 space-y-1 rounded-xl border border-amber-300/15 bg-amber-300/5 p-3 text-[11px] leading-5 text-amber-100">{finished.warnings.map((warning) => <li key={warning}>• {warning}</li>)}</ul>}
                  <div className="mt-4 flex flex-wrap gap-2">
                    <a href={`${finished.url}&download=${encodeURIComponent(`reaccion-${finished.reactionId}.mp4`)}`} className="flex items-center gap-2 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black"><Download size={16} />Descargar MP4</a>
                    <button type="button" onClick={() => { setFinished(null); setPhase("idle"); }} className="rounded-xl border border-white/10 px-4 py-3 text-sm text-zinc-200">Ajustar y repetir</button>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>

        <aside className="space-y-5 lg:sticky lg:top-24 lg:self-start">
          <section className="rounded-3xl border border-white/8 bg-white/[.025] p-4">
            <p className="text-[9px] font-bold uppercase tracking-[.2em] text-zinc-500">Así quedará</p>
            <div className="mx-auto mt-3 aspect-[9/16] w-full max-w-[220px] overflow-hidden rounded-[22px] border border-white/10 bg-black">
              <div className="relative h-1/2 bg-zinc-900">
                {source && <video src={source.url} muted playsInline className="h-full w-full object-cover" />}
                {!source && <span className="absolute inset-0 grid place-items-center text-[10px] text-zinc-600">Video de arriba</span>}
              </div>
              <div className="relative z-10 h-[3px]" style={{ background: ORANGE }}>
                <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap text-[22px] font-black italic leading-none" style={{ color: ORANGE, textShadow: `0 0 12px ${ORANGE}99, 0 2px 6px #000` }}>{previewWord}</span>
              </div>
              <div className="relative h-[calc(50%-3px)] bg-zinc-900">
                {reactionPreview && <video src={reactionPreview} muted playsInline className="h-full w-full object-cover" />}
                {!reactionPreview && <span className="absolute inset-0 grid place-items-center text-[10px] text-zinc-600">Tú</span>}
              </div>
            </div>
            <p className="mt-3 text-[11px] leading-5 text-zinc-500">Durante tu frase, arriba queda el primer cuadro quieto. Luego arranca con su sonido y tú quedas abajo mirando.</p>
          </section>
          {saved.length > 0 && (
            <section className="rounded-3xl border border-white/8 bg-white/[.025] p-4">
              <p className="text-[9px] font-bold uppercase tracking-[.2em] text-zinc-500">Tus reacciones</p>
              <ul className="mt-3 grid grid-cols-3 gap-2">
                {saved.map((item) => (
                  <li key={item.reactionId}>
                    <a href={item.url} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-xl border border-white/8 bg-black">
                      <video src={`${item.url}#t=1.5`} muted playsInline preload="metadata" className="aspect-[9/16] w-full object-cover" />
                    </a>
                    <p className="mt-1 text-center text-[9px] text-zinc-500">{new Date(item.createdAt).toLocaleDateString("es", { day: "numeric", month: "short" })}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>
    </main>
  );
}

function StepTitle({ number, title, detail, done }: { number: number; title: string; detail: string; done: boolean }) {
  return (
    <div className="flex items-start gap-3">
      <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-bold ${done ? "bg-emerald-400 text-black" : "bg-white/10 text-white"}`}>{done ? <CheckCircle2 size={16} /> : number}</span>
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="mt-0.5 text-xs text-zinc-400">{detail}</p>
      </div>
    </div>
  );
}
