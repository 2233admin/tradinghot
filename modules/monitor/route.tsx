import { useEffect, useState } from "react";
import type { Route } from "./+types/monitor";

export function meta() {
  return [{ title: "实时监控 · 股市热点" }];
}

export async function clientLoader() {
  return null;
}

type Message = {
  id: string;
  title: string;
  url: string;
  at: string;
  discoveredAt: string;
  source: { id: string; name: string; kind: string };
  selected: boolean;
};

const WINDOWS = ["5m", "15m", "1h", "24h"] as const;
type Window = typeof WINDOWS[number];

export default function Monitor({ }: Route.ComponentProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [windowKey, setWindowKey] = useState<Window>("24h");
  const [channel, setChannel] = useState<"all" | "news" | "x">("all");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        const response = await fetch(`/api/monitor/stream?window=${windowKey}&channel=${channel}&limit=100`, { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as { messages: Message[] };
        if (!cancelled) { setMessages(data.messages); setError(null); }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "无法读取监控流");
      } finally {
        if (!cancelled) { setLoading(false); timer = window.setTimeout(load, 5000); }
      }
    };
    load();
    return () => { cancelled = true; if (timer) window.clearTimeout(timer); };
  }, [windowKey, channel]);

  return <main className="mx-auto max-w-5xl px-4 py-6">
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div><p className="text-[12px] font-semibold uppercase tracking-[0.18em] text-accent">实时消息</p><h1 className="mt-1 text-[28px] font-bold text-ink">市场监控</h1><p className="mt-1 text-sm text-ink-3">新闻、RSS、社区与 X 消息；每 5 秒刷新。</p></div>
      <span className="rounded-full bg-bg-sunk px-3 py-1 text-xs text-ink-3">{loading ? "连接中" : `${messages.length} 条 · ${new Date().toLocaleTimeString()}`}</span>
    </div>
    <div className="mb-4 flex flex-wrap gap-2">
      {(["all", "news", "x"] as const).map((value) => <button key={value} onClick={() => setChannel(value)} className={`rounded-full px-3 py-1.5 text-sm ${channel === value ? "bg-accent text-white" : "bg-bg-sunk text-ink-3"}`}>{value === "all" ? "全部" : value === "news" ? "新闻" : "X / 推特"}</button>)}
      <span className="mx-1 text-ink-4">|</span>
      {WINDOWS.map((value) => <button key={value} onClick={() => setWindowKey(value)} className={`rounded px-2 py-1 text-sm ${windowKey === value ? "text-accent" : "text-ink-4"}`}>{value}</button>)}
    </div>
    {error && <div className="mb-4 rounded-lg bg-hot-soft px-4 py-3 text-sm text-hot">监控流暂时不可用：{error}</div>}
    <div className="overflow-hidden rounded-2xl border border-line bg-surface">
      {messages.length === 0 && !loading ? <div className="p-10 text-center text-sm text-ink-3">当前窗口没有消息。采集任务运行后，这里会自动出现。</div> : <ul className="divide-y divide-line-soft">{messages.map((message) => <li key={message.id} className="grid gap-2 p-4 sm:grid-cols-[82px_1fr] sm:gap-4"><div className="mono text-xs text-ink-3 sm:pt-1">{new Date(message.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div><div className="min-w-0"><div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-ink-3"><span className="rounded bg-bg-sunk px-1.5 py-0.5">{message.source.name}</span><span>{message.source.kind}</span>{message.selected && <span className="text-accent">精选</span>}</div><a href={message.url} target="_blank" rel="noreferrer" className="line-clamp-2 font-medium text-ink hover:text-accent">{message.title || "(无标题)"}</a></div></li>)}</ul>}
    </div>
  </main>;
}