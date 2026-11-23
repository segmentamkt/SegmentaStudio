/**
 * Piezas comunes de las rutas de «Reacción»: carpetas por reacción dentro del
 * almacenamiento de cada cuenta y preparación del video traído desde un link.
 *
 * Cada reacción vive en `kiko-videos/<usuario>/reacciones/<id>/`:
 *   arriba.mp4 (video al que se reacciona) · reaccion.<ext> (tu toma) · final.mp4
 * Las políticas del bucket ya limitan cada carpeta a su dueño.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { MAX_RENDER_BYTES } from "./cloud-render-upload";
import { joinMediaParts } from "./ffmpeg-input";
import { VideoImportError } from "./reaction-import";
import { probeVideo } from "./skills/reaccion-dividida";

export const REACTION_ID_PATTERN = /^\d{8}-\d{6}-[a-f0-9]{8}$/;
/** Largo máximo del video de arriba que se guarda (la reacción final se limita aparte). */
export const MAX_SOURCE_SECONDS = 180;
/** Video final en la nube: lo que el servidor alcanza a editar dentro de su tiempo. */
export const MAX_REACTION_OUTPUT_SECONDS = 60;

/** Id ordenable por fecha: 20261120-213000-1a2b3c4d. */
export function newReactionId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

export function reactionFolder(userId: string, reactionId: string) {
  if (!REACTION_ID_PATTERN.test(reactionId)) throw new Error("La reacción no es válida.");
  return `${userId}/reacciones/${reactionId}`;
}

/** Un archivo de la reacción solo puede estar en la carpeta de esa reacción y de esa cuenta. */
export function assertReactionKey(userId: string, reactionId: string, key: string) {
  const folder = reactionFolder(userId, reactionId);
  if (!key.startsWith(`${folder}/`) || key.includes("..") || !/^[\w./-]+$/.test(key)) throw new Error("La ruta del video no corresponde a esta reacción.");
  return key;
}

/** Máximo de partes de 40 MB por video (480 MB). */
export const MAX_MEDIA_PARTS = 12;

/** Nombres de las partes de un video subido por trozos: `reaccion.mov.p00`, `.p01`… (una sola parte = el archivo tal cual). */
export function partKeys(key: string, parts: number | undefined) {
  const count = Math.floor(Number(parts ?? 1));
  if (!Number.isFinite(count) || count < 1 || count > MAX_MEDIA_PARTS) throw new Error("El número de partes del video no es válido.");
  return count === 1 ? [key] : Array.from({ length: count }, (_, index) => `${key}.p${String(index).padStart(2, "0")}`);
}

type StorageClient = {
  storage: { from(bucket: string): {
    createSignedUrls(paths: string[], expiresIn: number): Promise<{ data: Array<{ signedUrl?: string | null; error?: string | null }> | null; error: unknown }>;
    list(path: string, options?: Record<string, unknown>): Promise<{ data: Array<{ name: string }> | null; error: unknown }>;
    remove(paths: string[]): Promise<{ error: unknown }>;
  } };
};

/** Dirección que FFmpeg puede leer para un video de la reacción (una o varias partes). */
export async function signedMediaUrl(supabase: StorageClient, userId: string, reactionId: string, key: string, parts: number | undefined, expiresIn = 3600) {
  const keys = partKeys(assertReactionKey(userId, reactionId, key), parts);
  const signed = await supabase.storage.from("kiko-videos").createSignedUrls(keys, expiresIn);
  const urls = (signed.data ?? []).map((item) => item.signedUrl ?? "");
  if (signed.error || urls.length !== keys.length || urls.some((url) => !url)) throw new Error("No pudimos abrir uno de los videos de la reacción. Vuelve a subirlo.");
  return { url: joinMediaParts(urls), keys };
}

/**
 * Orden del almacenamiento (1 GB en el plan gratis): se guardan las 12
 * reacciones más recientes; de las anteriores a la actual solo queda el MP4
 * final. Es limpieza de cortesía: si falla, la reacción ya está entregada.
 */
export async function tidyReactionStorage(supabase: StorageClient, userId: string, currentReactionId: string, takeKeys: string[], keepKeys: string[] = []) {
  const bucket = supabase.storage.from("kiko-videos");
  const root = `${userId}/reacciones`;
  const keep = new Set([...keepKeys, `${root}/${currentReactionId}/final.mp4`]);
  const remove = new Set<string>(takeKeys);
  // En la reacción actual solo quedan el video de arriba que se usó y el MP4 final (fuera partes viejas de otra subida).
  for (const item of (await bucket.list(`${root}/${currentReactionId}`, { limit: 100 })).data ?? []) {
    const key = `${root}/${currentReactionId}/${item.name}`;
    if (!keep.has(key)) remove.add(key);
  }
  // Solo se tocan reacciones ANTERIORES a esta: una más nueva puede estar en curso en otra pestaña.
  const older = ((await bucket.list(root, { limit: 200 })).data ?? []).map((item) => item.name)
    .filter((name) => REACTION_ID_PATTERN.test(name) && name < currentReactionId).sort().reverse();
  for (const [index, folder] of older.entries()) {
    const files = ((await bucket.list(`${root}/${folder}`, { limit: 100 })).data ?? []).map((item) => item.name);
    // Se conservan los 11 MP4 finales anteriores (12 con el actual); lo demás se borra.
    for (const file of files) if (index >= 11 || file !== "final.mp4") remove.add(`${root}/${folder}/${file}`);
  }
  const keys = [...remove].filter((key) => !keep.has(key));
  for (let index = 0; index < keys.length; index += 100) await bucket.remove(keys.slice(index, index + 100));
  return keys.length;
}

function ffmpeg(command: string, args: string[], timeoutMs: number) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let diagnostic = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, Math.max(1000, timeoutMs));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (part: string) => { diagnostic = (diagnostic + part).slice(-4000); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new VideoImportError("El video tardó demasiado en prepararse. Usa uno más corto o súbelo con «Subir archivo».", "failed"));
      else if (code === 0) resolve();
      else reject(new Error(`No se pudo preparar el video: ${diagnostic.slice(-300)}`));
    });
  });
}

/**
 * Deja el video de arriba listo para Studio: MP4 H.264 + AAC que se ve en
 * cualquier navegador, de hasta 3 min y bajo el límite de 48 MB del
 * almacenamiento. Si ya cumple, no se toca (cero recompresión).
 */
export async function prepareSourceVideo(command: string, file: string, directory: string, timeoutMs = 200_000) {
  const probe = await probeVideo(command, file);
  const bytes = (await stat(file)).size;
  const playable = probe.videoCodec === "h264" && (!probe.hasAudio || probe.audioCodec === "aac") && /\.mp4$/i.test(file);
  if (playable && bytes <= MAX_RENDER_BYTES && probe.durationSeconds <= MAX_SOURCE_SECONDS + .5) {
    return { file, probe, transcoded: false, bytes };
  }
  const seconds = Math.min(probe.durationSeconds, MAX_SOURCE_SECONDS);
  // Bitrate que garantiza caber en 48 MB con la duración real.
  const kbps = Math.max(1200, Math.min(8000, Math.floor((44_000_000 * 8 / Math.max(1, seconds) - 160_000) / 1000)));
  const output = join(directory, "arriba.mp4");
  await ffmpeg(command, [
    "-y", "-hide_banner", "-nostdin", "-loglevel", "error", "-i", file, "-t", seconds.toFixed(3),
    "-map", "0:v:0", "-map", "0:a:0?", "-vf", "scale='min(1080,iw)':-2:flags=lanczos,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-maxrate", `${kbps}k`, "-bufsize", `${kbps * 2}k`,
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart", output,
  ], timeoutMs);
  return { file: output, probe: await probeVideo(command, output), transcoded: true, bytes: (await stat(output)).size };
}
