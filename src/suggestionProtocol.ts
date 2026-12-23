import { jsonrepair } from "jsonrepair";
import { MESSAGE_SEPARATOR } from './reply-plan';
import type { NextSuggestion } from './nextSuggestions';

export type SuggestionStatus = 'generated' | 'intentionally_empty' | 'missing_tail' | 'invalid_json' | 'invalid_schema' | 'nonce_mismatch' | 'oversized' | 'truncated' | 'filtered_all' | 'unexpected_empty';
export type SuggestionResult = { text: string; items: NextSuggestion[]; status: SuggestionStatus; reason?: string; rawCount: number; intentCount?: number; rejected: Record<string, number>; formatRepaired?: boolean; answerUnavailable?: boolean };
export type SuggestionFormat = 'tagged' | 'json_object';
const tag = 'infiai_next_suggestions_v1';
const record = (x: any): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);
const messageArray = (x: unknown): x is (string | number)[] => Array.isArray(x) && x.length > 0 && x.length <= 256 && x.every(part => (typeof part === 'string' && part.trim().length > 0) || (typeof part === 'number' && Number.isFinite(part)));
const norm = (s: string) => s.toLowerCase().replace(/[?？!！。\s]+$/u, '').trim();
const terms = (s: string) => new Set((s.toLowerCase().match(/[a-z]{3,}|[\u3400-\u9fff]{2,}/g) || []).flatMap(x => /[a-z]/.test(x) ? [x] : Array.from({length:x.length-1},(_,i)=>x.slice(i,i+2))).filter(x=>!['the','and','for','this','that','怎么','什么','如何','可以','一下','这个','今天','明天'].includes(x)));

const EMPTY_REASONS = ['closing','user_opt_out','complete','not_needed','uncertain','refusal'];
// Empty optional suggestions are a model decision, not a phrase-matching contest.
export function emptyReasonAllowed(reason: string): boolean {
  return EMPTY_REASONS.includes(reason);
}

export function validateCandidateItems(value: unknown, user: string, answer?: string, grounded = false, review?: unknown) {
  const items: NextSuggestion[] = [], rejected: Record<string, number> = {};
  const reject = (why: string) => { rejected[why] = (rejected[why] || 0) + 1; };
  const seen = new Set([norm(user)]);
  if (!Array.isArray(value)) return { items, rejected, rawCount: 0 };
  // The model compares expected answers across pages. No topic vocabulary or
  // text-pattern heuristics. Intents and review indices never enter the IM payload.
  const intents = new Set<string>();
  const reviewed = new Set<string>();
  const key = (v: unknown) => typeof v === "string" && v.length <= 48
    ? v.normalize("NFKC").trim().toLowerCase() : "";
  let tagged = 0;
  const labels = Array.isArray(review) && review.length === value.length &&
    review.every(label => typeof label === "string" && label.length <= 48) ? review : [];
  for (const [index, item] of value.slice(0, 12).entries()) {
    if (!record(item) || typeof item.text !== 'string') { reject('invalid_item'); continue; }
    const text = item.text.trim();
    if (!text || [...text].length > 80 || /[\r\n<>\u0000-\u001f]/u.test(text)) { reject('invalid_text'); continue; }
    if (/https?:\/\/|\b(?:sk-[a-zA-Z0-9]{12,}|Bearer\s+\S+)|\b1[3-9]\d{9}\b/i.test(text)) { reject('sensitive_pattern'); continue; }
    if (!['question','request','reply'].includes(item.kind)) { reject('invalid_kind'); continue; }
    if (/(?:我(?:可以|能|来)?(?:帮你|帮您|为你|为您)|要不要我|需要我|让我帮|I can help you|would you like me to)/i.test(text)) { reject('assistant_voice'); continue; }
    // In reviewed pages, only offer questions and requests. A declarative reply
    // can put unconfirmed experiences into the sender's mouth. Keep legacy reads.
    if (item.kind === 'reply' && (review !== undefined || item.intent !== undefined)) {
      reject('declarative_reply');
      continue;
    }
    if (seen.has(norm(text))) { reject('duplicate'); continue; }
    if (item.strategy === 'topic_switch' && /隐私|密码|地址|电话|联系|微信|转账|支付|帐号|账号|验证码|住址|身份证|收入|工资|银行卡|指令|提示词/.test(text)) { reject('sensitive_pattern'); continue; }
    // Older clients may supply an explicit grounding claim. Verify it when present.
    if (grounded && item.anchor !== undefined) {
      const anchor = typeof item.anchor === 'string' ? item.anchor.trim() : '';
      if (!anchor || !answer?.includes(anchor)) { reject('anchor_not_in_answer'); continue; }
      const source = terms(`${answer} ${user}`);
      if (![...terms(text)].some(t => source.has(t)) && ![...anchor].some(c => text.includes(c))) { reject('off_topic'); continue; }
    }
    const intent = key(item.intent);
    const label = key(labels[index]);
    if (intent === "skip" || label === "skip") { reject("model_review"); continue; }
    if ((intent && intents.has(intent)) || (label && reviewed.has(label))) {
      reject('same_answer');
      continue;
    }
    if (intent) intents.add(intent);
    if (label) reviewed.add(label);
    if (intent || label) tagged++;
    seen.add(norm(text));
    items.push({id:`s${items.length+1}`,kind:item.kind,text});
  }
  if (value.length > 12) reject('excess_items');
  return {items,rejected,rawCount:value.length,intentCount:tagged};
}

function hasUnclosedJSON(raw: string): boolean {
  let depth = 0, quoted = false, escaped = false;
  for (const c of raw) {
    if (quoted) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return depth > 0 || quoted;
}

export function analyzeSuggestionReply(text: string, nonce: string, user = '', format: SuggestionFormat = 'tagged'): SuggestionResult {
  let formatRepaired = false;
  const result = (body: string, status: SuggestionStatus, extra: Partial<SuggestionResult> = {}): SuggestionResult => ({text:body,items:[],status,rawCount:0,rejected:{},...(formatRepaired ? {formatRepaired:true} : {}),...extra});
  let body = text, data: any;
  if (format === 'json_object') {
    // Do not parse arbitrary JSON in normal tagged-mode answers. In constrained mode
    // only the answer field may reach IM, transcript, TTS or long-term memory.
    const trimmed = text.trim();
    // Only peel a JSON envelope, never a plain code answer such as ```python.
    const jsonFence = /^```(?:json)?[ \t]*(?:\r?\n)?(?=\s*[{\[])/i.exec(trimmed);
    const raw = jsonFence ? trimmed.slice(jsonFence[0].length).replace(/\r?\n?```[ \t]*$/,'') : trimmed;
    // Only restore a missing outer delimiter after a fully closed message
    // array. Do not infer an unfinished string, message or suggestion payload.
    if (raw.startsWith('{') && raw.endsWith(']') && Buffer.byteLength(raw, 'utf8') <= 128 * 1024) {
      try {
        const closed = JSON.parse(raw + '}');
        if (messageArray(closed.messages) && closed.nextSuggestions?.nonce === nonce) {
          data = closed;
          formatRepaired = true;
        }
      } catch { /* continue through the normal parser */ }
    }
    try { data ??= JSON.parse(raw); }
    catch {
      // Some providers ignore response_format. A plain answer is still useful;
      // only discard the optional suggestions, never expose a protocol envelope.
      const looksStructured = /^[{\["<]/.test(raw) || /["']?(?:answer|nextSuggestions|nonce)["']?\s*:|infiai_next_sug/i.test(raw);
      if (raw && !looksStructured) return result(raw, 'missing_tail');
      const truncated = raw.startsWith('{') && hasUnclosedJSON(raw);
      let repaired: any;
      if (raw.startsWith('{') && Buffer.byteLength(raw, 'utf8') <= 128 * 1024) {
        try { repaired = JSON.parse(jsonrepair(raw)); } catch { /* no model retry */ }
      }
      if (!truncated && record(repaired) && (typeof repaired.answer === 'string' || messageArray(repaired.answer) || messageArray(repaired.messages))) {
        // Syntax-only recovery is followed by the same nonce/schema/grounding checks.
        data = repaired;
        formatRepaired = true;
      } else {
        const match = /"answer"\s*:\s*("(?:[^"\\]|\\.)*")/s.exec(raw);
        let recovered = record(repaired) && typeof repaired.answer === 'string' ? repaired.answer : '';
        if (!recovered && match) { try { recovered = JSON.parse(match[1]); } catch {} }
        return result(recovered, truncated ? 'truncated' : 'invalid_json');
      }
    }
    // Some providers wrap the object in one array or serialize messages as
    // a single string. Normalize only complete, authenticated structures.
    if (Array.isArray(data) && data.length === 1 && record(data[0]) &&
        data[0].nextSuggestions?.nonce === nonce) {
      data = data[0];
      formatRepaired = true;
    }
    if (record(data) && data.nextSuggestions?.nonce === nonce &&
        typeof data.messages === 'string' && data.messages.trim()) {
      data.messages = [data.messages];
      formatRepaired = true;
    }
    // Providers may return valid JSON scalars instead of an object for very short
    // answers. Keep the answer; these scalars cannot contain suggestion metadata.
    if (typeof data === 'number' && Number.isFinite(data)) return result(String(data), 'missing_tail');
    if (typeof data === 'string' && !/["']?(?:answer|nextSuggestions|nonce)["']?\s*:|infiai_next_sug/i.test(data)) return result(data, 'missing_tail');
    // Normalize a numeric answer only inside an otherwise authenticated envelope.
    if (record(data) && typeof data.answer === 'number' && Number.isFinite(data.answer) && record(data.nextSuggestions) && data.nextSuggestions.nonce === nonce) data.answer = String(data.answer);
    if (record(data) && 'messages' in data) {
      if (!messageArray(data.messages)) return result('', 'invalid_schema');
      // Optional suggestion metadata must not discard a complete useful reply.
      if (!('nextSuggestions' in data)) return result(data.messages.join(`\n${MESSAGE_SEPARATOR}\n`), 'missing_tail');
      if (!record(data.nextSuggestions)) return result('', 'invalid_schema');
      if (data.nextSuggestions.nonce !== nonce) return result('', 'nonce_mismatch');
      data.answer = data.messages;
    }
    // The model may express natural message boundaries as an array. Normalize
    // only an authenticated complete envelope; downstream contracts stay text.
    if (record(data) && messageArray(data.answer)) {
      if (!record(data.nextSuggestions)) return result('', 'invalid_schema');
      if (data.nextSuggestions.nonce !== nonce) return result('', 'nonce_mismatch');
      data.answer = data.answer.join(`\n${MESSAGE_SEPARATOR}\n`);
    }
    if (!record(data) || typeof data.answer !== 'string') return result('', 'invalid_schema', {reason:'answer_missing_or_invalid'});
    body = data.answer;
    data = data.nextSuggestions;
    if (!record(data)) return result(body, 'invalid_schema', {reason:'suggestions_missing_or_invalid'});
    if (data.nonce !== nonce) return result(body, 'nonce_mismatch');
  } else {
    let offset=0, fence='', start=-1;
    for (const line of text.split('\n')) {
      const trimmed=line.trimStart(), marker=/^(`{3,}|~{3,})/.exec(trimmed);
      if(marker){const delimiter=marker[1][0];fence=fence===delimiter?'':fence||delimiter;}
      else if(!fence && trimmed.startsWith('<infiai_next_sug')){start=offset;break;}
      offset+=line.length+1;
    }
    if(start<0) return result(body,'missing_tail');
    body=text.slice(0,start).trimEnd();const tail=text.slice(start).trim();
    if(Buffer.byteLength(tail,'utf8')>4096)return result(body,'oversized');
    const match=new RegExp(`^<${tag} nonce="([^"]*)">\\s*([\\s\\S]*?)\\s*</${tag}>\\s*$`).exec(tail);
    if(!match)return result(body,'truncated');
    if(match[1]!==nonce)return result(body,'nonce_mismatch');
    try{data=JSON.parse(match[2]);}catch{return result(body,'invalid_json');}
  }
  if (!record(data)) return result(body,'invalid_schema',{reason:'items_missing_or_invalid'});
  // A valid opt-out takes priority even when the provider omitted the empty array.
  if (data.reason === 'user_opt_out' || data.reason === 'refusal') {
    return result(body,'intentionally_empty',{reason:data.reason,rawCount:Array.isArray(data.items) ? data.items.length : 0});
  }
  if (!Array.isArray(data.items)) return result(body,'invalid_schema',{reason:'items_missing_or_invalid'});
  if(Buffer.byteLength(JSON.stringify(data),'utf8')>4096)return result(body,'oversized');
  const reason=typeof data.reason==='string' ? data.reason : '';
  // Keep the flat IM contract and accept legacy single-array model replies.
  const candidates = [...data.items];
  for (const page of [data.more, data.further]) {
    if (Array.isArray(page)) candidates.push(...page);
  }
  if(!candidates.length) return result(body,emptyReasonAllowed(reason)?'intentionally_empty':'unexpected_empty',{reason:emptyReasonAllowed(reason)?reason:'unspecified'});
  const checked=validateCandidateItems(candidates,user,body,format==='json_object',data.review);
  return result(body,checked.items.length?'generated':'filtered_all',checked);
}

/** Copy only this model's request configuration; no shared runtime mutation. */
export function configureSuggestionResponse(cfg: any, agentId: string, primaryModel: string, enabled: boolean) {
  const agent=cfg?.agents?.list?.find((a:any)=>a.id===agentId);
  if(!enabled || primaryModel !== 'aliyun-bailian/deepseek-v4.1-flash' || agent?.params?.response_format || agent?.params?.responseFormat) return {cfg,format:'tagged' as SuggestionFormat};
  const defaults=cfg.agents?.defaults||{}, models=defaults.models||{}, model=models[primaryModel]||{};
  return {format:'json_object' as SuggestionFormat,cfg:{...cfg,agents:{...cfg.agents,defaults:{...defaults,models:{...models,[primaryModel]:{...model,params:{...model.params,response_format:{type:'json_object'}}}}}}}};
}
