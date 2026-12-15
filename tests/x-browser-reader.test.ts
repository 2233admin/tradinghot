// The X sources are read in the browser session the user is signed into: the host's browser reader
// over HTTP, BrowserMCP's own X adapter through the host's bridge, or Kaze's own browser over MCP.
// All three share one session quota.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { adapterRowToTweet, searchTweetsInBrowserReader } from "../packages/backend/src/providers/x-adapter.ts";
import { resetBrowserXSession } from "../packages/backend/src/providers/x-quota.ts";
import { searchTweets } from "../packages/backend/src/providers/socialdata.ts";
import { config } from "../packages/backend/src/config.ts";

/** The reader answers on the loopback address, so the host is listed as a private feed host here. */
function withReaderHost<T>(host: string, work: () => Promise<T>): Promise<T> {
  config.privateFeedHosts.push(host);
  return work().finally(() => {
    config.privateFeedHosts = config.privateFeedHosts.filter((entry) => entry !== host);
  });
}

/** A reader that answers every search with the rows it was told to answer. */
async function readerAnswering(answer: (request: { query: string; limit: number }) => unknown): Promise<{ url: string; close: () => Promise<void>; requests: Array<{ query: string; limit: number }> }> {
  const requests: Array<{ query: string; limit: number }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { query: string; limit: number };
      requests.push(body);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(body)));
    });
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", resolve);
  await promise;
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      return promise;
    },
  };
}

test("the browser reader is asked for one query and its rows become the collector's tweets", async () => {
  const reader = await readerAnswering(() => ({
    ok: true,
    rows: [{
      id: "2117719653078220972",
      author: "realDonaldTrump",
      name: "Donald J. Trump",
      text: "A post",
      created_at: "2026-11-03T20:44:45.000Z",
      media: ["https://pbs.twimg.com/media/one.jpg"],
    }],
  }));
  const previous = process.env.X_READER_URL;
  try {
    process.env.X_READER_URL = reader.url;
    resetBrowserXSession();
    const tweets = await withReaderHost("127.0.0.1", () => searchTweetsInBrowserReader({ query: "from:realDonaldTrump -filter:replies", limit: 5 }));
    assert.deepEqual(reader.requests, [{ query: "from:realDonaldTrump -filter:replies", limit: 5 }]);
    assert.equal(tweets.length, 1);
    assert.equal(tweets[0].id_str, "2117719653078220972");
    assert.equal(tweets[0].user.screen_name, "realDonaldTrump");
    assert.equal(tweets[0].entities?.media?.[0]?.type, "photo");
  } finally {
    if (previous === undefined) delete process.env.X_READER_URL;
    else process.env.X_READER_URL = previous;
    await reader.close();
  }
});

test("a reader that refuses the search fails the account with its own words", async () => {
  const reader = await readerAnswering(() => ({ ok: false, reason: "the browser reader closed the connection" }));
  const previous = process.env.X_READER_URL;
  try {
    process.env.X_READER_URL = reader.url;
    resetBrowserXSession();
    await assert.rejects(withReaderHost("127.0.0.1", () => searchTweetsInBrowserReader({ query: "from:example -filter:replies", limit: 5 })), /closed the connection/);
  } finally {
    if (previous === undefined) delete process.env.X_READER_URL;
    else process.env.X_READER_URL = previous;
    await reader.close();
  }
});

test("the collector reads through the browser reader when one is configured", async () => {
  const reader = await readerAnswering(() => ({
    ok: true,
    rows: [{ id: "5", author: "example", text: "A post", created_at: "2026-11-06T20:22:10.000Z" }],
  }));
  const previous = process.env.X_READER_URL;
  const previousKey = process.env.SOCIALDATA_API_KEY;
  try {
    process.env.X_READER_URL = reader.url;
    delete process.env.SOCIALDATA_API_KEY;
    resetBrowserXSession();
    const result = await withReaderHost("127.0.0.1", () => searchTweets("from:example -filter:replies", {
      purpose: "source_fetch", subject: "source:test", window: "2026-11-06T20", type: "Latest", via: "browser-reader",
    }));
    assert.equal(result.tweets.length, 1);
    assert.equal(result.tweets[0].id_str, "5");
  } finally {
    if (previous === undefined) delete process.env.X_READER_URL;
    else process.env.X_READER_URL = previous;
    if (previousKey !== undefined) process.env.SOCIALDATA_API_KEY = previousKey;
    await reader.close();
  }
});