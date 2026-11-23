/**
 * Traer el video al que se reacciona desde un link (Instagram, YouTube, TikTok,
 * Facebook, X) con yt-dlp, el descargador abierto más mantenido.
 *
 * El usuario eligió la descarga automática sabiendo que las plataformas la
 * prohíben en sus términos y que reusar el video puede traer reclamos de
 * derechos (decisión del 2026-11-20). Si la plataforma bloquea la descarga,
 * el error lo dice en claro y la página ofrece subir el archivo.
 *
 * yt-dlp no viene en el servidor: se baja una sola vez por instancia desde su
 * release oficial de GitHub, versión fija y con su SHA-256 verificado antes de
 * ejecutarlo. Nunca se ejecuta un binario que no coincida.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const YTDLP_VERSION = "2026.10.26";
const YTDLP_ASSETS: Record<string, { name: string; sha256: string }> = {
  "linux-x64": { name: "yt-dlp_linux", sha256: "767ba9dce7052aa196f8b12652f433d76de128ba168966fa84b6394d5e6c6795" },
  "linux-arm64": { name: "yt-dlp_linux_aarch64", sha256: "e87e9533e89fe5889abaa21f5114dfe7756d6aa6219b83551add04d48b18e483" },
  "darwin-arm64": { name: "yt-dlp_macos", sha256: "0f922c15ccc0b83eefa1c8bc9104e434318c4bf16e408e1ee93b7745a6efe0aa" },
  "darwin-x64": { name: "yt-dlp_macos", sha256: "0f922c15ccc0b83eefa1c8bc9104e434318c4bf16e408e1ee93b7745a6efe0aa" },
};

export type VideoPlatform = "instagram" | "youtube" | "tiktok" | "facebook" | "x";

const PLATFORM_HOSTS: Array<[VideoPlatform, string[]]> = [
  ["instagram", ["instagram.com"]],
  ["youtube", ["youtube.com", "youtu.be"]],
  ["tiktok", ["tiktok.com"]],
  ["facebook", ["facebook.com", "fb.watch"]],
  ["x", ["x.com", "twitter.com"]],
];

export const PLATFORM_NAMES: Record<VideoPlatform, string> = { instagram: "Instagram", youtube: "YouTube", tiktok: "TikTok", facebook: "Facebook", x: "X" };

export class VideoImportError extends Error {
  constructor(message: string, readonly code: "link" | "blocked" | "login" | "private" | "too_long" | "unavailable" | "tool" | "failed", readonly status = 422) {
    super(message);
  }
}

/**
 * Acepta lo que la persona pega (a veces «Mira este reel https://…?igsh=…»),
 * se queda con el primer link y solo deja pasar plataformas conocidas: el
 * servidor nunca abre direcciones arbitrarias.
 */
export function parseVideoLink(raw: string): { url: string; platform: VideoPlatform } {
  const found = String(raw || "").match(/https?:\/\/[^\s<>"']+/i)?.[0] ?? String(raw || "").trim();
  let url: URL;
  try { url = new URL(/^https?:\/\//i.test(found) ? found : `https://${found}`); }
  catch { throw new VideoImportError("Pega el link completo del video (por ejemplo https://www.instagram.com/reel/…).", "link", 400); }
  if (url.username || url.password || (url.port && url.port !== "443")) throw new VideoImportError("Ese link no es válido.", "link", 400);
  url.protocol = "https:";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const platform = PLATFORM_HOSTS.find(([, hosts]) => hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`)))?.[0];
  if (!platform) throw new VideoImportError("Por ahora se puede traer video desde Instagram, YouTube, TikTok, Facebook o X.", "link", 400);
  // Parámetros de rastreo fuera; en YouTube se conservan los que identifican el video.
  const keep = platform === "youtube" ? ["v", "t"] : platform === "facebook" ? ["v", "story_fbid", "id", "fbid", "video_id"] : [];
  for (const key of [...url.searchParams.keys()]) if (!keep.includes(key)) url.searchParams.delete(key);
  url.hash = "";
  return { url: url.toString(), platform };
}

async function executable(path: string) {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}

let ytDlpReady: Promise<string> | null = null;

/** Ruta de yt-dlp: `YTDLP_PATH` si existe, si no la versión fija descargada y verificada. */
export function ensureYtDlp(fetchImpl: typeof fetch = fetch): Promise<string> {
  ytDlpReady ??= (async () => {
    const configured = process.env.YTDLP_PATH;
    if (configured && await executable(configured)) return configured;
    const asset = YTDLP_ASSETS[`${process.platform}-${process.arch}`];
    if (!asset) throw new VideoImportError("El descargador no está disponible en este servidor.", "tool", 503);
    const target = join(tmpdir(), `yt-dlp-${YTDLP_VERSION}-${asset.name}`);
    if (await executable(target)) return target;
    const response = await fetchImpl(`https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${asset.name}`, { redirect: "follow" });
    if (!response.ok) throw new VideoImportError("No se pudo preparar el descargador de videos. Intenta de nuevo en un minuto.", "tool", 503);
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== asset.sha256) throw new VideoImportError("El descargador no pasó la verificación de seguridad; no se ejecutó.", "tool", 503);
    const partial = `${target}.${randomUUID()}.part`;
    await writeFile(partial, bytes, { mode: 0o755 });
    await chmod(partial, 0o755);
    await rename(partial, target);
    return target;
  })();
  ytDlpReady.catch(() => { ytDlpReady = null; });
  return ytDlpReady;
}

/** Traduce lo que responde la plataforma a un mensaje claro y accionable. */
export function explainDownloadFailure(stderr: string, platform: VideoPlatform): VideoImportError {
  // Sin el prefijo «[extractor] id:» (un id con «404» o «private» no debe decidir el mensaje).
  const text = stderr.toLowerCase().replace(/\[[^\]]+\]\s+\S+:\s/g, "");
  const name = PLATFORM_NAMES[platform];
  const upload = "Descárgalo desde la app y súbelo con «Subir archivo».";
  if (/not a bot|sign in to confirm|confirm your age|http error 429|too many requests|rate-limit|rate limit/.test(text)) {
    return new VideoImportError(`${name} bloqueó la descarga desde el servidor (lo hace a veces con descargas automáticas). ${upload}`, "blocked");
  }
  if (/login required|log in|logged-in|cookies|use --cookies|authentication/.test(text)) {
    return new VideoImportError(`${name} pide iniciar sesión para ver ese video, así que no se puede traer solo. ${upload}`, "login");
  }
  if (/requested format is not available|no video formats|no space left|larger than max-filesize/.test(text)) {
    return new VideoImportError(`No pudimos traer ese video de ${name} en un formato que sirva. ${upload}`, "failed");
  }
  if (/private|members-only|video (is )?(unavailable|not available)|content is(n't| not) available|removed|deleted|does not exist|http error 404/.test(text)) {
    return new VideoImportError(`Ese video no está disponible públicamente en ${name} (privado, borrado o restringido).`, "private");
  }
  if (/does not pass filter|duration/.test(text) && /filter/.test(text)) {
    return new VideoImportError("Ese video es demasiado largo para una reacción (máximo 15 minutos de original).", "too_long");
  }
  if (/unsupported url/.test(text)) return new VideoImportError(`No reconocimos un video en ese link de ${name}. Copia el link desde «Compartir» → «Copiar enlace».`, "link", 400);
  return new VideoImportError(`No pudimos traer el video de ${name}. ${upload}`, "failed");
}

export type DownloadedVideo = {
  file: string;
  title: string;
  author: string;
  sourceUrl: string;
  platform: VideoPlatform;
  durationSeconds: number | null;
};

function run(command: string, args: string[], timeoutMs: number) {
  return new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTHONUNBUFFERED: "1" } });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (part: string) => { stdout = (stdout + part).slice(-200_000); });
    child.stderr.on("data", (part: string) => { stderr = (stderr + part).slice(-20_000); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
  });
}

/** Baja el video del link a `directory` (MP4 H.264 cuando la plataforma lo ofrece). */
export async function downloadVideoFromLink(input: { link: string; directory: string; ffmpegPath: string; timeoutMs?: number; maxSourceSeconds?: number }): Promise<DownloadedVideo> {
  const { url, platform } = parseVideoLink(input.link);
  const ytDlp = await ensureYtDlp();
  await mkdir(input.directory, { recursive: true });
  const args = [
    "--no-playlist", "--no-warnings", "--no-progress", "--no-mtime", "--no-cache-dir", "--ignore-config",
    "--socket-timeout", "20", "--retries", "2", "--fragment-retries", "2",
    // Mejor H.264 hasta 1080×1920 (se reproduce en cualquier navegador); si no hay, lo mejor disponible.
    "-f", "bv*[height<=1920][vcodec^=avc1]+ba[acodec^=mp4a]/b[vcodec^=avc1][height<=1920]/bv*[height<=1920]+ba/b[height<=1920]/b",
    "--merge-output-format", "mp4", "--ffmpeg-location", input.ffmpegPath,
    "--match-filter", `!is_live & duration <? ${Math.round(input.maxSourceSeconds ?? 900)}`,
    "--max-filesize", "150M",
    // Solo se guardan los primeros 3 min: no hace falta bajar más.
    "--download-sections", "*0-185",
    // YouTube exige un motor de JavaScript: el mismo Node que corre Studio.
    "--js-runtimes", `node:${process.execPath}`,
    "-o", join(input.directory, "original.%(ext)s"),
    "--print", "after_move:filepath",
    "--print", "after_move:%(.{title,uploader,channel,uploader_id,webpage_url,duration})j",
  ];
  if (process.env.YTDLP_COOKIES) {
    // Opcional: sesión (formato Netscape) para videos que exigen iniciar sesión.
    const cookies = join(input.directory, "cookies.txt");
    await writeFile(cookies, process.env.YTDLP_COOKIES, { mode: 0o600 });
    args.push("--cookies", cookies);
  }
  args.push(url);
  const result = await run(ytDlp, args, input.timeoutMs ?? 150_000);
  if (result.timedOut) throw new VideoImportError("La descarga tardó demasiado. Intenta de nuevo o sube el archivo.", "failed");
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const infoLine = [...lines].reverse().find((line) => line.startsWith("{"));
  const fileLine = [...lines].reverse().find((line) => !line.startsWith("{"));
  if (result.code !== 0 || !fileLine) throw explainDownloadFailure(result.stderr, platform);
  let file = fileLine;
  try { await stat(file); }
  catch {
    // Algunas versiones imprimen la ruta antes de unir video y audio: se toma el MP4 resultante.
    const candidates = (await readdir(input.directory)).filter((name) => name.startsWith("original.") && !name.endsWith(".part"));
    if (!candidates.length) throw explainDownloadFailure(result.stderr, platform);
    file = join(input.directory, candidates[0]);
  }
  let info: Record<string, unknown> = {};
  try { info = infoLine ? JSON.parse(infoLine) as Record<string, unknown> : {}; } catch { info = {}; }
  const author = String(info.uploader_id ? `@${String(info.uploader_id).replace(/^@/, "")}` : info.uploader || info.channel || "");
  return {
    file, platform,
    title: String(info.title || "").slice(0, 200),
    author: author.slice(0, 120),
    sourceUrl: String(info.webpage_url || url),
    durationSeconds: Number.isFinite(Number(info.duration)) ? Number(info.duration) : null,
  };
}

/** Carpeta temporal propia para una importación (se borra al terminar). */
export async function importDirectory() {
  const directory = join(tmpdir(), `segmenta-import-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  return { directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
