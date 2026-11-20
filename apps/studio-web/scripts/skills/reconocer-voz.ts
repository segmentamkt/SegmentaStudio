/**
 * Reconocimiento de voz local para las pruebas aisladas de las skills: el mismo
 * modelo y las mismas opciones que Studio usa en el navegador (whisper-base con
 * tiempos por palabra). No sube nada ni usa claves.
 */
import { spawnSync } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import type { SpeechWord } from "../../lib/transcription-core";

const MODEL = "onnx-community/whisper-base_timestamped";
const REVISION = "608c49e61301901684bc36cac8f74b95ff6b5a8e";

export async function recognizeSpeech(video: string): Promise<SpeechWord[]> {
  if (!ffmpegPath) throw new Error("ffmpeg-static no está disponible.");
  const decoded = spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], { maxBuffer: 512 * 1024 * 1024 });
  if (decoded.status !== 0) throw new Error(String(decoded.stderr).slice(-1500));
  const pcm = decoded.stdout as Buffer;
  const waveform = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
  const { pipeline } = await import("@huggingface/transformers");
  const transcriber = await pipeline("automatic-speech-recognition", MODEL, { dtype: "q8", revision: REVISION });
  const output = await transcriber(waveform, { language: "spanish", task: "transcribe", return_timestamps: "word", chunk_length_s: 30, stride_length_s: 5, do_sample: false }) as { chunks?: Array<{ text: string; timestamp: [number | null, number | null] }> };
  return (output.chunks ?? []).flatMap((chunk) => chunk.timestamp[0] === null ? [] : [{
    text: chunk.text.trim(),
    startInSeconds: Number(chunk.timestamp[0]),
    endInSeconds: Number(chunk.timestamp[1] ?? chunk.timestamp[0]),
  }]).filter((word) => word.text);
}
