/**
 * Fuentes de video partidas en varios archivos.
 *
 * El almacenamiento (plan gratis) acepta hasta 50 MB por archivo, así que una
 * toma grande se sube en partes y FFmpeg la lee como un solo archivo con su
 * protocolo `concat:` (une los bytes y permite saltar en el tiempo). Leer por
 * HTTP dentro de `concat:` exige declarar los protocolos permitidos antes de `-i`.
 */
const CONCAT_WHITELIST = "concat,file,subfile,http,https,tcp,tls,crypto";

/** Una sola dirección para FFmpeg a partir de las partes en orden. */
export function joinMediaParts(urls: string[]) {
  if (!urls.length) throw new Error("El video no tiene partes.");
  if (urls.length === 1) return urls[0];
  if (urls.some((url) => url.includes("|") || !/^https:\/\//.test(url))) throw new Error("Una parte del video no tiene una dirección válida.");
  return `concat:${urls.join("|")}`;
}

/** Opciones que FFmpeg necesita justo antes de `-i` para leer esta fuente. */
export function ffmpegInputArgs(url: string): string[] {
  return url.startsWith("concat:") ? ["-protocol_whitelist", CONCAT_WHITELIST] : [];
}
