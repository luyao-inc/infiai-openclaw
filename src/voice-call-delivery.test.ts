import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { processVoiceCallTurn } from "./inbound";
import { getInfiaiToolContext } from "./toolContext";

test("voice memory timeout isolates the draft, invalidation blocks it, and playback owns billing", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "lingxie-voice-delivery-"));
  const originalFetch = globalThis.fetch;
  const accountId = "acc_default__voice-owner__default";
  const agentId = "mg_default__voice-owner__default";
  const cfg = {
    agents: { list: [{ id: agentId, workspace }] },
    channels: { infiai: { accounts: { [accountId]: { enabled: true, userID: "voice-owner" } } } },
    bindings: [{ agentId, match: { channel: "infiai", accountId } }],
  };
  try {
    let mode = "timeout";
    let charged = 0;
    let lastMemory = "";
    let lastSession = "";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      assert.ok(url.startsWith("http://voice-test.invalid/"), url);
      const body = JSON.parse(String(init?.body || "{}"));
      let data: object = { allowed: true };
      if (url.endsWith("/memory/context")) {
        if (mode === "timeout" && !body.versionOnly) throw new DOMException("fixture timeout", "AbortError");
        data = {
          memoryVersion: mode === "deleted" && body.versionOnly ? "memory-v2" : "memory-v1",
          contextText: body.versionOnly ? "" : "已核验的记忆",
        };
      }
      if (url.endsWith("/billing/charge") && !body.dryRun) charged++;
      return new Response(JSON.stringify({ errCode: 0, data }));
    };
    const api = { config: cfg, on: () => {}, runtime: { channel: {
      routing: { resolveAgentRoute: () => ({ agentId, matchedBy: "binding" }) },
      reply: { dispatchReplyWithBufferedBlockDispatcher: async ({ dispatcherOptions, ctx }: any) => {
        lastMemory = getInfiaiToolContext()?.memoryContext || "";
        lastSession = ctx.SessionKey;
        await dispatcherOptions.deliver({ text: "可以，我们继续。" }, { kind: "final" });
      } },
    } } };
    const client = { config: { accountId, userID: "voice-owner", chatApiAddr: "http://voice-test.invalid" }, gatewayConfig: cfg };
    const call = (turnID: string) => processVoiceCallTurn(api, client as any, {
      accountId, ownerUserID: "voice-owner", agentID: "default", callerUserID: "voice-visitor",
      subscriberUserID: "voice-visitor", callID: "call-1", turnID, text: "你好",
      deferBillingUntilPlayback: true,
    });

    const degraded = await call("degraded");
    assert.equal(degraded.replyText, "可以，我们继续。");
    assert.equal(degraded.voiceMemoryDegraded, true);
    assert.equal(lastMemory, "");
    const isolatedSession = lastSession;
    assert.ok(degraded.voiceModelUsage);

    mode = "deleted";
    const invalidated = await call("deleted");
    assert.equal(invalidated.voiceFailure, "memory_unavailable");
    assert.equal(invalidated.replyText, "");
    assert.equal(invalidated.voiceModelUsage, undefined);
    assert.notEqual(lastSession, isolatedSession);
    assert.equal(lastMemory, "已核验的记忆");

    mode = "available";
    const normal = await call("normal");
    assert.equal(normal.replyText, "可以，我们继续。");
    assert.equal(normal.voiceMemoryVersion, "memory-v1");
    assert.ok(normal.voiceModelUsage);
    assert.equal(charged, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
