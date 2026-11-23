import { readFile } from "node:fs/promises";
import ffmpegPath from "ffmpeg-static";
import { createClient } from "../../../../lib/supabase/server";
import { getRequestUser, unauthorized } from "../../../../lib/request-user";
import { uploadRenderedMp4 } from "../../../../lib/cloud-render-upload";
import { downloadVideoFromLink, importDirectory, PLATFORM_NAMES, VideoImportError } from "../../../../lib/reaction-import";
import { MAX_SOURCE_SECONDS, newReactionId, prepareSourceVideo, REACTION_ID_PATTERN, reactionFolder } from "../../../../lib/reaction-server";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Trae el video de un link de Instagram, YouTube, TikTok, Facebook o X a la carpeta de la reacción. */
export async function POST(request: Request) {
  const user = await getRequestUser();
  if (!user) return unauthorized();
  if (!ffmpegPath) return Response.json({ error: "El motor de video no está disponible." }, { status: 503 });
  const payload = await request.json().catch(() => ({})) as { url?: unknown; reactionId?: unknown };
  const reactionId = typeof payload.reactionId === "string" && REACTION_ID_PATTERN.test(payload.reactionId) ? payload.reactionId : newReactionId();
  const deadline = Date.now() + 265_000;
  const { directory, cleanup } = await importDirectory();
  try {
    const downloaded = await downloadVideoFromLink({ link: String(payload.url || ""), directory, ffmpegPath, maxSourceSeconds: 900, timeoutMs: 120_000 });
    const prepared = await prepareSourceVideo(ffmpegPath, downloaded.file, directory, Math.max(20_000, deadline - Date.now() - 40_000));
    const supabase = await createClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return unauthorized();
    const objectKey = `${reactionFolder(user.userId, reactionId)}/arriba.mp4`;
    await uploadRenderedMp4({
      bytes: await readFile(prepared.file), objectKey, accessToken: session.access_token,
      projectUrl: process.env.NEXT_PUBLIC_SUPABASE_URL!, publishableKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    });
    const signed = await supabase.storage.from("kiko-videos").createSignedUrl(objectKey, 3600);
    if (signed.error || !signed.data?.signedUrl) throw new Error("El video se guardó, pero no pudimos abrirlo.");
    const notes: string[] = [];
    if ((downloaded.durationSeconds ?? prepared.probe.durationSeconds) > MAX_SOURCE_SECONDS + 1) notes.push(`El original dura más de ${MAX_SOURCE_SECONDS / 60} min: se guardaron los primeros ${MAX_SOURCE_SECONDS / 60} min.`);
    return Response.json({
      reactionId, objectKey, url: signed.data.signedUrl,
      title: downloaded.title, author: downloaded.author, platform: downloaded.platform, platformName: PLATFORM_NAMES[downloaded.platform],
      sourceUrl: downloaded.sourceUrl, durationSeconds: Number(prepared.probe.durationSeconds.toFixed(2)),
      width: prepared.probe.width, height: prepared.probe.height, hasAudio: prepared.probe.hasAudio, notes,
    });
  } catch (error) {
    if (error instanceof VideoImportError) {
      console.info("[reaccion] import refused", { code: error.code });
      return Response.json({ error: error.message, code: error.code, canUpload: true }, { status: error.status });
    }
    console.error("[reaccion] import failed", { message: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    return Response.json({ error: "No pudimos traer el video. Súbelo desde tu teléfono con «Subir archivo».", canUpload: true }, { status: 500 });
  } finally {
    await cleanup();
  }
}
