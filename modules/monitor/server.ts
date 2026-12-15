import { defineServerModule } from "@aihot/backend/modules";
import { sql } from "@aihot/backend/db";

const WINDOWS: Record<string, number> = { "5m": 5, "15m": 15, "1h": 60, "24h": 1440 };

export default defineServerModule({
  name: "monitor",
  http: (app) => {
    app.get("/api/monitor/stream", async (request, reply) => {
      const q = request.query as Record<string, string | undefined>;
      const window = q.window && Object.hasOwn(WINDOWS, q.window) ? q.window : "24h";
      const channel = q.channel ?? "all";
      const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
      const minutes = WINDOWS[window]!;
      const channelSql = channel === "x" ? sql`and s.kind = 'x_search'` : channel === "news" ? sql`and s.kind <> 'x_search'` : sql``;
      const rows = await sql`select a.id, a.title, a.url, a.published_at, a.discovered_at, s.id as source_id, s.name as source_name, s.kind, p.selected, p.visibility
        from articles a join sources s on s.id = a.source_id left join publications p on p.article_id = a.id
        where a.discovered_at >= now() - make_interval(mins => ${minutes}) ${channelSql}
        order by coalesce(a.published_at, a.discovered_at) desc limit ${limit}`;
      reply.header("Cache-Control", "no-store");
      return { window, channel, asOf: new Date().toISOString(), messages: rows.map((r) => ({ id: r.id, title: r.title, url: r.url, at: new Date(r.published_at ?? r.discovered_at).toISOString(), discoveredAt: new Date(r.discovered_at).toISOString(), source: { id: r.source_id, name: r.source_name, kind: r.kind }, selected: r.selected ?? false, visibility: r.visibility ?? null })) };
    });
  },
});