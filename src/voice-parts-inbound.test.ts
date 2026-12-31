import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processInboundMessage } from "./inbound";
import { registerSuggestionHooks } from "./nextSuggestions";
import { registerOpenIMTools } from "./tools";

const legacyParts = ["先说明情况。", "再说明原因。", "补充一个细节。", "最后总结。"];
const legacyEnvelope = (parts: string[]) => JSON.stringify({ messages: parts });
const jsonArtifact = legacyEnvelope(["保留 **双星号** 和 [原始链接](https://example.com)。", "第二项"]);

const envelopeCases: Record<string, {
  output: string;
  expected: string[];
  voice?: "success" | "failure";
  singleMode?: boolean;
  userText?: string;
  supportsSuggestions?: boolean;
  structuredSuggestions?: boolean;
}> = {
  "legacy-voice-with-lead": {
    output: `先说我的看法。『${legacyEnvelope(legacyParts)}`,
    expected: [`先说我的看法。\n${legacyParts[0]}`, ...legacyParts.slice(1)],
    voice: "success",
  },
  "legacy-one-text": {
    output: legacyEnvelope(legacyParts.slice(0, 1)),
    expected: legacyParts.slice(0, 1),
  },
  "legacy-three-text": {
    output: legacyEnvelope(legacyParts.slice(0, 3)),
    expected: legacyParts.slice(0, 3),
  },
  "legacy-four-fallback": {
    output: legacyEnvelope(legacyParts),
    expected: legacyParts,
    voice: "failure",
  },
  "legacy-single-preference": {
    output: legacyEnvelope(legacyParts),
    expected: [legacyParts.join("\n\n")],
    singleMode: true,
    voice: "success",
  },
  "legacy-single-request": {
    output: legacyEnvelope(legacyParts),
    expected: [legacyParts.join("\n\n")],
    userText: "请用一条消息发完",
  },
  "requested-json": {
    output: jsonArtifact,
    expected: [jsonArtifact],
    userText: "只返回包含 messages 字符串数组的 JSON",
    supportsSuggestions: true,
  },
  "structured-suggestions": {
    output: legacyEnvelope(legacyParts),
    expected: legacyParts,
    supportsSuggestions: true,
    structuredSuggestions: true,
  },
  "fenced-json-example": {
    output: "```json\n" + jsonArtifact + "\n```",
    expected: ["```json\n" + jsonArtifact + "\n```"],
    userText: "给我看一个例子",
  },
};

// Real inbound -> planner -> TTS -> SDK delivery; only external services are substituted.
test("voice uses planned parts, silent text fallback, stable IDs and stop checks", async (t) => {
 const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "lingxie-voice-parts-"));
 const originalFetch = globalThis.fetch;
 try {
  await fs.mkdir(path.join(workspace, ".openclaw"));
  await fs.writeFile(path.join(workspace, ".openclaw/workspace-state.json"), JSON.stringify({automationMode:"always",conversationMemoryEnabled:false}));
  const accountId="acc_default__voice-owner__default", agentId="mg_default__voice-owner__default";
  const cfg={agents:{list:[{id:agentId,workspace}]},channels:{infiai:{accounts:{[accountId]:{enabled:true,userID:"voice-owner"}}}},bindings:[{agentId,match:{channel:"infiai",accountId}}]};
  for(const scenario of ["voice", "mixed", "stop", "switch-text", "switch-voice", "during-synthesis", "recovery-voice", "recovery-text", "recovery-failed", "recovery-stop", "recovery-switch", "image-block", "image-duplicate", "image-stop", ...Object.keys(envelopeCases)]){
   await t.test(scenario, async()=>{
    const sent:any[]=[], synthesis:any[]=[], warnings:string[]=[];
    const envelopeCase = envelopeCases[scenario];
    let planned:any[]=[], stopped=false, prompt="", voiceEnabled=envelopeCase
      ? Boolean(envelopeCase.voice)
      : scenario!=="switch-voice"&&scenario!=="recovery-text";
    const tools:any[]=[];
    globalThis.fetch=async(input,init)=>{
     const url=String(input); assert.ok(url.startsWith("http://voice-test.invalid/"),url);
     const body=JSON.parse(String(init?.body||"{}"));
     let data:any={allowed:!stopped,active:false,effectiveMode:voiceEnabled?"voice":"text"};
     if(url.endsWith("/reply-preference/update")){voiceEnabled=body.mode==="voice";data={preferenceMode:body.mode,effectiveMode:voiceEnabled?"voice":"text",version:1};}
     if(url.endsWith("/memory/context")) data={contextText:""};
     if(url.endsWith("/reply-delivery/turn")){
      if(body.action==="plan") planned=body.parts.map((text:string,i:number)=>({text,messageID:`${scenario}-part-${i}`,status:"pending",attempts:1}));
      data={acquired:true,textDelivery:true,voiceReplyEnabled:voiceEnabled,turnID:`turn-${scenario}`,token:"token",enabled:true,config:{version:1,mode:envelopeCase?.singleMode?"single":"auto",pacing:envelopeCase?"none":"natural"},parts:planned,send:true};
     }
     if(url.endsWith("/agent-voice/synthesize")){
      synthesis.push(body);
      if(scenario==="during-synthesis"||scenario==="recovery-switch")voiceEnabled=false;
      if(scenario==="stop"||scenario==="recovery-stop")stopped=true;
      if(envelopeCase?.voice==="failure"||(scenario==="mixed"&&synthesis.length===2)) return new Response(JSON.stringify({errCode:500,errMsg:"ServerInternalError",errDlt:"synthetic provider finish timed out"}),{status:500});
      data={enabled:true,audioURL:"https://example.com/voice.wav",duration:4,transcript:body.text,contentType:"audio/wav"};
     }
     return new Response(JSON.stringify({errCode:0,data}),{status:200});
    };
    const parts=["第一段完整回答。","第二段完整回答。","第三段完整回答。"];
    const model = "aliyun-bailian/deepseek-v4.1-flash";
    const scenarioConfig = envelopeCase?.supportsSuggestions
      ? { ...cfg, agents: { list: [{ id: agentId, workspace, model: { primary: model } }] } }
      : cfg;
    const api={registerTool:(tool:any)=>tools.push(tool),config:scenarioConfig,on:()=>{},logger:{info:()=>{},warn:(s:string)=>warnings.push(s),error:()=>{}},runtime:{channel:{routing:{resolveAgentRoute:()=>({agentId,matchedBy:"binding"})},reply:{dispatchReplyWithBufferedBlockDispatcher:async({ctx,cfg:dispatchConfig,dispatcherOptions}:any)=>{
     prompt=ctx.GroupSystemPrompt;
     if (envelopeCase) {
      if (envelopeCase.supportsSuggestions) {
       assert.deepEqual(
        dispatchConfig.agents.defaults?.models?.[model]?.params?.response_format,
        envelopeCase.structuredSuggestions ? { type: "json_object" } : undefined,
       );
      }
      await dispatcherOptions.deliver({ text: envelopeCase.output }, { kind: "final" });
      return;
     }
     if (scenario.startsWith("image-")) {
      const url = "https://example.com/generated.png";
      await dispatcherOptions.deliver({ mediaUrl: url, mediaUrls: [url] }, { kind: "block" });
      assert.equal(sent.length, 0);
      if (scenario === "image-stop") stopped = true;
      if (scenario === "image-duplicate") await dispatcherOptions.deliver({ mediaUrl: url }, { kind: "final" });
      return;
     }
     if(scenario.startsWith("recovery-")){
      if(!ctx.SessionKey.includes(":ephemeral:recovery:")||scenario==="recovery-failed")throw new Error("400 Input text data may contain inappropriate content.");
      await dispatcherOptions.deliver({text:"你好，很高兴见到你。"},{kind:"final"});return;
     }
     if(scenario.startsWith("switch-")){const result=await tools.find(x=>x.name==="infiai_set_reply_mode").execute("mode-change",{mode:scenario==="switch-text"?"text":"voice",scope:"conversation"});assert.notEqual(result.isError,true);}
     await dispatcherOptions.deliver({text:parts.join("\n<<<LINGXIE_MESSAGE>>>\n")},{kind:"final"});
    }}}}};
    registerSuggestionHooks(api);
    registerOpenIMTools(api);
    const client={config:{accountId,userID:"voice-owner",inboundWhitelist:[],requireMention:true,chatApiAddr:"http://voice-test.invalid"},gatewayConfig:scenarioConfig,sdk:{
     createTextMessage:async(text:string)=>({data:{contentType:101,textElem:{content:text}}}),
     createSoundMessageByURL:async(sound:any)=>({data:{contentType:103,soundElem:sound}}),
     createImageMessageByURL: async () => ({ data: { contentType: 102 } }),
     sendMessage:async(value:any)=>{sent.push(value);return{data:{clientMsgID:value.message.clientMsgID}};},
    }};
    const started=Date.now();
    const sourceText = envelopeCase?.userText ?? (scenario==="switch-text"?"你现在回复我就应该发文字，不要再发语音了":scenario==="switch-voice"?"不要发文字，要发语音":"为什么你一会儿和我文字，一会儿和我语音呢");
    const sourceEx = !envelopeCase || envelopeCase.supportsSuggestions ? JSON.stringify({infiai:{nextSuggestionsVersion:1}}) : "";
    await processInboundMessage(api,client as any,{sendID:scenario.startsWith("recovery-")?"voice-owner":"voice-visitor",recvID:"voice-owner",sessionType:1,contentType:101,textElem:{content:sourceText},clientMsgID:`source-${scenario}`,sendTime:Date.now(),senderPlatformID:5,ex:sourceEx} as any);
    if (envelopeCase) {
     const { expected, voice } = envelopeCase;
     assert.deepEqual(planned.map(part => part.text), expected);
     assert.deepEqual(synthesis.map(body => body.text), voice ? expected : []);
     assert.deepEqual(sent.map(value => value.message.clientMsgID), planned.map(part => part.messageID));
     assert.deepEqual(sent.map(value => value.message.contentType), expected.map(() => voice === "success" ? 103 : 101));
     for (const [index, { message }] of sent.entries()) {
      const ex = JSON.parse(message.ex).infiai;
      assert.equal(ex.partIndex, index);
      assert.equal(ex.partCount, expected.length);
      assert.equal(message.contentType === 103 ? ex.transcript : message.textElem.content, expected[index]);
      assert.doesNotMatch(JSON.stringify(message), /ServerInternalError|synthetic provider|LINGXIE_MESSAGE/);
     }
     if (voice === "failure") assert.equal(warnings.filter(s => s.includes("synthetic provider finish timed out")).length, expected.length);
     return;
    }
    if (scenario.startsWith("image-")) {
     assert.deepEqual(sent.map(x => x.message.contentType), scenario === "image-stop" ? [] : [102]);
     assert.equal(planned.length, 0);
     if (sent.length) assert.equal(JSON.parse(sent[0].message.ex).infiai.conversationReplyTurn, `turn-${scenario}`);
     return;
    }
    if(scenario.startsWith("recovery-")){
     assert.equal(planned.length,0,"recovery must not enqueue normal answer billing or memory");
     assert.equal(sent.length,scenario==="recovery-stop"?0:1);
     assert.equal(synthesis.length,["recovery-text","recovery-failed"].includes(scenario)?0:1);
     if(synthesis.length){assert.equal(synthesis[0].turnID,`turn-${scenario}`);assert.equal(synthesis[0].conversationID,"si_voice-owner_voice-owner");}
     if(sent.length){assert.equal(sent[0].message.contentType,scenario==="recovery-voice"?103:101);assert.equal(JSON.parse(sent[0].message.ex).infiai.messageKind,"model_error");}
     return;
    }
    if(scenario!=="switch-voice"){assert.match(prompt,/本轮已开启语音回复/);assert.match(prompt,/不得断言自己没有发过语音/);}
    assert.match(prompt,/先调用 infiai_set_reply_mode/);
    assert.match(prompt,/LINGXIE_MESSAGE/);
    if(scenario==="stop"){assert.equal(sent.length,0);assert.equal(synthesis.length,1);return;}
    assert.equal(sent.length,3);
    assert.ok(Date.now()-started<1800,"voice must not add text pacing delays");
    if(scenario==="switch-text"||scenario==="during-synthesis"){
     assert.deepEqual(sent.map(x=>x.message.contentType),[101,101,101]);
     assert.equal(synthesis.length,scenario==="switch-text"?0:1);
     assert.deepEqual(sent.map(x=>x.message.textElem.content),parts);
     return;
    }
    assert.deepEqual(synthesis.map(x=>x.text),parts);
    assert.deepEqual(synthesis.map(x=>x.sourceMsgID),planned.map(x=>x.messageID));
    assert.deepEqual(sent.map(x=>x.message.clientMsgID),planned.map(x=>x.messageID));
    assert.deepEqual(sent.map(x=>x.message.contentType),scenario==="mixed"?[103,101,103]:[103,103,103]);
    for(const [i,value] of sent.entries()){
     const ex=JSON.parse(value.message.ex).infiai;
     assert.equal(ex.partIndex,i);assert.equal(ex.partCount,3);
     assert.equal(value.message.contentType===101?value.message.textElem.content:ex.transcript,parts[i]);
     assert.doesNotMatch(JSON.stringify(value.message),/ServerInternalError|synthetic provider|合成失败|降级|timed out/);
    }
    if(scenario==="mixed")assert.ok(warnings.some(s=>s.includes("synthetic provider finish timed out")),"internal details retained");
   });
  }
 } finally {globalThis.fetch=originalFetch;await fs.rm(workspace,{recursive:true,force:true});}
});
