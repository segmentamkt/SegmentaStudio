import { getRequestUser, unauthorized } from "../../../../lib/request-user";
import { nicheLinks, searchTrends, type TrendPeriod } from "../../../../lib/reaction-trends";

export const runtime = "nodejs";
export const maxDuration = 60;

const PERIODS: TrendPeriod[] = ["dia", "semana", "mes"];

/** Videos en tendencia de un nicho (YouTube) + enlaces a la búsqueda del nicho en Instagram y TikTok. */
export async function GET(request: Request) {
  const user = await getRequestUser();
  if (!user) return unauthorized();
  const params = new URL(request.url).searchParams;
  const query = String(params.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const region = /^[A-Z]{2}$/.test(String(params.get("region"))) ? String(params.get("region")) : "CO";
  const period = PERIODS.includes(params.get("periodo") as TrendPeriod) ? params.get("periodo") as TrendPeriod : "semana";
  try {
    return Response.json(await searchTrends({ query, region, period }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[reaccion] trends failed", { message: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    return Response.json({ error: "No pudimos consultar las tendencias ahora. Usa los enlaces para buscar en cada red y pega el link del video.", links: nicheLinks(query) }, { status: 502 });
  }
}
