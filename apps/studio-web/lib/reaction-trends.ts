/**
 * Buscar videos en tendencia dentro de un nicho para reaccionar.
 *
 * - Con `YOUTUBE_API_KEY` (gratis en Google Cloud): API oficial de YouTube. Se
 *   buscan videos cortos del periodo, se piden sus estadísticas y se mide la
 *   «velocidad» (vistas por hora desde que se publicó): eso es estar en tendencia.
 * - Sin clave: la búsqueda pública de YouTube (filtro «esta semana / este mes,
 *   menos de 4 min») con yt-dlp, ordenada por vistas. Sin fecha exacta no hay velocidad.
 * - Instagram y TikTok no ofrecen tendencias a terceros: se dan enlaces directos a su
 *   búsqueda del nicho; de ahí se copia el link y Studio lo trae.
 */
import { spawn } from "node:child_process";
import { ensureYtDlp } from "./reaction-import";

export type TrendPeriod = "dia" | "semana" | "mes";

export type TrendVideo = {
  id: string;
  platform: "youtube";
  title: string;
  channel: string;
  url: string;
  thumbnail: string | null;
  views: number | null;
  durationSeconds: number | null;
  publishedAt: string | null;
  /** Vistas por hora desde la publicación (null si no se conoce la fecha). */
  viewsPerHour: number | null;
  /** Marcado cuando va claramente más rápido que el resto del nicho. */
  trending: boolean;
};

export type TrendSearch = { source: "youtube-api" | "youtube-busqueda"; period: TrendPeriod; videos: TrendVideo[]; links: NicheLinks; note?: string };
export type NicheLinks = { instagram: string; tiktok: string; youtube: string };

const PERIOD_HOURS: Record<TrendPeriod, number> = { dia: 24, semana: 24 * 7, mes: 24 * 30 };
/** Filtros de la búsqueda de YouTube: fecha de subida + menos de 4 minutos. */
const PERIOD_FILTER: Record<TrendPeriod, string> = { dia: "EgQIAhgB", semana: "EgQIAxgB", mes: "EgQIBBgB" };

export function nicheLinks(query: string): NicheLinks {
  const q = encodeURIComponent(query.trim());
  const tag = encodeURIComponent(nicheHashtag(query));
  return {
    instagram: tag ? `https://www.instagram.com/explore/tags/${tag}/` : "https://www.instagram.com/reels/",
    tiktok: q ? `https://www.tiktok.com/search/video?q=${q}` : "https://www.tiktok.com/explore",
    youtube: `https://www.youtube.com/results?search_query=${q}${q ? "+" : ""}%23shorts&sp=${PERIOD_FILTER.semana}`,
  };
}

export function parseIsoDuration(value: string | undefined): number | null {
  const match = String(value || "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return Number(days || 0) * 86400 + Number(hours || 0) * 3600 + Number(minutes || 0) * 60 + Number(seconds || 0);
}

/**
 * Ordena por velocidad (o por vistas si no hay fecha) y marca «en tendencia»
 * lo que va al menos al doble de la mediana del nicho y supera un mínimo absoluto.
 */
export function rankTrends(videos: TrendVideo[], now = Date.now()): TrendVideo[] {
  const withSpeed = videos.map((video) => {
    if (video.publishedAt && video.views !== null) {
      const hours = Math.max(1, (now - Date.parse(video.publishedAt)) / 3_600_000);
      return { ...video, viewsPerHour: Math.round(video.views / hours) };
    }
    return { ...video, viewsPerHour: null };
  });
  const speeds = withSpeed.map((video) => video.viewsPerHour ?? 0).filter((speed) => speed > 0).sort((a, b) => a - b);
  const medianSpeed = speeds.length ? speeds[Math.floor(speeds.length / 2)] : 0;
  return withSpeed
    .map((video) => ({
      ...video,
      trending: video.viewsPerHour !== null
        ? video.viewsPerHour >= Math.max(50, medianSpeed * 2)
        : false, // sin fecha no se puede medir velocidad: no se promete «en tendencia»
    }))
    .sort((a, b) => (b.viewsPerHour ?? -1) - (a.viewsPerHour ?? -1) || (b.views ?? 0) - (a.views ?? 0));
}

type ApiSearchItem = { id?: { videoId?: string } };
type ApiVideo = {
  id: string;
  snippet?: { title?: string; channelTitle?: string; publishedAt?: string; thumbnails?: Record<string, { url?: string }> };
  statistics?: { viewCount?: string };
  contentDetails?: { duration?: string };
};

/** API oficial de YouTube Data v3 (100 unidades por búsqueda; la cuota gratis es 10 000 al día). */
export async function searchYouTubeApi(input: { query: string; region: string; period: TrendPeriod; apiKey: string; fetchImpl?: typeof fetch; now?: number }): Promise<TrendVideo[]> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now();
  const base = "https://www.googleapis.com/youtube/v3";
  let ids: string[];
  if (input.query.trim()) {
    const search = new URLSearchParams({
      part: "snippet", type: "video", q: input.query.trim(), order: "viewCount", videoDuration: "short", maxResults: "25",
      publishedAfter: new Date(now - PERIOD_HOURS[input.period] * 3_600_000).toISOString(),
      regionCode: input.region, relevanceLanguage: "es", safeSearch: "moderate", key: input.apiKey,
    });
    const response = await fetchImpl(`${base}/search?${search}`);
    if (!response.ok) throw new Error(await apiError(response));
    ids = ((await response.json()) as { items?: ApiSearchItem[] }).items?.map((item) => item.id?.videoId ?? "").filter(Boolean) ?? [];
  } else {
    // Sin nicho: lo más popular del país en este momento.
    const popular = new URLSearchParams({ part: "id", chart: "mostPopular", regionCode: input.region, maxResults: "25", key: input.apiKey });
    const response = await fetchImpl(`${base}/videos?${popular}`);
    if (!response.ok) throw new Error(await apiError(response));
    ids = ((await response.json()) as { items?: Array<{ id: string }> }).items?.map((item) => item.id) ?? [];
  }
  if (!ids.length) return [];
  const details = new URLSearchParams({ part: "snippet,statistics,contentDetails", id: ids.join(","), key: input.apiKey });
  const response = await fetchImpl(`${base}/videos?${details}`);
  if (!response.ok) throw new Error(await apiError(response));
  const items = ((await response.json()) as { items?: ApiVideo[] }).items ?? [];
  return rankTrends(items.map((item) => ({
    id: item.id, platform: "youtube",
    title: item.snippet?.title ?? "", channel: item.snippet?.channelTitle ?? "",
    url: `https://www.youtube.com/watch?v=${item.id}`,
    thumbnail: item.snippet?.thumbnails?.high?.url ?? item.snippet?.thumbnails?.medium?.url ?? item.snippet?.thumbnails?.default?.url ?? null,
    views: item.statistics?.viewCount ? Number(item.statistics.viewCount) : null,
    durationSeconds: parseIsoDuration(item.contentDetails?.duration),
    publishedAt: item.snippet?.publishedAt ?? null, viewsPerHour: null, trending: false,
  })), now);
}

async function apiError(response: Response) {
  const payload = await response.json().catch(() => ({})) as { error?: { message?: string; errors?: Array<{ reason?: string }> } };
  const reason = payload.error?.errors?.[0]?.reason;
  if (reason === "quotaExceeded") return "Se acabó la cuota diaria de búsquedas de YouTube (se renueva mañana).";
  if (reason === "keyInvalid" || response.status === 400) return "La clave YOUTUBE_API_KEY no es válida.";
  return `YouTube respondió ${response.status}${payload.error?.message ? `: ${payload.error.message}` : ""}.`;
}

type FlatEntry = { id?: string; title?: string; channel?: string; uploader?: string; url?: string; duration?: number; view_count?: number; thumbnails?: Array<{ url?: string; width?: number }> };

/** Hashtag del nicho tal como lo usan las redes: «Marketing Digital» → marketingdigital. */
export function nicheHashtag(query: string) {
  return query.trim().toLowerCase().replace(/ñ/g, "\u0001").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\u0001/g, "ñ").replace(/[^a-z0-9ñ]+/g, "");
}

/**
 * Sin clave: los Shorts que YouTube muestra para el hashtag del nicho
 * (los más vistos y recientes de ese tema), leídos con yt-dlp y ordenados por vistas.
 */
export async function searchYouTubeWithoutKey(input: { query: string; period: TrendPeriod; limit?: number; timeoutMs?: number }): Promise<TrendVideo[]> {
  const ytDlp = await ensureYtDlp();
  const url = `https://www.youtube.com/hashtag/${encodeURIComponent(nicheHashtag(input.query) || "viral")}/shorts`;
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(ytDlp, ["--ignore-config", "--no-warnings", "--flat-playlist", "--playlist-end", String(input.limit ?? 30), "-J", url], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let diagnostic = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), input.timeoutMs ?? 45_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part: string) => { output += part; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (part: string) => { diagnostic = (diagnostic + part).slice(-4000); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`La búsqueda de YouTube no respondió (${diagnostic.slice(-200) || code}).`));
    });
  });
  const entries = ((JSON.parse(stdout) as { entries?: FlatEntry[] }).entries ?? []).filter((entry) => entry.id && (entry.duration ?? 0) <= 240);
  return rankTrends(entries.map((entry) => ({
    id: entry.id!, platform: "youtube" as const,
    title: entry.title?.trim() || "Short de YouTube", channel: entry.channel ?? entry.uploader ?? "",
    url: entry.url?.startsWith("https://") ? entry.url : `https://www.youtube.com/shorts/${entry.id}`,
    thumbnail: [...(entry.thumbnails ?? [])].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url ?? `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`,
    views: Number.isFinite(entry.view_count) ? Number(entry.view_count) : null,
    durationSeconds: Number.isFinite(entry.duration) ? Number(entry.duration) : null,
    publishedAt: null, viewsPerHour: null, trending: false,
  })));
}

export async function searchTrends(input: { query: string; region: string; period: TrendPeriod }): Promise<TrendSearch> {
  const links = nicheLinks(input.query);
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (apiKey) {
    try {
      return { source: "youtube-api", period: input.period, links, videos: await searchYouTubeApi({ ...input, apiKey }) };
    } catch (error) {
      const videos = await searchYouTubeWithoutKey(input);
      return { source: "youtube-busqueda", period: input.period, links, videos, note: `${error instanceof Error ? error.message : "La API de YouTube falló"} Se usó la búsqueda pública.` };
    }
  }
  const videos = await searchYouTubeWithoutKey(input);
  return { source: "youtube-busqueda", period: input.period, links, videos, note: `Sin la clave gratuita de YouTube (YOUTUBE_API_KEY): Shorts más vistos de #${nicheHashtag(input.query) || "viral"}, sin medir velocidad ni filtrar por fecha.` };
}
