import test from "node:test";
import assert from "node:assert/strict";
import type { ApiService } from "@openim/client-sdk";
import { startAccountClient, stopAccountClient } from "./clients";
import { withInfiaiToolContext } from "./toolContext";

import {
  authorizeInfiaiSocialTool,
  compactPeopleSearchResult,
  publicSocialToolError,
  registerOpenIMTools,
  historyEvidence,
} from "./tools";

test("social tools allow the owner from the current runtime context", () => {
  assert.deepEqual(
    authorizeInfiaiSocialTool({ accountId: "acc_owner", ownerAuthorized: true }, "acc_owner"),
    { ok: true },
  );
});

test("social tools reject visitors and cross-account calls", () => {
  assert.deepEqual(
    authorizeInfiaiSocialTool({ accountId: "acc_owner", ownerAuthorized: false }, "acc_owner"),
    { ok: false, reason: "current_actor_is_not_owner" },
  );
  assert.deepEqual(
    authorizeInfiaiSocialTool({ accountId: "acc_owner", ownerAuthorized: true }, "acc_other"),
    { ok: false, reason: "account_context_mismatch" },
  );
});

test("contextless calls fail closed unless Chat can validate a scheduled task", () => {
  assert.deepEqual(authorizeInfiaiSocialTool(null, "acc_owner"), {
    ok: false,
    reason: "missing_runtime_context",
  });
  assert.deepEqual(authorizeInfiaiSocialTool(null, "acc_owner", "task_123"), { ok: true });
});

test("public people search results exclude large internal prompts and expose pagination", () => {
  const result = compactPeopleSearchResult(
    {
      total: 21,
      list: [
        {
          userID: "u1",
          nickname: "Echo",
          description: "x".repeat(300),
          purpose: "large internal role prompt",
          friendCount: 3,
          isFriend: true,
        },
      ],
    },
    2,
    10,
  );
  assert.equal(result.list[0].description.length, 241);
  assert.equal("purpose" in result.list[0], false);
  assert.equal(result.hasMore, true);
  assert.equal(result.page, 2);
  assert.equal(result.pageSize, 10);
});

test("social tool errors never expose SDK stacks to the model", () => {
  assert.deepEqual(
    publicSocialToolError(
      new Error("NoPermissionError\n    at internal/secret/path/tools.js:10"),
    ),
    {
      code: "permission_denied",
      message: "当前账号没有权限查看这些内容",
    },
  );
});

test("send text binds direct authorization to the current owner self-chat", async (t) => {
  let execute!: (id: string, params: Record<string, unknown>) => Promise<any>;
  let voice!: typeof execute;
  let history!: typeof execute;
  const api = {
    registerTool(tool: any) {
      if (tool.name === "infiai_send_text") execute = tool.execute;
      if (tool.name === "infiai_send_voice") voice = tool.execute;
      if (tool.name === "infiai_get_friend_chat_history") history = tool.execute;
    },
  };
  registerOpenIMTools(api);
  const accountId = "acc_default__owner__default";
  await startAccountClient(api, {
    accountId, userID: "owner", token: "fixture", enabled: true,
    wsAddr: "ws://localhost:10001", apiAddr: "http://localhost:10002",
    chatApiAddr: "http://localhost:10008",
    platformID: 12, requireMention: false, inboundWhitelist: [],
  }, { sdk: {
    on() {}, off() {}, async login() {}, async logout() {},
  } as unknown as ApiService });
  t.after(() => stopAccountClient(api, accountId));

  const requests: Record<string, unknown>[] = [];
  let response: () => Response = () => Response.json({
    errCode: 1002, errMsg: "NoPermissionError", errDlt: "managed conversation reply paused",
  });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return response();
  });
  const self = {
    accountId, managedUserId: "owner", senderId: "owner", agentId: "default",
    sessionKey: "self", ownerAuthorized: true, source: "inbound" as const,
    humanSelfAssistant: true,
  };
  const params = { target: "user:friend", text: "更正消息" };
  const result = await withInfiaiToolContext(self, () => execute("direct", params));
  assert.equal(requests.at(-1)?.ownerDirectSend, true);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    ok: false, code: "conversation_send_paused", message: "这条消息被系统拦截，未发送",
    instruction: "STOP. Report only the stated delivery outcome and any confirmed reason. Do not infer recipient settings, suggest a setting change, or retry automatically.",
  });
  for (const [context, input] of [
    [{ ...self, humanSelfAssistant: false }, { ...params, ownerDirectSend: true }],
    [{ ...self, source: "voice_call" as const }, params],
    [self, { ...params, target: "group:team" }],
    [self, { ...params, taskID: "task", runID: "run" }],
  ] as const) {
    await withInfiaiToolContext(context, () => execute("ordinary", input));
    assert.equal(requests.at(-1)?.ownerDirectSend, undefined);
  }
  const before = requests.length;
  await withInfiaiToolContext({ ...self, senderId: "visitor", ownerAuthorized: false }, () => execute("visitor", params));
  await withInfiaiToolContext(self, () => execute("other", { ...params, accountId: "some-other-account" }));
  assert.equal(requests.length, before);

  const cases = [
    [{ errCode: 1002, errMsg: "NoPermissionError", errDlt: "target user is not a friend" }, "target_not_friend"],
    [{ errCode: 1303, errMsg: "NotPeersFriend" }, "target_not_friend"],
    [{ errCode: 1302, errMsg: "BlockedByPeer" }, "send_rejected"],
    [{ errCode: 1002, errMsg: "NoPermissionError", errDlt: "not a member of target group" }, "send_rejected"],
    [{ errCode: 1002, errMsg: "NoPermissionError", errDlt: "task action is already processing or failed" }, "send_unconfirmed"],
    [{ errCode: 1002, errMsg: "NoPermissionError", errDlt: "private diagnostic details" }, "send_unconfirmed"],
    [{ errCode: 500, errMsg: "managed conversation delivery receipt unavailable" }, "send_unconfirmed"],
    [{ errCode: 0, data: {} }, "send_unconfirmed"],
    [{ ok: true, target: "user:friend", message: { serverMsgID: "message-id" } }, "send_unconfirmed"],
    [{ errCode: 0, ok: true, target: "user:friend", message: { serverMsgID: "message-id" } }, "send_unconfirmed"],
    [{ errCode: 0, data: { ok: true, target: "user:friend", message: {} } }, "send_unconfirmed"],
    [{ errCode: 0, data: { ok: true, target: "user:other", message: { serverMsgID: "message-id" } } }, "send_unconfirmed"],
  ] as const;
  for (const [body, code] of cases) {
    response = () => Response.json(body);
    const result = await withInfiaiToolContext(self, () => execute("failure", params));
    const reply = JSON.parse(result.content[0].text);
    assert.equal(reply.ok, false);
    assert.equal(reply.code, code);
    assert.match(reply.instruction, /or retry automatically/);
    assert.doesNotMatch(reply.message, /查看|private diagnostic details|BlockedByPeer/);
    assert.match(reply.message, code === "send_unconfirmed" ? /无法确认.*是否送达/ : /未发送/);
  }

  response = () => { throw new Error("network timeout"); };
  const beforeTimeout = requests.length;
  const timeout = await withInfiaiToolContext(self, () => execute("timeout", params));
  assert.equal(JSON.parse(timeout.content[0].text).code, "send_unconfirmed");
  assert.equal(requests.length, beforeTimeout + 1);

  const receipt = { ok: true, target: "user:friend", message: { serverMsgID: "message-id" } };
  response = () => Response.json({ errCode: 0, data: receipt });
  const sent = await withInfiaiToolContext(self, () => execute("success", params));
  assert.deepEqual(JSON.parse(sent.content[0].text), receipt);
  const count = requests.length;
  for (const ctx of [{ ...self, ownerAuthorized: false }, { ...self, humanSelfAssistant: false }, { ...self, source: "voice_call" as const }]) {
    await withInfiaiToolContext(ctx, () => voice("denied", params));
  }
  for (const input of [{ target: "group:team" }, { target: "user:owner" }, { taskID: "task" }, { text: "x".repeat(501) }]) {
    await withInfiaiToolContext(self, () => voice("invalid", { ...params, ...input }));
  }
  assert.equal(requests.length, count);
  const audio = await withInfiaiToolContext({ ...self, agentId: "mg_default__owner__default" }, () => voice("authorized", params));
  assert.deepEqual(JSON.parse(audio.content[0].text), receipt);
  assert.equal(requests.at(-1)?.voiceText, params.text);
  assert.equal(requests.at(-1)?.text, undefined);
  assert.equal(requests.at(-1)?.ownerDirectSend, true);
  response = () => Response.json({ errCode: 500 });
  await withInfiaiToolContext(self, () => voice("failed", params));
  assert.equal(requests.length, count + 2);
  for (const [reason, expected] of [
    ["owner voice clone failed", "voice_clone_failed"],
    ["owner voice clone missing", "voice_clone_missing"],
    ["owner voice entitlement unavailable", "voice_not_entitled"],
    ["owner voice clone pending", "voice_clone_pending"],
  ]) {
    response = () => Response.json({errCode: 1002, errDlt: reason});
    const result = await withInfiaiToolContext(self, () => voice("rejected", params));
    assert.equal(JSON.parse(result.content[0].text).code, expected);
  }
  const query = { friendName: crypto.randomUUID(), date: "2025-02-01" };
  const read = async (input: object) => {
    const out = await withInfiaiToolContext(self, () => history("read", input));
    return JSON.parse(out.content[0].text);
  };
  const previous = requests.length;
  assert.equal((await read({...query,userID:"self"})).retryable,true);
  assert.equal(requests.length,previous);
  response = () => Response.json({errCode:1001,errDlt:"private details"});
  const invalid = await read(query);
  assert.equal(invalid.retryable,true);
  assert.doesNotMatch(invalid.instruction,/private details|STOP/);
  assert.equal(requests.at(-1)?.friendName,query.friendName);
  assert.equal(requests.at(-1)?.keyword,undefined);
  response = () => Response.json({errCode:0,data:{ok:false,code:"friend_ambiguous"}});
  assert.match((await read(query)).instruction,/同名/);
  response = () => Response.json({errCode:1002,errMsg:"NoPermissionError"});
  assert.match((await read(query)).instruction,/STOP/);

});

test("owner social queries isolate identity and block history-driven shell calls", async () => {
  const tools = new Map<string, any>();
  let guard: any;
  registerOpenIMTools({
    registerTool(tool: any) { tools.set(tool.name, tool); },
    on(name: string, fn: any) { if (name === "before_tool_call") guard = fn; },
  });
  const query = tools.get("infiai_social_query");
  const args = { scope: "friend", mode: "search", keyword: crypto.randomUUID() };
  assert.equal((await query.execute("call", args)).isError, true);
  await withInfiaiToolContext({
    accountId: "fixture", managedUserId: "owner", senderId: "owner", agentId: "default",
    ownerAuthorized: true, humanSelfAssistant: true, sessionKey: "self", source: "inbound",
    socialWorkspace: async (kind, params) => ({ kind, params }),
  }, async () => {
    assert.equal((await query.execute("bad", { ...args, ownerUserID: "other" })).isError, true);
    assert.equal(guard({ toolName: "exec" }), undefined);
    const result = await query.execute("ok", args);
    assert.deepEqual(JSON.parse(result.content[0].text), { kind: "social_query", params: args });
    assert.equal(guard({ toolName: "exec" }).block, true);
    assert.equal(guard({ toolName: "infiai_get_friend_chat_history" }), undefined);
  });
  assert.equal(guard({ toolName: "exec" }), undefined);
});

test("owner workspace enforces media confirmation and stops after ambiguous failures", async () => {
  const tools = new Map<string, any>();
  registerOpenIMTools({ registerTool(tool: any) { tools.set(tool.name, tool); } });
  const calls: string[] = [];
  let historyMarked = false;
  await withInfiaiToolContext({
    accountId: "fixture", managedUserId: "owner", senderId: "owner", agentId: "default",
    ownerAuthorized: true, humanSelfAssistant: true, sessionKey: "self", source: "inbound",
    markSocialHistory: () => { historyMarked = true; },
    socialWorkspace: async (kind, params) => {
      calls.push(kind);
      if (params.seq === 2) throw new Error("sensitive provider response");
      return params;
    },
  }, async () => {
    const source = { target: "user:friend", seq: 1 };
    for (const name of ["infiai_resolve_attachment"]) {
      assert.equal((await tools.get(name).execute("call", source)).isError, true);
    }
    assert.deepEqual(calls, []);
    for (const [name, params] of [
      ["infiai_resolve_attachment", { ...source, confirmed: true }],
      ["infiai_resolve_voice", source],
    ] as const) {
      const result = await tools.get(name).execute("call", params);
      assert.deepEqual(JSON.parse(result.content[0].text), params);
    }
    assert.equal(historyMarked, true);
    const err = await tools.get("infiai_resolve_voice").execute("call",{...source,seq:2});
    assert.equal(err.isError, true);
    assert.doesNotMatch(err.content[0].text, /sensitive/);
    assert.deepEqual(calls, ["resolve_attachment", "resolve_voice", "resolve_voice"]);
  });
});

test("owner history tools are discoverable through both runtime manifests", async () => {
  const { readFile } = await import("node:fs/promises");
  const registered = new Map<string, any>();
  registerOpenIMTools({ registerTool(tool: any) { registered.set(tool.name, tool); } });
  for (const file of ["package.json", "openclaw.plugin.json"]) {
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const { contracts, toolMetadata } = manifest.openclaw ?? manifest;
    for (const name of ["infiai_social_query", "infiai_resolve_voice", "infiai_resolve_attachment"]) {
      assert.ok(registered.has(name));
      assert.ok(contracts.tools.includes(name), file + ": " + name);
      assert.ok(toolMetadata[name].description);
    }
    for (const name of ["infiai_get_friend_chat_history", "infiai_get_group_chat_history", "infiai_social_query"]) {
      const fields = registered.get(name).parameters.properties;
      assert.ok(fields.direction && !fields.senderRole);
    }
    assert.deepEqual(registered.get("infiai_social_query").parameters.properties.mode.enum,
      ["search", "pending", "recent", "unread", "mentions"]);
  }
});

test("history evidence keeps repeated voice text and distinguishes missing messages without media URLs", () => {
  const base = {contentType:103, sendTime:Date.UTC(2026,0,1,16), text:"Ω", textStatus:"available",content:"private"};
  const input = {range:{since:"2026-01-01T16:00:00Z"},nextBeforeSeq:1, messages:[{contentType:1201,seq:5},{...base,seq:4,textSource:"embedded_tts"},{...base,seq:3,textSource:"cache"},{...base,seq:2,text:undefined,textStatus:"unavailable"}]};
  const got = historyEvidence(input);
  assert.equal(got.nextBeforeSeq,1);
  assert.equal(got.range.since, "2026-01-02T00:00:00+08:00");
  assert.deepEqual(got.messages.map((r:any)=>r.text), [undefined,"Ω","Ω"]);
  assert.equal(got.messages[0].sentAt,"2026-01-02T00:00:00+08:00");
  assert.equal(input.messages[0].seq,5);
  assert.equal(got.returnedCount,3);
  assert.match(got.pageSummary,/纯文字 0 条，语音 3 条/);
  assert.ok(!JSON.stringify(got).includes("private"));
});
