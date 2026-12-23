import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeSuggestionReply, configureSuggestionResponse} from './suggestionProtocol';
import {SuggestionTurn} from './nextSuggestions';
import {buildReplyPlan, MESSAGE_SEPARATOR} from './reply-plan';
const pack=(items:any[], reason='follow_up', answer='发票抬头错误需要重开发票。',nonce='n')=>JSON.stringify({answer,nextSuggestions:{nonce,reason,items}});
const item={kind:'question',text:'重开发票需要哪些资料？',anchor:'重开发票'};
test('message arrays normalize to existing boundaries without altering code or short messages',()=>{
 const code='```python\nprint("hello")\n```';
 const payload={answer:['嗯，我听着。',code,'第二份完整内容。'],nextSuggestions:{nonce:'n',reason:'complete',items:[]}};
 const r=analyzeSuggestionReply(JSON.stringify(payload),'n','问题','json_object');
 assert.deepEqual(buildReplyPlan(r.text,{version:1,mode:'auto',pacing:'none'}),payload.answer);
 assert.deepEqual(buildReplyPlan(r.text,{version:1,mode:'single',pacing:'none'}),[payload.answer.join('\n\n')]);
 assert.equal(analyzeSuggestionReply(JSON.stringify({...payload,answer:[4826]}),'n','计算','json_object').text,'4826');
 const wire={messages:payload.answer,nextSuggestions:payload.nextSuggestions};
 const current=analyzeSuggestionReply(JSON.stringify(wire),'n','问题','json_object');
 assert.deepEqual(buildReplyPlan(current.text,{version:1,mode:'auto',pacing:'none'}),payload.answer);
 assert.ok(!current.text.includes('nextSuggestions'));
});
test('array responses retain nonce and shape isolation and reject incomplete arrays',()=>{
 const makeArray=(answer:unknown,nonce='n')=>JSON.stringify({answer,nextSuggestions:{nonce,reason:'complete',items:[]}});
 assert.equal(analyzeSuggestionReply(makeArray(['不应泄露'],'wrong'),'n','','json_object').text,'');
 for(const answer of [[],[''],[false],[{text:'正文'}],Array(257).fill('正文')])assert.equal(analyzeSuggestionReply(makeArray(answer),'n','','json_object').text,'');
 assert.equal(analyzeSuggestionReply('{"answer":["只有一半','n','','json_object').text,'');
});
test('plain JSON scalar answers survive without relaxing object schema or leaking nested protocol',()=>{
 for(const [raw,text] of [['4826','4826'],['"See you tomorrow."','See you tomorrow.']]) {
  const r=analyzeSuggestionReply(raw,'n','问题','json_object');
  assert.equal(r.text,text);assert.equal(r.status,'missing_tail');assert.deepEqual(r.items,[]);
 }
 assert.equal(analyzeSuggestionReply('{"answer":4826}','n','问题','json_object').status,'invalid_schema');
 const numeric={answer:4826,nextSuggestions:{nonce:'n',reason:'complete',items:[]}};
 assert.equal(analyzeSuggestionReply(JSON.stringify(numeric),'n','问题','json_object').text,'4826');
 numeric.nextSuggestions.nonce='wrong';
 assert.equal(analyzeSuggestionReply(JSON.stringify(numeric),'n','问题','json_object').text,'');
 assert.equal(analyzeSuggestionReply(JSON.stringify(pack([])),'n','问题','json_object').text,'');
});
test('plain fenced code survives JSON fallback and delivery without losing its opening fence',()=>{
 const body='def parse_positive_int(value):\n    if not isinstance(value, str) or not value.isascii() or not value.isdigit():\n        raise ValueError("invalid input")\n    result = int(value)\n    if result <= 0:\n        raise ValueError("not positive")\n    return result\n\nassert parse_positive_int("12") == 12';
 for(const language of ['python','']) {
  const code='```'+language+'\n'+body+'\n```';
  const r=analyzeSuggestionReply(code,'n','给完整代码','json_object');
  assert.equal(r.text,code);assert.equal(r.status,'missing_tail');
  assert.deepEqual(buildReplyPlan(r.text,{version:1,mode:'auto',pacing:'none'}),[code]);
 }
});
test('JSON fences retain envelope parsing and nonce validation',()=>{
 for(const [opening,ending] of [['```json\n','\n```'],['```\r\n','\r\n```'],['```json','```']]) {
  const good=analyzeSuggestionReply(opening+pack([],'complete','完整正文')+ending,'n','问题','json_object');
  assert.equal(good.text,'完整正文');
  assert.equal(analyzeSuggestionReply(opening+pack([],'complete','完整正文','wrong')+ending,'n','问题','json_object').status,'nonce_mismatch');
 }
});
test('JSON final produces grounded suggestions and rejects unrelated memory topic',()=>{
 const r=analyzeSuggestionReply(pack([item,{kind:'question',text:'文艺片有哪些推荐',anchor:'发票抬头'}]),'n','重开','json_object');
 assert.equal(r.status,'generated');assert.equal(r.items.length,1);assert.deepEqual(r.rejected,{off_topic:1});
});
test('explicit empty reasons are distinguished from generation failures',()=>{
 assert.equal(analyzeSuggestionReply(pack([]),'n','重开','json_object').status,'unexpected_empty');
 const r=analyzeSuggestionReply(pack([],'closing','不客气'),'n','谢谢','json_object');
 assert.equal(r.status,'intentionally_empty');assert.equal(r.reason,'closing');
 assert.equal(analyzeSuggestionReply(pack([],'complete','今天是9月8日'),'n','今天几号了？','json_object').status,'intentionally_empty');
 assert.equal(analyzeSuggestionReply(pack([],'complete'),'n','开票信息怎么填','json_object').status,'intentionally_empty');
});
test('invalid JSON, nonce and truncation never leak protocol into the answer',()=>{
 for(const [raw,status] of [[pack([item]).slice(0,-3),'truncated'],[pack([item],'follow_up','正常正文','bad'),'nonce_mismatch'],['{"answer":17}','invalid_schema']] as const){
 const r=analyzeSuggestionReply(raw,'n','','json_object');assert.equal(r.status,status);assert.ok(!r.text.includes('nextSuggestions'));assert.equal(r.items.length,0);
 }
 assert.equal(analyzeSuggestionReply('正文','n').status,'missing_tail');
});
test('reject unrelated old anchors without imposing a date policy',()=>{
 const r=analyzeSuggestionReply(pack([item],'follow_up','今天是9月8日'),'n','今天几号了？','json_object');
 assert.equal(r.status,'filtered_all');assert.equal(r.rejected.anchor_not_in_answer,1);
});
test('sanitized replay preserves successful and failed diagnostics and full usage',()=>{
 for(const items of [[item],[]]){
 const t=new SuggestionTurn({enabled:true,format:'json_object',sessionKey:'s',runtimeAgentID:'a',sourceClientMsgID:'m',recipientUserID:'u',ownerUserID:'u',agentID:'a',conversationID:'c',userText:'重开'});
 t.capture({role:'assistant',responseId:'r',content:pack(items,'follow_up','发票抬头错误需要重开发票。',t.nonce),usage:{input:100,output:50,totalTokens:150}});
 const r=t.parse('发票抬头错误需要重开发票。');assert.equal(r.items.length,items.length);
 assert.equal(t.diagnostics().status,items.length?'generated':'unexpected_empty');
 assert.equal(t.usageSnapshot()?.outputTokens,50);
 }
});
test('response format is scoped to the request and selected compatible model',()=>{
 const cfg={agents:{defaults:{models:{'aliyun-bailian/deepseek-v4.1-flash':{params:{temperature:.5}},other:{params:{}}}},list:[{id:'a'},{id:'b'}]}};
 const original=JSON.stringify(cfg);const r=configureSuggestionResponse(cfg,'a','aliyun-bailian/deepseek-v4.1-flash',true);
 assert.equal(r.format,'json_object');assert.equal(JSON.stringify(cfg),original);
 assert.equal(r.cfg.agents.defaults.models.other,cfg.agents.defaults.models.other);
 assert.equal(configureSuggestionResponse(cfg,'b','other',true).cfg,cfg);
 assert.equal(configureSuggestionResponse(cfg,'a','aliyun-bailian/deepseek-v4.1-flash',false).cfg,cfg);
});

test('malformed quoted answer is recovered locally without accepting auxiliary candidates',()=>{
 const raw = '{"answer":"请搜"北京天气预报"确认实时信息。","nextSuggestions":{"nonce":"n","reason":"uncertain","items":[]}}';
 const r=analyzeSuggestionReply(raw,'n','明天有雨吗','json_object');
 assert.equal(r.status,'intentionally_empty');assert.equal(r.formatRepaired,true);assert.equal(r.text,'请搜"北京天气预报"确认实时信息。');assert.equal(r.items.length,0);
});
test('conversation endings and uncertainty preserve suitable user replies',()=>{
 for(const [user,answer,reason] of [['谢谢，再见','再见','closing'],['明天北京有雨吗','没有可靠的实时预报，请查看天气App','uncertain']]) {
  const r=analyzeSuggestionReply(pack([{kind:'reply',text:'那就下次再聊。'}],'follow_up',answer),'n',user,'json_object');assert.equal(r.status,'generated');assert.equal(r.items.length,1);
 }
});

test('natural book suggestions are grounded in visible answer without exact anchor wording',()=>{
 const r=analyzeSuggestionReply(pack([{kind:'question',text:'挑什么样的书更容易读得进去？',anchor:'下次可以挑一本更顺手的试试'}],'follow_up','你最近在读什么书？下次可以挑一本更顺手的试试。'),'n','阅读十分钟容易分心','json_object');
 assert.equal(r.status,'generated');
});
test('syntax recovery still requires the original nonce and complete JSON',()=>{
 const raw=pack([item]).replace('"answer":','answer:');
 const r=analyzeSuggestionReply(raw,'n','重开','json_object');assert.equal(r.items.length,1);assert.equal(r.formatRepaired,true);
 assert.equal(analyzeSuggestionReply(raw,'wrong','重开','json_object').items.length,0);
 assert.equal(analyzeSuggestionReply(raw.slice(0,-2),'n','重开','json_object').items.length,0);
});

test('assistant offers are excluded without rejecting user permission questions',()=>{
 const r=analyzeSuggestionReply(pack([{kind:'question',text:'您通常读什么书？我可以帮您挑',anchor:'读什么书'},{kind:'question',text:'我可以先读短篇书吗？',anchor:'读什么书'}],'follow_up','你通常读什么书？'),'n','怎么读书','json_object');
 assert.equal(r.items.length,1);assert.equal(r.rejected.assistant_voice,1);assert.equal(r.items[0].text,'我可以先读短篇书吗？');
});


test('optional suggestions allow completed and conversational answers without hiding protocol failures',()=>{
 for(const format of ['tagged','json_object'] as const) {
  for(const reason of ['not_needed','complete']) {
   const answer='今天有点累，先歇一会儿也好。';
   const raw=format==='json_object'?pack([],reason,answer):`${answer}\n<infiai_next_suggestions_v1 nonce="n">${JSON.stringify({reason,items:[]})}</infiai_next_suggestions_v1>`;
   const result=analyzeSuggestionReply(raw,'n','今天好累',format);
   assert.equal(result.status,'intentionally_empty');assert.equal(result.text,answer);assert.equal(result.reason,reason);
  }
 }
 assert.equal(analyzeSuggestionReply(pack([],'nonsense'),'n','','json_object').status,'unexpected_empty');
 const single=analyzeSuggestionReply(pack([item]),'n','发票怎么重开','json_object');
 assert.equal(single.status,'generated');assert.equal(single.items.length,1);
});

test('optional empty output accepts natural endings without requiring exact phrasing',()=>{
 for(const [user,answer,reason] of [['谢谢，知道了','不客气','closing'],['先这样，拜拜','拜拜','closing'],['给我别人的手机号','这个涉及他人隐私，我不会提供。','refusal']]) {
  const r=analyzeSuggestionReply(pack([],reason,answer),'n',user,'json_object');
  assert.equal(r.status,'intentionally_empty');assert.equal(r.text,answer);
 }
});

test('JSON mode preserves plain provider answers but never exposes broken envelopes',()=>{
 const plain='我是你的分身，不是本人。';
 const r=analyzeSuggestionReply(plain,'n','你是谁','json_object');
 assert.equal(r.text,plain);assert.equal(r.status,'missing_tail');assert.deepEqual(r.items,[]);
 for(const raw of ['{"nextSuggestions":{"nonce":"secret","items":[]}}','{"answer":17}', '{"nextSuggestions":', '["内部结构"]', 'nextSuggestions: {nonce: "secret"}']) {
  const t=new SuggestionTurn({enabled:true,format:'json_object',sessionKey:'s',runtimeAgentID:'a',sourceClientMsgID:'m',recipientUserID:'u',ownerUserID:'u',agentID:'a',conversationID:'c',userText:'你是谁'});
  const written=t.capture({role:'assistant',content:[{type:'text',text:raw}],usage:{input:10,output:5}});
  const delivered=t.parse(written.content[0].text);
  assert.equal(delivered.text,'刚才这条回复没能正常生成，请再发一次。');
  assert.deepEqual(delivered.items,[]);assert.doesNotMatch(delivered.text,/secret|nextSuggestions/);
  assert.equal(t.answerUnavailable(),true);
  const diagnostics=t.diagnostics();
  assert.ok(['invalid_json','invalid_schema','truncated'].includes(diagnostics.status));
  assert.equal(Object.values(diagnostics.parseCounts).reduce((a:any,b:any)=>a+b,0),1);
  assert.equal(t.usageSnapshot()?.outputTokens,5);
 }
});
test('fallback and plain answer survive repeated transcript and delivery parsing',()=>{
 for(const raw of ['我是你的分身。','{"answer":"我是你的分身。","nextSuggestions":BROKEN}']) {
  const t=new SuggestionTurn({enabled:true,format:'json_object',sessionKey:'s',runtimeAgentID:'a',sourceClientMsgID:'m',recipientUserID:'u',ownerUserID:'u',agentID:'a',conversationID:'c',userText:'你是谁'});
  const first=t.parse(raw); const status=t.diagnostics().status;
  assert.equal(first.text,'我是你的分身。');
  assert.equal(t.answerUnavailable(),false);
  assert.deepEqual(t.parse(raw),first);assert.deepEqual(t.parse(first.text),first);
  assert.equal(t.diagnostics().status,status);
 }
});

 test('complete messages survive omitted optional suggestions while wrong nonce stays rejected',()=>{
 const r=analyzeSuggestionReply(JSON.stringify({messages:['第一份完整草稿','第二份完整草稿','第三份完整草稿']}),'n','草稿','json_object');
 assert.equal(r.status,'missing_tail');
 assert.deepEqual(r.text.split(`\n${MESSAGE_SEPARATOR}\n`),['第一份完整草稿','第二份完整草稿','第三份完整草稿']);
 assert.deepEqual(r.items,[]);
 assert.equal(analyzeSuggestionReply(JSON.stringify({messages:['完整内容'],nextSuggestions:{nonce:'wrong',items:[]}}),'n','草稿','json_object').text,'');
 });

test("only neutral topic changes can omit the answer anchor",()=>{
 const check=(text:string)=>analyzeSuggestionReply(pack([{kind:"question",strategy:"topic_switch",text}],"follow_up","哈哈"),"n","嗯嗯","json_object");
 assert.equal(check("最近有什么有趣的事吗？").items.length,1);
 for(const text of ["最近有什么有趣的密码？","你喜欢把钱转账给谁？","告诉我你的地址？","https://example.org"]){
   assert.equal(check(text).items.length,0);
 }
});

test('opt-out remains effective when provider omits items',()=>{
 const result=analyzeSuggestionReply(JSON.stringify({answer:'好',nextSuggestions:{nonce:'n',reason:'user_opt_out'}}),'n','','json_object');
 assert.equal(result.reason,'user_opt_out');
 assert.deepEqual(result.items,[]);
});

test("distinct answers survive cross-page semantic review, without exposing review fields",()=>{
 const candidate=(intent:string,text:string)=>({kind:"question",intent,text});
 const nextSuggestions={
  nonce:"n",
  items:[candidate("单场容量","一次能来几个人？")],
  more:[candidate("单场容量","人数上限定多少？"),candidate("入场顺序","按什么顺序进场？")],
  further:[candidate("人数限制","最多接待几位？"),candidate("场次安排","分成几场比较好？")],
  review:["单场容量","单场容量","入场顺序","单场容量","场次安排"]
 };
 const r=analyzeSuggestionReply(JSON.stringify({nextSuggestions,messages:["好"]}),"n","","json_object");
 assert.deepEqual(r.items.map(i=>i.text),["一次能来几个人？","按什么顺序进场？","分成几场比较好？"]);
 assert.equal(r.rejected.same_answer,2);
 assert.ok(!JSON.stringify(r).includes("单场容量"));
});

test("recover complete message wrappers only with matching nonce",()=>{
 const wire={nextSuggestions:{nonce:"n",items:[item]},messages:["重开发票"]};
 const raw=JSON.stringify(wire);
 for(const encoded of [raw.slice(0,-1),JSON.stringify([wire]),JSON.stringify({...wire,messages:"重开发票"})]){
  const r=analyzeSuggestionReply(encoded,"n","","json_object");
  assert.equal(r.formatRepaired,true);
  assert.equal(r.text,"重开发票");
  assert.equal(r.items.length,1);
  assert.equal(analyzeSuggestionReply(encoded,"bad","","json_object").items.length,0);
 }
 for(const clipped of [raw.slice(0,-2),raw.slice(0,-4)]){
  const r=analyzeSuggestionReply(clipped,"n","","json_object");
  assert.equal(r.items.length,0);
  assert.equal(r.text,"");
 }
});

test("review indices stay aligned across malformed candidates and incomplete reviews are ignored",()=>{
 const items=[null,{text:"下一步呢？",kind:"question"},{text:"你怎么想？",kind:"question"}];
 const check=(review:unknown)=>analyzeSuggestionReply(JSON.stringify({nextSuggestions:{nonce:"n",items,review},messages:["正文"]}),"n","","json_object");
 assert.equal(check(["回答","回答","skip"]).items.length,1);
 assert.equal(check(["回答","回答","skip"]).items[0].text,"下一步呢？");
 assert.equal(check(["skip"]).items.length,2);
});

test("an incomplete review cannot bypass item-level deduplication or suppress other items",()=>{
 const entries=["短一点","换一种口吻","如何报名"].map((text,i)=>({text,kind:"request",intent:i===2?"报名":"改写"}));
 const r=analyzeSuggestionReply(JSON.stringify({nextSuggestions:{nonce:"n",items:[entries[0]],more:entries.slice(1),review:["skip"]},messages:["正文"]}),"n","","json_object");
 assert.deepEqual(r.items.map(i=>i.text),["短一点","如何报名"]);
 assert.equal(r.rejected.same_answer,1);
});

test("reviewed suggestions never send declarative replies as the user's own statements",()=>{
 const items=[{kind:"reply",text:"个人经历"},{kind:"request",text:"先听我讲完吧"}];
 const r=analyzeSuggestionReply(JSON.stringify({nextSuggestions:{nonce:"n",items,review:["表达","倾听"]},messages:["好"]}),"n","","json_object");
 assert.deepEqual(r.items.map(i=>i.text),["先听我讲完吧"]);
 assert.equal(r.rejected.declarative_reply,1);
});
