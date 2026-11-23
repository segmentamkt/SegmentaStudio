import { createClient } from "../../../../lib/supabase/server";
import { getRequestUser, unauthorized } from "../../../../lib/request-user";
import { REACTION_ID_PATTERN } from "../../../../lib/reaction-server";

export const runtime = "nodejs";

/** Tus últimas reacciones terminadas (las 12 más recientes), con enlace para verlas o descargarlas. */
export async function GET() {
  const user = await getRequestUser();
  if (!user) return unauthorized();
  const supabase = await createClient();
  const listed = await supabase.storage.from("kiko-videos").list(`${user.userId}/reacciones`, { limit: 100, sortBy: { column: "name", order: "desc" } });
  if (listed.error) return Response.json({ error: "No pudimos leer tus reacciones." }, { status: 500 });
  const ids = (listed.data || []).map((item) => item.name).filter((name) => REACTION_ID_PATTERN.test(name)).sort().reverse().slice(0, 60);
  if (!ids.length) return Response.json({ reactions: [] });
  const signed = await supabase.storage.from("kiko-videos").createSignedUrls(ids.map((id) => `${user.userId}/reacciones/${id}/final.mp4`), 3600);
  const reactions = (signed.data || []).flatMap((item, index) => item.signedUrl && !item.error ? [{
    reactionId: ids[index], url: item.signedUrl,
    createdAt: `${ids[index].slice(0, 4)}-${ids[index].slice(4, 6)}-${ids[index].slice(6, 8)}T${ids[index].slice(9, 11)}:${ids[index].slice(11, 13)}:${ids[index].slice(13, 15)}Z`,
  }] : []).slice(0, 12);
  return Response.json({ reactions }, { headers: { "Cache-Control": "private, no-store" } });
}
