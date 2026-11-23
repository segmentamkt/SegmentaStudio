import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["ffmpeg-static", "pdfjs-dist"],
  outputFileTracingIncludes: {
    "/api/scripts/import": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
    "/api/editor/render": ["./node_modules/ffmpeg-static/ffmpeg", "./assets/fonts/Inter.ttf", "./assets/fonts/Montserrat-*.ttf", "./public/visual-resources/*.png"],
    "/api/media/[id]/audio": ["./node_modules/ffmpeg-static/ffmpeg"],
    "/api/reaccion/render": ["./node_modules/ffmpeg-static/ffmpeg", "./assets/fonts/Montserrat-*.ttf", "./assets/models/haarcascade_frontalface_default.xml"],
    "/api/reaccion/importar": ["./node_modules/ffmpeg-static/ffmpeg"],
    "/api/reaccion/audio": ["./node_modules/ffmpeg-static/ffmpeg"],
  },
};

export default nextConfig;
