import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";
import { z } from "zod";
import { createClient } from "../../../../lib/supabase/server";
import { getRequestUser, unauthorized } from "../../../../lib/request-user";
import { MAX_RENDER_BYTES, uploadRenderedMp4 } from "../../../../lib/cloud-render-upload";
import { assertReactionKey, MAX_MEDIA_PARTS, MAX_REACTION_OUTPUT_SECONDS, reactionFolder, signedMediaUrl, tidyReactionStorage } from "../../../../lib/reaction-server";
import { probeVideo, runReactionPipeline } from "../../../../lib/skills/reaccion-dividida";

export const runtime = "nodejs";
export const maxDuration = 300;

const bodySchema = z.object({
  reactionId: z.string(),
  sourceKey: z.string().max(300),
  sourceParts: z.number().int().min(1).max(MAX_MEDIA_PARTS).optional(),
  reactionKey: z.string().max(300),
  reactionParts: z.number().int().min(1).max(MAX_MEDIA_PARTS).optional(),
  words: z.array(z.object({ text: z.string().max(80), startSeconds: z.number().finite().min(0), endSeconds: z.number().finite().min(0) })).max(3000),
  hookText: z.string().max(200).optional(),
  keyword: z.string().max(60).optional(),
});

function safeMessage(error: unknown) {
  const message = error instanceof Error ? error.message : "No se pudo editar la reacción.";
  return message.replace(/(?:concat:)?https?:\/\/\S+/gi, "[URL protegida]").replace(/\S*[?&]token=\S+/gi, "[URL protegida]").replace(/\S*\/storage\/v1\/object\/\S+/gi, "[URL protegida]").replace(/Bearer\s+\S+/gi, "Bearer [oculto]").slice(0, 600);
}

/** Edita la reacción en la nube y transmite el avance como NDJSON (una línea por evento). */
export async function POST(request: Request) {
  const user = await getRequestUser();
  if (!user) return unauthorized();
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Faltan datos para editar la reacción." }, { status: 400 });
  const body = parsed.data;
  try {
    assertReactionKey(user.userId, body.reactionId, body.sourceKey);
    assertReactionKey(user.userId, body.reactionId, body.reactionKey);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Ruta inválida." }, { status: 400 });
  }
  if (!ffmpegPath) return Response.json({ error: "El motor de video no está disponible." }, { status: 503 });
  const command = ffmpegPath;
  const started = Date.now();
  const encoder = new TextEncoder();
  let cancelled = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (line: string) => {
        if (cancelled) return;
        try { controller.enqueue(encoder.encode(line)); } catch { cancelled = true; }
      };
      const send = (event: Record<string, unknown>) => write(`${JSON.stringify(event)}\n`);
      send({ type: "progress", progress: 2, stage: "Abriendo tus videos" });
      // Una línea en blanco mantiene viva la conexión durante las etapas largas de FFmpeg.
      heartbeat = setInterval(() => write("\n"), 15_000);
      void (async () => {
        const directory = await mkdtemp(join(tmpdir(), "segmenta-reaccion-"));
        try {
          const supabase = await createClient();
          const [source, reactor] = await Promise.all([
            signedMediaUrl(supabase, user.userId, body.reactionId, body.sourceKey, body.sourceParts),
            signedMediaUrl(supabase, user.userId, body.reactionId, body.reactionKey, body.reactionParts),
          ]);
          const sourceUrl = source.url;
          const reactorUrl = reactor.url;
          const output = join(directory, "final.mp4");
          const result = await runReactionPipeline({
            command, reactorUrl, sourceUrl, words: body.words, output, workDir: join(directory, "trabajo"),
            fontDir: join(process.cwd(), "assets", "fonts"), deadline: started + 245_000,
            hookText: body.hookText?.trim() || undefined, keyword: body.keyword?.trim() || undefined,
            maxOutputSeconds: MAX_REACTION_OUTPUT_SECONDS, preset: "veryfast", crf: 20, maxBytes: 44_000_000, maxSourcePixels: 2560 * 1440,
            onProgress: (progress, stage) => send({ type: "progress", progress: Math.round(progress * .85), stage }),
          });
          send({ type: "progress", progress: 88, stage: "Comprobando el MP4" });
          const check = await probeVideo(command, output);
          if (check.width !== 1080 || check.height !== 1920 || !check.hasAudio) throw new Error("El MP4 no salió en 1080 × 1920 con sonido.");
          const bytes = await readFile(output);
          if (bytes.length > MAX_RENDER_BYTES) throw new Error("El MP4 superó los 48 MB. Usa un video de arriba más corto.");
          send({ type: "progress", progress: 92, stage: "Guardando tu reacción en la nube" });
          const { data: { session } } = await supabase.auth.getSession();
          if (!session) throw new Error("Tu sesión venció. Vuelve a iniciar sesión.");
          const objectKey = `${reactionFolder(user.userId, body.reactionId)}/final.mp4`;
          await uploadRenderedMp4({
            bytes, objectKey, accessToken: session.access_token,
            projectUrl: process.env.NEXT_PUBLIC_SUPABASE_URL!, publishableKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
          });
          const link = await supabase.storage.from("kiko-videos").createSignedUrl(objectKey, 3600);
          if (link.error || !link.data?.signedUrl) throw new Error("La reacción se guardó, pero no pudimos abrirla.");
          const { plan } = result;
          console.info("[reaccion] render completed", { seconds: Number(((Date.now() - started) / 1000).toFixed(1)), durationSeconds: plan.totalSeconds, bytes: bytes.length });
          send({
            type: "done",
            reaction: {
              reactionId: body.reactionId, objectKey, url: link.data.signedUrl,
              durationSeconds: Number(check.durationSeconds.toFixed(2)), bytes: bytes.length,
              hook: plan.hook.words.map((word) => word.text).join(" "), keyword: plan.keyword.text,
              hookSeconds: Number(plan.hookSeconds.toFixed(2)), playSeconds: Number(plan.playSeconds.toFixed(2)),
              loudness: result.rendered.loudness, framing: { top: result.topCrop.headSource, bottom: result.bottomCrop.headSource },
              warnings: result.warnings, renderSeconds: Number(((Date.now() - started) / 1000).toFixed(1)),
            },
          });
          // Ya entregada: tu toma está dentro del MP4, se borra para no llenar el almacenamiento (si repites, se vuelve a subir sola).
          await tidyReactionStorage(supabase, user.userId, body.reactionId, reactor.keys, source.keys).catch((error) => console.info("[reaccion] tidy skipped", { message: safeMessage(error) }));
        } catch (error) {
          console.error("[reaccion] render failed", { message: safeMessage(error) });
          send({ type: "error", error: safeMessage(error) });
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          await rm(directory, { recursive: true, force: true });
          if (!cancelled) controller.close();
        }
      })();
    },
    cancel() { cancelled = true; if (heartbeat) clearInterval(heartbeat); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" } });
}
