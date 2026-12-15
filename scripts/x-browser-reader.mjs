// The X reader for the collector: it asks the browser session the user is signed into for one search
// and answers with the rows the collector reads. The browser is the host's Browser Bridge (bbx), so
// the signed-in X session stays where it is and the collector never sees a cookie.
//
//   node scripts/x-browser-reader.mjs
//
// One search at a time (the browser is one tab at a time); the answer is JSON on the wire.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
/**
 * The bridge CLI: its own entry point (a .cmd is not runnable by execFile on Windows, and the
 * package's launcher script is the stable one).
 */
function bridgeCommand() {
  const configured = process.env.BROWSER_BRIDGE_BIN;
  if (configured) return configured;
  const entry = path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "@browserbridge", "bbx", "packages", "npm", "bin", "bbx.js");
  return existsSync(entry) ? { command: process.execPath, base: [entry] } : { command: "bbx", base: [] };
}
const host = process.env.X_READER_HOST || "127.0.0.1";
const port = Number(process.env.X_READER_PORT || 8788);
const extension = process.env.BROWSER_BRIDGE_EXTENSION || "";
const searchWaitMs = Number(process.env.X_READER_WAIT_MS || 20000);

/** One call to the bridge: a method and its parameters, in the browser profile the reader drives. */
async function call(method, params, tabId) {
  const args = ["call"];
  if (extension) args.push("--extension", extension);
  if (tabId) args.push("--tab", String(tabId));
  args.push(method, JSON.stringify(params ?? {}));
  const { stdout } = await run(bridgeCommand().command, [...bridgeCommand().base, ...args], { timeout: 90_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(stdout);
}

/** The tab one search owns: a search page of its own, closed again when the answer is read. */
async function openSearchTab(query) {
  const url = `https://x.com/search?q=${encodeURIComponent(query)}&f=live`;
  const created = await call("tabs.create", { url, active: false });
  const tab = created.tabId;
  await call("dom.wait_for", { selector: "article[data-testid=tweet]", timeoutMs: searchWaitMs }, tab)
    .catch(() => undefined);
  return tab;
}

async function closeSearchTab(tab) {
  if (tab === null || tab === undefined) return;
  await call("tabs.close", { tabId: tab }).catch(() => undefined);
}

/** One post as the collector reads it, out of the page's own markup. */
function tweetFromHtml(html) {
  const status = /href="\/(?:[A-Za-z0-9_]+)\/status\/(\d+)"/.exec(html);
  if (!status) return null;
  const handle = /<span[^>]*>(@[A-Za-z0-9_]+)<\/span>/.exec(html)?.[1]?.slice(1) ?? null;
  const name = /data-testid="User-Name"[\s\S]*?<span[^>]*>([^<]*)<\/span>/.exec(html)?.[1]?.trim() ?? null;
  const at = /<time datetime="([^"]+)"/.exec(html)?.[1] ?? null;
  const text = /data-testid="tweetText"[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1] ?? "";
  const media = [...html.matchAll(/https:\/\/pbs\.twimg\.com\/media\/[^"\\ ]+/g)].map((m) => m[0]);
  if (!handle || !at) return null;
  return {
    id: status[1],
    author: handle,
    name: name || handle,
    text: text.replace(/<[^>]+>/g, "").replace(/&/g, "&").replace(/</g, "<").replace(/>/g, ">").trim(),
    created_at: at,
    url: `https://x.com/${handle}/status/${status[1]}`,
    media: media.slice(0, 4),
  };
}

/**
 * One search: a page of its own, read, and closed again. X's search page fails sometimes and says
 * so instead of showing posts; such an answer is retried once in a page of its own, and only a
 * second failure is an error. An empty timeline (no posts) is an answer, not a failure.
 */
async function readSearch(query, limit, attempt = 0) {
  const tab = await openSearchTab(query);
  try {
    const page = await call("dom.get_html", { target: { selector: "[data-testid=primaryColumn]" }, outer: false, maxLength: 4_000_000 }, tab);
    const rows = [];
    for (const match of String(page.html ?? "").matchAll(/<article\b[\s\S]*?<\/article>/g)) {
      const tweet = tweetFromHtml(match[0]);
      if (tweet) rows.push(tweet);
      if (rows.length >= limit) break;
    }
    if (!rows.length && await pageFailed(tab)) {
      // X's own page says to reload: a reload in the same tab is what it asks for.
      await call("navigation.reload", { waitForLoad: true }, tab).catch(() => undefined);
      await call("dom.wait_for", { selector: "article[data-testid=tweet]", timeoutMs: searchWaitMs }, tab).catch(() => undefined);
      const again = await call("dom.get_html", { target: { selector: "[data-testid=primaryColumn]" }, outer: false, maxLength: 4_000_000 }, tab).catch(() => null);
      for (const match of String(again?.html ?? "").matchAll(/<article\b[\s\S]*?<\/article>/g)) {
        const tweet = tweetFromHtml(match[0]);
        if (tweet) rows.push(tweet);
        if (rows.length >= limit) break;
      }
      if (!rows.length) {
        if (attempt === 0) return readSearch(query, limit, attempt + 1);
        throw new Error("the X search page answered with an error");
      }
    }
    return rows;
  } finally {
    await closeSearchTab(tab);
  }
}

/**
 * X's own search page fails sometimes and says so instead of showing posts. Such an answer is not an
 * empty timeline: the reader says so, and the collector leaves the account for the next round.
 */
async function pageFailed(tab) {
  const text = await call("page.get_text", { textBudget: 1200 }, tab).catch(() => null);
  const value = String(text?.value ?? "");
  return /出错了|Something went wrong|Try reloading|请尝试重新加载/i.test(value);
}

/**
 * One search at a time, with a gap between them: the browser is one tab at a time, and X's own
 * search page starts failing when one session asks it for many searches in a row.
 */
const CONCURRENCY = 1;
const GAP_MS = Number(process.env.X_READER_GAP_MS || 6000);
let running = 0;
const waiting = [];
let lastSearchAt = 0;

async function withRoom(work) {
  if (running >= CONCURRENCY) {
    const { promise, resolve } = Promise.withResolvers();
    waiting.push(resolve);
    await promise;
  }
  running += 1;
  try {
    const gap = lastSearchAt + GAP_MS - Date.now();
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    lastSearchAt = Date.now();
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function search(query, limit) {
  return withRoom(() => readSearch(query, limit));
}

const server = createServer((request, response) => {
  if (request.method !== "POST" || request.url !== "/x-search") {
    response.writeHead(404).end();
    return;
  }
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", async () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const rows = await search(String(body.query ?? ""), Math.min(Number(body.limit) || 20, 100));
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rows }));
    } catch (error) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, reason: String(error?.message ?? error).slice(0, 300) }));
    }
  });
});

server.listen(port, host, () => {
  console.log(`x reader listening on http://${host}:${port}/x-search`);
});