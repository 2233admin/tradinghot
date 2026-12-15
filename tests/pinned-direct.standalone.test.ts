// Failure cases: a fake-IP network answers every domestic name locally, so a direct connection that
// resolved through the system resolver dialled an unroutable address and the fetch never left the host.
// The pinned answer is what the socket dials: a blocked answer must stop the request, an address
// literal must not need the resolver at all. The dial itself is proven against a live domestic feed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { createPinnedDirectAgent } from "@aihot/backend/lib/egress-proxy";

// The MCP client has its own undici version; exercise the backend's actual HTTP implementation.
const { fetch } = createRequire(new URL("../packages/backend/package.json", import.meta.url))("undici");

test("an answer the guard refuses is never dialled", async () => {
  const asked: string[] = [];
  for (const address of ["198.18.0.1", "fdfe:dcba:9876::ca", "127.0.0.1", "10.0.0.5"]) {
    const agent = createPinnedDirectAgent(async (host) => { asked.push(host); return [address]; });
    try {
      await assert.rejects(fetch("http://www.cls.cn/telegraph", { dispatcher: agent }),
        (error: Error & { cause?: { code?: string } }) => {
          assert.equal(error.cause?.code, "EBLOCKED");
          return true;
        });
    } finally { await agent.close(); }
  }
  assert.deepEqual(asked, ["www.cls.cn", "www.cls.cn", "www.cls.cn", "www.cls.cn"]);
});

test("an address literal dials without consulting the resolver", async () => {
  let lookups = 0;
  const agent = createPinnedDirectAgent(async () => { lookups++; return []; });
  try {
    // Nothing listens there: the request fails on the connection, not on a lookup.
    await assert.rejects(fetch("http://127.0.0.1:9/telegraph", { dispatcher: agent }), (error: Error & { cause?: { code?: string } }) => {
      assert.notEqual(error.cause?.code, "EBLOCKED");
      return true;
    });
    assert.equal(lookups, 0);
  } finally { await agent.close(); }
});