---
name: segmenta-reaccion-dividida
description: Estilo «Reacción en pantalla dividida» de Segmenta Studio — el video al que se reacciona arriba, la persona abajo; dice un gancho corto («Este video está brutal»), la palabra gancho queda grande en naranja sobre la línea ~2 s y luego arriba corre el video con su sonido mientras abajo la persona lo mira en silencio. Úsala cuando el usuario quiera reaccionar a un video.
---

# Reacción en pantalla dividida

Primer estilo que se perfecciona solo (estrategia del 2026-11-20: un estilo a la vez hasta que quede perfecto). Es la excepción pedida por el usuario a la regla «sin pantalla partida» de editor-segmenta: aquí sí se parte la pantalla, pero sin deformar a nadie (escala uniforme y recorte).

Código: [`lib/skills/reaccion-dividida/`](../../lib/skills/reaccion-dividida/) · Detector de cara: [`lib/face-detect.ts`](../../lib/face-detect.ts) · Pruebas: [`tests/reaccion-dividida.test.ts`](../../tests/reaccion-dividida.test.ts) · Prueba aislada con dos videos locales: [`scripts/skills/reaccion-dividida-preview.ts`](../../scripts/skills/reaccion-dividida-preview.ts)

```bash
npx tsx scripts/skills/reaccion-dividida-preview.ts --reaccion mi-toma.mov --video video-de-arriba.mp4 salida/ [--gancho "Este video está brutal"] [--palabra-gancho brutal]
```

## En Studio (página `/reaccion`)

Botón naranja **Reacción** en la cabecera de Studio → `studio.segmenta.online/reaccion`.

1. **Video de arriba** — tres caminos:
   - *Tendencias*: escribes tu nicho, eliges país y periodo; salen videos cortos de YouTube ordenados por velocidad (vistas por hora) con la marca «En tendencia» cuando van al doble de la mediana del nicho. Necesita `YOUTUBE_API_KEY` (gratis); sin ella usa la búsqueda pública de YouTube ordenada por vistas. Enlaces directos a la búsqueda del nicho en Instagram y TikTok (no dan tendencias a terceros).
   - *Pegar link*: Instagram, YouTube, TikTok, Facebook o X. El servidor lo baja con yt-dlp (versión fija `2026.10.26`, SHA-256 verificado antes de ejecutarlo), lo deja en MP4 H.264 ≤ 3 min y ≤ 48 MB y guarda título y autor para dar crédito. Si la plataforma bloquea la descarga (pasa a veces desde servidores), el error lo dice y ofrece subir el archivo. Decisión del usuario (2026-11-20): descarga automática aun sabiendo que va contra los términos de las plataformas y puede traer reclamos de derechos.
   - *Subir archivo*.
2. **Tu reacción** — grabar con la cámara del teléfono o subir de la galería; ajustes opcionales: palabra gancho y frase exacta.
3. **Generar** — sube tu toma, reconoce tu voz en el navegador (mismo Whisper de Studio, sin claves), edita en la nube con este estilo y entrega el MP4 (máx. 90 s, ≤ 48 MB) con avisos honestos. «Tus reacciones» guarda las últimas 12.

Rutas: `/api/reaccion/tendencias`, `/api/reaccion/importar`, `/api/reaccion/audio`, `/api/reaccion/render` (NDJSON con avance), `/api/reaccion/lista`. Archivos en `kiko-videos/<usuario>/reacciones/<id>/` (`arriba.mp4`, `reaccion.<ext>`, `final.mp4`). Código: `lib/reaction-import.ts`, `lib/reaction-trends.ts`, `lib/reaction-server.ts`, `components/reaction-studio.tsx`.

## Cómo se ve

| Momento | Arriba (video al que se reacciona) | Abajo (quien reacciona) | Texto |
| --- | --- | --- | --- |
| Gancho (1–3 s) | Su primer cuadro, quieto | La toma con su voz | Cada palabra con su sonido, una a la vez, sobre la línea |
| Palabra gancho | — | — | En MAYÚSCULAS, naranja con resplandor, ~200 px, crece un 6 % mientras dura; 2 s en pantalla; un «pop» discreto al entrar |
| Reacción | Corre con su sonido | La misma toma sigue, sin sonido (mirando) | Nada (no se tapa el video) |

- Lienzo 1080 × 1920, mitad y mitad, línea naranja `#FF7A00` de 6 px en el medio.
- La palabra gancho cruza del gancho al video: entra con la voz y sale ~1 s después de que arranca el video de arriba. Así no hay un corte «vacío».

## Por qué 2 segundos para la palabra gancho

Investigación del 2026-11-20 (fuentes en el informe de esa fecha):

- La decisión de seguir mirando se toma en los primeros ~3 s y el texto rinde más si aparece dentro del primer segundo (Buffer, Captions, Skeepers, guía de los 3 segundos). Emplifi midió que ver a una persona y oír voz en los primeros 3 s sube la retención.
- Netflix fija 5/6 s como mínimo para leer un subtítulo. Una sola palabra grande se lee en ~0,3 s, pero para que «pegue» se sostiene 1,5–2,5 s.
- Elegimos **2,0 s**: se lee de sobra, cubre el cambio al video de arriba y sale antes de estorbarlo. Si la palabra gancho llega después de 2 s desde el inicio, el plan avisa (el gancho debe ser corto).

## Contrato

**Entrada**

- Toma de reacción (cualquier teléfono; vertical u horizontal) con las palabras reconocidas y sus tiempos.
- Video al que se reacciona (vertical u horizontal), con o sin audio, y opcionalmente el tramo (`desde`/`hasta`).
- Opcional: texto del gancho (ancla inicio y fin), palabra gancho elegida, fin del gancho a mano.

**Salida**

- `planHook` → gancho dentro de la toma (sin cuenta regresiva «3, 2, 1», reusa la skill Cortes y pausas), palabra gancho, palabras dichas después.
- `planReaction` → duración de cada parte, tramos de la toma de abajo, subtítulos del gancho, acento sonoro y avisos honestos.
- `planPanelCrop` → escala uniforme + recorte de cada mitad con la cabeza en su sitio.
- `renderReaction` → MP4 1080 × 1920, H.264 + AAC 48 kHz, −14 LUFS, pico ≤ −1 dBFS, en una sola pasada desde los originales.

## Reglas (aprobadas; no cambiarlas sin pedido explícito)

1. **El gancho es la primera frase** que se dice tras la preparación; termina en la primera pausa ≥ 0,7 s o donde marque el texto del gancho. Se dejan 0,15 s antes y 0,30 s de respiración después. El final se ajusta a la **voz medida** (el reconocedor alarga la última palabra y dejaba ~0,8 s de silencio muerto).
2. **Palabra gancho**: la que elija el usuario (`--palabra-gancho` o `*entre asteriscos*`); si no, la última palabra con sentido de la frase (en español lo nuevo va al final: «está **BRUTAL**»). Nunca una palabra que no se dijo.
3. **Una palabra a la vez** (regla de subtítulos cinéticos). Lo que se diga mientras la palabra gancho está en pantalla se oye pero no se subtitula encima (se avisa).
4. **Arriba, primer cuadro quieto durante el gancho**; el video arranca desde su inicio cuando termina el gancho. No se pierde ni un segundo de su audio.
5. **Abajo, la toma real.** Si tras el gancho la persona siguió hablando, se salta a la parte en silencio para que no se la vea hablar sin sonido. Si la toma es más corta que el video, la parte en silencio se repite con un fundido de 0,5 s; si esa parte dura < 2 s, queda el último cuadro quieto. Nunca se acelera ni se ralentiza.
6. **Audio**: voz del gancho y sonido del video, cada uno medido y llevado a −14 LUFS por separado; fundidos de 30 ms en la unión (sin clic); limitador a −1 dBFS. Abajo no suena nada durante la reacción.
7. **Encuadre**: escala uniforme (nunca deforma), cabeza centrada en cada mitad (arriba al 44 %, abajo al 40 % del panel), fuera de la franja de 84 px junto a la línea y bajo la barra de la app. Cara buscada con la cascada Haar de OpenCV en 5 cuadros del tramo usado; si no hay mayoría de cuadros con la misma cara (perfil, gorra), respaldo: cabeza en el tercio superior.
8. **Honestidad**: si la fuente es menor que 1080 de ancho, el informe dice «reescalado». Límite de Studio: 2 min por video (se avisa si se recorta).

## Criterio de «perfecto» (revisar antes de entregar)

- [ ] Ningún silencio muerto entre el gancho y el video (forma de onda continua salvo la respiración).
- [ ] La palabra gancho aparece con su sonido, dura 2 s y no tapa ninguna cara.
- [ ] Ninguna cabeza cortada ni metida bajo la palabra (hoja de contacto).
- [ ] Abajo no se ve a la persona hablando sin sonido.
- [ ] −14 LUFS ± 1 y pico ≤ −1 dBFS medidos en el MP4.
- [ ] Duración = gancho + video de arriba.

## Límites actuales

- El encuadre es fijo por toma: si la persona de arriba se acerca o se mueve mucho, puede salir del cuadro (pendiente: seguimiento por tramos).
- El detector solo ve caras de frente; de perfil usa el respaldo.
- Tomas HDR (HLG) del iPhone se muestran sin conversión de color (pendiente de la skill de color).
- Videos horizontales arriba se recortan a los lados (relleno sin barras); subtítulos quemados muy abajo en un reel vertical pueden quedar fuera de la mitad de arriba.
- La descarga desde Instagram/TikTok no se pudo probar desde el servidor antes de publicar; YouTube se probó desde el Mac.
