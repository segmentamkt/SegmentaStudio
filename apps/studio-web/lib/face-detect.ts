/**
 * Detector de rostro frontal (Viola-Jones) en TypeScript puro.
 *
 * Usa la cascada Haar de OpenCV (`assets/models/haarcascade_frontalface_default.xml`,
 * licencia Intel incluida en el propio archivo). Sin binarios nativos ni descargas:
 * corre igual en el Mac y en el servidor. Solo sirve para ENCUADRAR (saber dónde
 * está la cabeza y no cortarla); nunca modifica la imagen.
 *
 * Mismo algoritmo que `cv::CascadeClassifier::detectMultiScale` con la cascada
 * «stump» de 24×24: pirámide de imágenes, normalización por varianza en el
 * rectángulo (1,1,22,22) y agrupación de detecciones vecinas.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ffmpegInputArgs } from "./ffmpeg-input";

type FeatureRect = { x: number; y: number; w: number; h: number; weight: number };
type Stump = { feature: number; threshold: number; left: number; right: number };
type Stage = { threshold: number; stumps: Stump[] };
export type HaarCascade = { width: number; height: number; stages: Stage[]; features: FeatureRect[][] };
/** Caja en píxeles de la imagen analizada. */
export type PixelBox = { x: number; y: number; w: number; h: number; neighbors: number };
/** Caja normalizada (0–1) respecto al cuadro de la fuente. */
export type NormalizedBox = { x0: number; y0: number; x1: number; y1: number };

const numbers = (text: string) => text.trim().split(/\s+/).map(Number);

export function parseHaarCascade(xml: string): HaarCascade {
  const width = Number(xml.match(/<width>\s*(\d+)\s*<\/width>/)?.[1]);
  const height = Number(xml.match(/<height>\s*(\d+)\s*<\/height>/)?.[1]);
  if (!width || !height) throw new Error("La cascada de rostro no tiene tamaño de ventana.");
  if (/<tilted>\s*1/.test(xml)) throw new Error("La cascada usa rasgos inclinados, que este detector no implementa.");
  const stages: Stage[] = [];
  for (const stage of xml.matchAll(/<stageThreshold>([^<]+)<\/stageThreshold>\s*<weakClassifiers>([\s\S]*?)<\/weakClassifiers>/g)) {
    const stumps: Stump[] = [];
    for (const weak of stage[2].matchAll(/<internalNodes>([^<]+)<\/internalNodes>\s*<leafValues>([^<]+)<\/leafValues>/g)) {
      const [, , feature, threshold] = numbers(weak[1]);
      const [left, right] = numbers(weak[2]);
      stumps.push({ feature, threshold, left, right });
    }
    stages.push({ threshold: Number(stage[1]), stumps });
  }
  const featureBlock = xml.match(/<features>([\s\S]*?)<\/features>/)?.[1] ?? "";
  const features = [...featureBlock.matchAll(/<rects>([\s\S]*?)<\/rects>/g)].map((rects) =>
    [...rects[1].matchAll(/<_>([^<]+)<\/_>/g)].map((rect) => {
      const [x, y, w, h, weight] = numbers(rect[1]);
      return { x, y, w, h, weight };
    }));
  if (!stages.length || !features.length) throw new Error("La cascada de rostro está vacía.");
  return { width, height, stages, features };
}

let defaultCascade: HaarCascade | null = null;
export function loadFaceCascade(path = join(process.cwd(), "assets", "models", "haarcascade_frontalface_default.xml")) {
  if (!defaultCascade) defaultCascade = parseHaarCascade(readFileSync(path, "utf8"));
  return defaultCascade;
}

/** Reducción bilineal en escala de grises (como el resize lineal de OpenCV). */
function resizeGray(source: Uint8Array, width: number, height: number, targetWidth: number, targetHeight: number) {
  const output = new Float64Array(targetWidth * targetHeight);
  const scaleX = width / targetWidth;
  const scaleY = height / targetHeight;
  for (let y = 0; y < targetHeight; y += 1) {
    const sy = Math.min(height - 1, Math.max(0, (y + .5) * scaleY - .5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < targetWidth; x += 1) {
      const sx = Math.min(width - 1, Math.max(0, (x + .5) * scaleX - .5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      const top = source[y0 * width + x0] * (1 - fx) + source[y0 * width + x1] * fx;
      const bottom = source[y1 * width + x0] * (1 - fx) + source[y1 * width + x1] * fx;
      output[y * targetWidth + x] = Math.round(top * (1 - fy) + bottom * fy);
    }
  }
  return output;
}

/** Imágenes integrales (suma y suma de cuadrados) con una fila y columna de ceros. */
function integrals(image: Float64Array, width: number, height: number) {
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1));
  const squares = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    let rowSquares = 0;
    for (let x = 0; x < width; x += 1) {
      const value = image[y * width + x];
      rowSum += value;
      rowSquares += value * value;
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + rowSum;
      squares[(y + 1) * stride + x + 1] = squares[y * stride + x + 1] + rowSquares;
    }
  }
  return { sum, squares, stride };
}

function similar(a: PixelBox, b: PixelBox, eps: number) {
  const delta = eps * (Math.min(a.w, b.w) + Math.min(a.h, b.h)) * .5;
  return Math.abs(a.x - b.x) <= delta && Math.abs(a.y - b.y) <= delta
    && Math.abs(a.x + a.w - b.x - b.w) <= delta && Math.abs(a.y + a.h - b.y - b.h) <= delta;
}

/** `groupRectangles` de OpenCV: promedia detecciones parecidas y descarta las que tienen pocas vecinas. */
export function groupDetections(boxes: PixelBox[], minNeighbors: number, eps = .2): PixelBox[] {
  const parent = boxes.map((_, index) => index);
  const find = (index: number): number => parent[index] === index ? index : (parent[index] = find(parent[index]));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      if (similar(boxes[i], boxes[j], eps)) parent[find(i)] = find(j);
    }
  }
  const clusters = new Map<number, PixelBox[]>();
  boxes.forEach((box, index) => {
    const root = find(index);
    clusters.set(root, [...(clusters.get(root) ?? []), box]);
  });
  const grouped = [...clusters.values()].filter((members) => members.length > minNeighbors).map((members) => {
    const n = members.length;
    const mean = (pick: (box: PixelBox) => number) => members.reduce((total, box) => total + pick(box), 0) / n;
    return { x: mean((box) => box.x), y: mean((box) => box.y), w: mean((box) => box.w), h: mean((box) => box.h), neighbors: n };
  });
  // Una caja pequeña dentro de otra mayor (mismo rostro a otra escala) se descarta.
  return grouped.filter((box) => !grouped.some((other) => other !== box && other.neighbors >= box.neighbors
    && box.x >= other.x - other.w * .2 && box.y >= other.y - other.h * .2
    && box.x + box.w <= other.x + other.w * 1.2 && box.y + box.h <= other.y + other.h * 1.2 && other.w > box.w));
}

export type DetectOptions = { scaleFactor?: number; minNeighbors?: number; minSize?: number };

/** Rostros frontales en una imagen en escala de grises (`width × height`, 1 byte por píxel). */
export function detectFaces(gray: Uint8Array, width: number, height: number, cascade: HaarCascade = loadFaceCascade(), options: DetectOptions = {}): PixelBox[] {
  const scaleFactor = Math.max(1.02, options.scaleFactor ?? 1.08);
  const minNeighbors = Math.max(0, options.minNeighbors ?? 5);
  const minSize = Math.max(cascade.width, options.minSize ?? Math.round(Math.min(width, height) / 8));
  const { width: windowWidth, height: windowHeight } = cascade;
  const normArea = (windowWidth - 2) * (windowHeight - 2);
  const raw: PixelBox[] = [];
  for (let factor = minSize / windowWidth; ; factor *= scaleFactor) {
    const scaledWidth = Math.floor(width / factor);
    const scaledHeight = Math.floor(height / factor);
    if (scaledWidth < windowWidth || scaledHeight < windowHeight) break;
    const image = resizeGray(gray, width, height, scaledWidth, scaledHeight);
    const { sum, squares, stride } = integrals(image, scaledWidth, scaledHeight);
    const rectSum = (table: Float64Array, x: number, y: number, w: number, h: number) =>
      table[(y + h) * stride + x + w] - table[y * stride + x + w] - table[(y + h) * stride + x] + table[y * stride + x];
    const step = factor > 2 ? 1 : 2;
    for (let y = 0; y + windowHeight <= scaledHeight; y += step) {
      for (let x = 0; x + windowWidth <= scaledWidth; x += step) {
        const total = rectSum(sum, x + 1, y + 1, windowWidth - 2, windowHeight - 2);
        const totalSquares = rectSum(squares, x + 1, y + 1, windowWidth - 2, windowHeight - 2);
        const variance = normArea * totalSquares - total * total;
        const norm = variance > 0 ? Math.sqrt(variance) : 1;
        let passed = true;
        for (const stage of cascade.stages) {
          let score = 0;
          for (const stump of stage.stumps) {
            let value = 0;
            for (const rect of cascade.features[stump.feature]) value += rect.weight * rectSum(sum, x + rect.x, y + rect.y, rect.w, rect.h);
            score += value < stump.threshold * norm ? stump.left : stump.right;
          }
          if (score < stage.threshold) { passed = false; break; }
        }
        if (passed) raw.push({ x: x * factor, y: y * factor, w: windowWidth * factor, h: windowHeight * factor, neighbors: 1 });
      }
    }
  }
  return groupDetections(raw, minNeighbors).sort((a, b) => b.w * b.h - a.w * a.h);
}

/**
 * La caja Haar cubre ojos-boca: se amplía para abarcar la cabeza completa
 * (pelo arriba, barbilla abajo), igual que `rostros.py` de la skill editor-segmenta.
 */
export function headBoxFromFace(face: PixelBox, width: number, height: number): NormalizedBox {
  return {
    x0: Math.max(0, (face.x - .12 * face.w) / width),
    y0: Math.max(0, (face.y - .38 * face.h) / height),
    x1: Math.min(1, (face.x + 1.12 * face.w) / width),
    y1: Math.min(1, (face.y + 1.22 * face.h) / height),
  };
}

/** Un cuadro de la fuente en escala de grises (ya girado según los metadatos del teléfono). */
export function grabGrayFrame(command: string, url: string, seconds: number, width = 240): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-ss", Math.max(0, seconds).toFixed(3), ...ffmpegInputArgs(url), "-i", url,
      "-frames:v", "1", "-vf", `scale=${width}:-2,format=gray`, "-f", "rawvideo", "-",
    ], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", () => {
      clearTimeout(timer);
      const data = new Uint8Array(Buffer.concat(chunks));
      if (!data.length || data.length % width !== 0) return resolve(null);
      resolve({ data, width, height: data.length / width });
    });
  });
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export type FaceTrack = {
  /** Cabeza principal (mediana de las muestras con rostro), normalizada; null si no se vio ninguna cara. */
  head: NormalizedBox | null;
  /** Proporción alto/ancho del cuadro de la fuente, ya girado. */
  aspect: number;
  samples: number;
  detected: number;
};

/** Cabeza principal en un tramo de la fuente: varias muestras, mediana robusta. */
export async function detectHeadInRange(command: string, url: string, range: { start: number; end: number }, samples = 5): Promise<FaceTrack> {
  const cascade = loadFaceCascade();
  const boxes: NormalizedBox[] = [];
  let aspect = 0;
  const span = Math.max(0, range.end - range.start);
  for (let index = 0; index < samples; index += 1) {
    const at = range.start + Math.min(span, Math.max(.05, span * (index + .5) / samples));
    const frame = await grabGrayFrame(command, url, at);
    if (!frame) continue;
    aspect = frame.height / frame.width;
    const [face] = detectFaces(frame.data, frame.width, frame.height, cascade);
    if (face) boxes.push(headBoxFromFace(face, frame.width, frame.height));
  }
  if (!aspect) throw new Error("No se pudo leer ningún cuadro del video para encuadrarlo.");
  // Mayoría de muestras y posiciones coherentes: una mano o un estampado que
  // «parece» cara en uno o dos cuadros no decide el encuadre.
  const head = boxes.length >= Math.ceil(samples / 2)
    ? { x0: median(boxes.map((box) => box.x0)), y0: median(boxes.map((box) => box.y0)), x1: median(boxes.map((box) => box.x1)), y1: median(boxes.map((box) => box.y1)) }
    : null;
  const consistent = head && boxes.filter((box) => Math.abs((box.y0 + box.y1) / 2 - (head.y0 + head.y1) / 2) < .12
    && Math.abs((box.x0 + box.x1) / 2 - (head.x0 + head.x1) / 2) < .15).length >= Math.ceil(samples / 2);
  return { head: consistent ? head : null, aspect, samples, detected: boxes.length };
}
