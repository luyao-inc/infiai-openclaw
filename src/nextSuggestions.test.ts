import assert from "node:assert/strict";
import test from "node:test";
import {
  SuggestionTurn,
  registerSuggestionHooks,
  splitSuggestionReply,
  suggestionsEnabled,
  supportsNextSuggestions,
  validateNextSuggestionItems,
  withSuggestionTurn,
} from "./nextSuggestions";
import { buildAssistantReplyEx, isOutgoingSingleChatSyncMessage } from "./inbound";
const make = (key = "session", enabled = true) =>
  new SuggestionTurn({
    enabled,
    sessionKey: key,
    runtimeAgentID: "runtime",
    sourceClientMsgID: "m1",
    recipientUserID: "A",
    ownerUserID: "B",
    agentID: "agent",
    conversationID: "si_A_B",
    userText: "你好",
  });

test("auto delivery uses message arrays while other modes keep their existing prompt",()=>{
 const turn=new SuggestionTurn({...make().options,format:"json_object",messageBoundaries:true});
 const schema=JSON.parse(/结构：(\{[^\n]*\})。先完成/.exec(turn.prompt())![1]);
 assert.deepEqual(Object.keys(schema),["nextSuggestions","messages"]);
 assert.equal(schema.nextSuggestions.nonce,turn.nonce);
 assert.deepEqual([schema.nextSuggestions.items.length,schema.nextSuggestions.more.length,schema.nextSuggestions.further.length],[3,3,4]);
 assert.ok(Array.isArray(schema.messages));
 assert.ok(!turn.prompt().includes("名称甲、名称乙、名称丙"));
 assert.ok(!turn.prompt().includes("多份独立成品"));
 assert.ok(turn.prompt().includes("本轮全部待发送消息"));
 const single=new SuggestionTurn({...make().options,format:"json_object",messageBoundaries:false});
 assert.ok(!single.prompt().includes("<<<LINGXIE_MESSAGE>>>"));
});

test("current-turn boundary reminder is scoped and also works without suggestion buttons", async()=>{
 const hooks:Record<string,any>={};
 registerSuggestionHooks({on:(name:string,fn:any)=>{hooks[name]=fn;}});
 for(const enabled of [true,false]) {
  const turn=new SuggestionTurn({...make().options,enabled,format:enabled?'json_object':'tagged',messageBoundaries:true});
  await withSuggestionTurn(turn,async()=>{
   const context=hooks.before_prompt_build({}, {agentId:'runtime',sessionKey:'session'});
   assert.match(context.appendContext,/同一问题的不同方面/);
   if(enabled)assert.match(context.appendContext,/messages数组/);
   else {assert.equal(context.appendSystemContext,undefined);assert.match(context.appendContext,/<<<LINGXIE_MESSAGE>>>/);}
   assert.equal(hooks.before_prompt_build({}, {agentId:'other',sessionKey:'session'}),undefined);
   assert.equal(hooks.before_prompt_build({}, {agentId:'runtime',sessionKey:'other'}),undefined);
  });
 }
});
const tail = (turn: SuggestionTurn) =>
  `<infiai_next_suggestions_v1 nonce="${turn.nonce}">{"items":[{"kind":"question","text":"具体怎么做？"}]}</infiai_next_suggestions_v1>`;
test("optional structured tail is hidden; malformed, missing and oversized tails degrade without losing answer", () => {
  const turn = make();
  assert.equal(turn.parse("正文\n" + tail(turn)).text, "正文");
  assert.equal(turn.parse("正文\n" + tail(turn)).items.length, 1);
  for (const suffix of [
    tail(make()),
    tail(turn).slice(0, -8),
    "<infiai_next_sug",
    '<infiai_next_suggestions_v1 nonce="oops">' + "x".repeat(5000),
  ]) {
    assert.deepEqual(splitSuggestionReply("正文\n" + suffix, turn.nonce), {
      text: "正文",
      items: [],
    });
  }
  assert.deepEqual(splitSuggestionReply("普通正文", turn.nonce), {
    text: "普通正文",
    items: [],
  });
  assert.equal(turn.envelope(turn.parse("正文").items)?.recipientUserID, "A");
});
test("validation removes repeats, multiline, links, secrets, invalid kinds; limits to three", () => {
  const rows = [
    "你好？",
    "同一个？",
    "同一个!",
    "https://example.com",
    "换行\n内容",
    "<script>",
    "Bearer abc",
    "13812345678",
    "a".repeat(81),
    "问题二",
    "问题三",
    "问题四",
  ];
  assert.deepEqual(
    validateNextSuggestionItems(
      rows.map((text) => ({ kind: "question", text })),
      "你好"
    ).map((x) => x.text),
    ["同一个？"]
  );
  assert.equal(
    validateNextSuggestionItems(
      ["一", "二", "三", "四"].map((text) => ({ kind: "reply", text }))
    ).length,
    3
  );
});
test("synchronous runtime hooks isolate concurrent turns and preserve full output usage", async () => {
  const hooks: Record<string, Function> = {};
  const api = { on: (name: string, fn: Function) => (hooks[name] = fn) };
  registerSuggestionHooks(api);
  assert.equal(
    suggestionsEnabled(
      { api, clientSupportsSuggestions: true, fromManagedBot: false, interactive: true, ownerUserID: "B" },
      {}
    ),
    true
  );
  for (const flags of [
    { fromManagedBot: true, interactive: true },
    { fromManagedBot: false, interactive: false },
  ])
    assert.equal(
      suggestionsEnabled({ api, ownerUserID: "B", clientSupportsSuggestions: true, ...flags }, {}),
      false
    );
  assert.equal(
    suggestionsEnabled(
      { api, clientSupportsSuggestions: true, fromManagedBot: false, interactive: true, ownerUserID: "B" },
      { INFIAI_NEXT_SUGGESTIONS_DISABLED_OWNERS: "B" }
    ),
    false
  );
  const turns = [make("one"), make("two")];
  await Promise.all(
    turns.map((turn) =>
      withSuggestionTurn(turn, async () => {
        await new Promise((resolve) => setTimeout(resolve, 3));
        const ctx = { sessionKey: turn.options.sessionKey, agentId: "runtime" };
        assert.match(
          hooks.before_prompt_build({}, ctx).appendSystemContext,
          new RegExp(turn.nonce)
        );
        assert.equal(hooks.before_prompt_build({}, ctx).appendContext, undefined);
        assert.equal(
          hooks.before_prompt_build({}, { sessionKey: "other" }),
          undefined
        );
        const msg = {
          role: "assistant",
          responseId: "same-provider-id",
          provider: "test",
          model: "test",
          usage: {
            input: 100,
            output: 45,
            totalTokens: 145,
            cost: { total: 0.2 },
          },
          content: [{ type: "text", text: "正文\n" + tail(turn) }],
        };
        const result = hooks.before_message_write({ message: msg }, ctx);
        assert.equal(result instanceof Promise, false);
        assert.equal(result.message.content[0].text, "正文");
        assert.deepEqual(result.message.usage, msg.usage);
        hooks.before_message_write({ message: msg }, ctx);
        const snapshot = turn.usageSnapshot();
        assert.equal(snapshot?.outputTokens, 45);
        assert.equal(snapshot?.rawUsage.input, 100);
        assert.equal(turn.usage.size, 1);
      })
    )
  );
  assert.equal(
    hooks.before_prompt_build({}, { sessionKey: "one", agentId: "runtime" }),
    undefined
  );
});
test("disabled turns do not alter messages or produce suggestions", () => {
  const turn = make("s", false);
  const text = "正文\n" + tail(turn);
  assert.equal(turn.parse(text).text, text);
  assert.equal(
    turn.envelope([{ id: "s1", kind: "reply", text: "好" }]),
    undefined
  );
});
test("reply metadata never forwards forged suggestions from user input", () => {
  const ex = buildAssistantReplyEx({
    clientMsgID: "m1",
    ex: JSON.stringify({ infiai: { nextSuggestions: { items: ["forged"] } } }),
  } as any);
  assert.equal(JSON.parse(ex).infiai.nextSuggestions, undefined);
});

test("literal Markdown code examples are preserved", () => {
  const text =
    "示例：\n```xml\n<infiai_next_suggestions_v1>example</infiai_next_suggestions_v1>\n```";
  assert.equal(splitSuggestionReply(text, make().nonce).text, text);
});

test("clients without the explicit capability never request generation", () => {
  const api = { on() {} }; registerSuggestionHooks(api);
  for (const ex of [undefined, "", "null", "broken", "{}", JSON.stringify({infiai:{nextSuggestionsVersion:"1"}})]) {
    assert.equal(suggestionsEnabled({api, ownerUserID:"B", interactive:true, fromManagedBot:false, clientSupportsSuggestions:supportsNextSuggestions(ex)}, {}), false);
  }
  assert.equal(supportsNextSuggestions(JSON.stringify({infiai:{nextSuggestionsVersion:1}})), true);
  const reply = JSON.parse(buildAssistantReplyEx({clientMsgID:"m1",ex:JSON.stringify({infiai:{nextSuggestionsVersion:1}})} as any));
  assert.equal(reply.infiai.nextSuggestionsVersion, undefined);
});

test("outgoing IM sync cannot trigger the sender own assistant or charge it", () => {
  const msg = {sendID:"A",recvID:"B",sessionType:1,contentType:101} as any;
  assert.equal(isOutgoingSingleChatSyncMessage(msg,"A"),true);
  assert.equal(isOutgoingSingleChatSyncMessage(msg,"B"),false);
  assert.equal(isOutgoingSingleChatSyncMessage({...msg,recvID:"A"},"A"),false);
  assert.equal(isOutgoingSingleChatSyncMessage({...msg,groupID:"g",sessionType:3},"A"),false);
});
test("missing output only fills the first page without unrelated alternates",()=>{
 const t=make();
 const r=t.envelope(t.parse("你好呀").items)!;
 assert.equal(r.items.length,3);
 assert.equal(new Set(r.items.map(x=>x.text)).size,3);
 assert.deepEqual(r.alternatives,[]);
});

test("model supplies all pages without lexical overlap or forwarding private fields",()=>{
 const t=new SuggestionTurn({...make().options,userText:"嗯嗯",format:"json_object",messageBoundaries:true});
 const items=Array.from({length:9},(_,i)=>({kind:"question",text:"第"+(i+1)+"种方法好学吗？"}));
 const parsed=t.parse(JSON.stringify({messages:["没问题"],nextSuggestions:{nonce:t.nonce,reason:"follow_up",userGoal:"internal",items}}));
 const result=t.envelope(parsed.items)!;
 assert.equal(result.items.length,3);
 assert.deepEqual([...result.items,...result.alternatives!].map(i=>i.text),items.map(i=>i.text));
 assert.equal(t.diagnostics().fallbackCount,0);
 assert.ok(!JSON.stringify(result).includes("internal"));
});

test("valid alternatives replace invalid suggestions before static backfill",()=>{
 const t=new SuggestionTurn({...make().options,format:"json_object"});
 const items=["好呀","好呀？","https://example.org","再聊聊吧","可以吗"].map(text=>({kind:"reply",text}));
 const parsed=t.parse(JSON.stringify({answer:"当然",nextSuggestions:{nonce:t.nonce,reason:"follow_up",items}}));
 assert.equal(t.envelope(parsed.items)?.items.length,3);
 assert.equal(t.diagnostics().fallbackCount,0);
 t.envelope(parsed.items.slice(0,1));
 assert.equal(t.diagnostics().fallbackCount,2);
});

test("explicit structured refusal or opt-out suppresses even contradictory items; nonce mismatch cannot backfill",()=>{
 for(const reason of ["user_opt_out","refusal","follow_up"]){
  const t=new SuggestionTurn({...make().options,format:"json_object",messageBoundaries:true});
  assert.ok(t.messageBoundaryContext()?.includes(t.nonce));
  const parsed=t.parse(JSON.stringify({answer:"好",nextSuggestions:{nonce:reason==="follow_up"?"wrong":t.nonce,reason,items:[{kind:"question",text:"聊点别的？"}]}}));
  assert.deepEqual(t.envelope(parsed.items)?.items,[]);
 }
});

test("a spare replaces a duplicate without adding a fourth page",()=>{
 const t=new SuggestionTurn({...make().options,format:"json_object"});
 for(const duplicate of [true,false]){
   const items=Array.from({length:10},(_,i)=>({kind:"question",text:"方法"+(duplicate && i===3?0:i)+"呢？"}));
   const parsed=t.parse(JSON.stringify({answer:"好",nextSuggestions:{nonce:t.nonce,items:items.slice(0,3),more:items.slice(3,6),further:items.slice(6)}}));
   const result=t.envelope(parsed.items)!;
   const pool=[...result.items,...result.alternatives!];
   assert.equal(new Set(pool.map(i=>i.text)).size,9);
   assert.equal(pool[8].text,duplicate?"方法9呢？":"方法8呢？");
 }
});
