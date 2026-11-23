import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";
import { createClient } from "../../../../lib/supabase/server";
import { getRequestUser, unauthorized } from "../../../../lib/request-user";
import { extractSpeechWindow, speechAudioWindow, SpeechAudioError } from "../../../../lib/speech-audio";
import { signedMediaUrl } from "../../../../lib/reaction-server";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Voz de tu toma de reacción en WAV 16 kHz para reconocerla en el navegador (mismo formato que las tomas). */
export async function GET(request: Request) {
  const user = await getRequestUser();
  if (!user) return unauthorized();
  const params = new URL(request.url).searchParams;
  let window;
  try { window = speechAudioWindow(params, params.get("durationMs")); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Intervalo inválido.", code: "invalid_audio_window" }, { status: 400 }); }
  if (!ffmpegPath) return Response.json({ error: "El extractor de audio no está disponible.", code: "audio_extractor_unavailable" }, { status: 503 });
  const supabase = await createClient();
  let source: string;
  try {
    source = (await signedMediaUrl(supabase, user.userId, String(params.get("reaccion") || ""), String(params.get("key") || ""), Number(params.get("partes") || 1), 300)).url;
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "No pudimos abrir tu toma." }, { status: 400 });
  }
  const directory = await mkdtemp(join(tmpdir(), "segmenta-reaccion-voz-"));
  try {
    const audio = await extractSpeechWindow(ffmpegPath, source, join(directory, "voz.wav"), window);
    return new Response(audio.bytes, {
      headers: {
        "Content-Type": "audio/wav", "Content-Length": String(audio.bytes.byteLength), "Cache-Control": "private, no-store",
        "X-Audio-Start-Seconds": String(window.startSeconds), "X-Audio-End-Seconds": String(window.startSeconds + audio.durationSeconds),
        "X-Audio-Duration-Seconds": String(audio.durationSeconds),
      },
    });
  } catch (error) {
    return Response.json({ error: error instanceof SpeechAudioError ? error.message : "No pudimos preparar el audio.", code: error instanceof SpeechAudioError ? error.code : "audio_extraction_failed" }, { status: error instanceof SpeechAudioError ? error.status : 422 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
