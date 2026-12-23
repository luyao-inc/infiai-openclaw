import { suggestionPool } from "./suggestionPool";
import { aggregateModelUsage } from "./modelUsage";
import { analyzeSuggestionReply, type SuggestionResult, type SuggestionFormat } from "./suggestionProtocol";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { MESSAGE_SEPARATOR, REPLY_BOUNDARY_REMINDER } from "./reply-plan";

export type NextSuggestion = {
  id: string;
  kind: "question" | "request" | "reply";
  text: string;
};
export type NextSuggestions = {
  version: 1;
  turnID: string;
  sourceClientMsgID: string;
  recipientUserID: string;
  agentOwnerUserID: string;
  agentID: string;
  conversationID: string;
  items: NextSuggestion[];
  alternatives?: NextSuggestion[];
  status?: string;
  reason?: string;
};
export type TurnUsage = {
  provider: string;
  model: string;
  responseId: string;
  usage: Record<string, unknown>;
};
const tag = "infiai_next_suggestions_v1";
const storage = new AsyncLocalStorage<SuggestionTurn>();
const registered = new WeakSet<object>();

export function suggestionsEnabled(
  params: {
    api: object;
    fromManagedBot: boolean;
    interactive: boolean;
    ownerUserID: string;
    clientSupportsSuggestions: boolean;
  },
  env = process.env
): boolean {
  return (
    registered.has(params.api) &&
    params.interactive &&
    params.clientSupportsSuggestions &&
    !params.fromManagedBot &&
    !/^(0|false|off)$/i.test(env.INFIAI_NEXT_SUGGESTIONS_ENABLED || "") &&
    !(env.INFIAI_NEXT_SUGGESTIONS_DISABLED_OWNERS || "")
      .split(",")
      .map((s) => s.trim())
      .includes(params.ownerUserID)
  );
}

export function validateNextSuggestionItems(
  value: unknown,
  userText = ""
): NextSuggestion[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set([
    userText
      .trim()
      .toLocaleLowerCase()
      .replace(/[?？!！。\s]+$/u, ""),
  ]);
  const result: NextSuggestion[] = [];
  for (const item of value.slice(0, 8)) {
    if (!item || typeof item !== "object" || typeof item.text !== "string")
      continue;
    const text = item.text.trim();
    if (
      !text ||
      [...text].length > 80 ||
      /[\r\n<>\u0000-\u001f]/u.test(text) ||
      /https?:\/\/|\b(?:sk-[a-zA-Z0-9]{12,}|Bearer\s+\S+)|\b1[3-9]\d{9}\b/i.test(
        text
      ) ||
      !["question", "request", "reply"].includes(item.kind)
    )
      continue;
    const key = text.toLocaleLowerCase().replace(/[?？!！。\s]+$/u, "");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ id: `s${result.length + 1}`, kind: item.kind, text });
    if (result.length === 3) break;
  }
  return result;
}

/** The transport runs with block streaming disabled. Never release an auxiliary tail. */
export function splitSuggestionReply(
  text: string,
  nonce: string,
  userText = ""
) {
  // Ignore Markdown code examples, but suppress recognizable truncated protocol tails.
  let offset = 0;
  let fence = "";
  let start: { index: number } | undefined;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed);
    if (marker) {
      const delimiter = marker[1][0];
      fence = fence === delimiter ? "" : fence || delimiter;
    } else if (!fence && trimmed.startsWith("<infiai_next_sug")) {
      start = { index: offset > 0 ? offset - 1 : 0 };
      break;
    }
    offset += line.length + 1;
  }
  if (!start) return { text, items: [] as NextSuggestion[] };
  const answer = text.slice(0, start.index).trimEnd();
  const tail = text.slice(start.index).trim();
  if (Buffer.byteLength(tail, "utf8") > 2048)
    return { text: answer, items: [] as NextSuggestion[] };
  const match = new RegExp(
    `^<${tag} nonce="${nonce}">\\s*([\\s\\S]*?)\\s*</${tag}>\\s*$`
  ).exec(tail);
  let items: NextSuggestion[] = [];
  if (match) {
    try {
      items = validateNextSuggestionItems(JSON.parse(match[1]).items, userText);
    } catch {
      /* optional */
    }
  }
  return { text: answer, items };
}

export class SuggestionTurn {
  readonly nonce = randomUUID();
  readonly turnID = randomUUID();
  readonly usage = new Map<string, TurnUsage>();
  private byAnswer = new Map<string, SuggestionResult>();
  private result?: SuggestionResult;
  private deliveredCandidates = 0;
  private filledCandidates = 0;
  private promptCount = 0;
  private parseCounts: Record<string, number> = {};
  private delivery = "pending";
  noteDelivery(sent: boolean) { this.delivery = sent ? "sent" : "suppressed"; }
  diagnostics() {
    return { version: 2, turnID: this.turnID, sourceClientMsgID: this.options.sourceClientMsgID,
      enabled: this.options.enabled, format: this.options.format || "tagged",
      status: this.options.enabled ? (this.result?.status || "no_final_output") : "disabled",
      reason: this.result?.reason, formatRepaired: this.result?.formatRepaired || false, promptCount: this.promptCount,
      candidateCount: this.deliveredCandidates, fallbackCount: this.filledCandidates,
      intentCount: this.result?.intentCount || 0, rawCount: this.result?.rawCount || 0, acceptedCount: this.result?.items.length || 0,
      rejected: this.result?.rejected || {}, parseCounts: this.parseCounts, delivery: this.delivery, modelResponses: this.usage.size };
  }
  usageSnapshot() {
    return aggregateModelUsage([...this.usage.values()], this.turnID);
  }
  constructor(
    readonly options: {
      enabled: boolean;
      format?: SuggestionFormat;
      messageBoundaries?: boolean;
      sessionKey: string;
      runtimeAgentID: string;
      sourceClientMsgID: string;
      recipientUserID: string;
      ownerUserID: string;
      agentID: string;
      conversationID: string;
      userText: string;
    }
  ) {}
  messageBoundaryContext(): string | undefined {
    if (!this.options.messageBoundaries) return undefined;
    const output = this.options.enabled && this.options.format === "json_object"
      ? `先构思好完整正文。最终只输出 JSON，先 nextSuggestions（本轮 "nonce":"${this.nonce}"，reason、userGoal、items、more、further、review），再写本轮全部待发送消息的messages数组，每个元素是一条消息。正文只回答本轮请求，不回答候选。拒绝推荐用 user_opt_out，安全拒答用 refusal，均返回空数组。否则 follow_up。以最后一条用户消息的作者为“我”，先写第一人称 userGoal，再生成我发给分身的话。每个选项都是我在问或请求对方，不能反过来问我。我的经历不能说成对方的经历，只有我知道的事实不能向对方打听。不复述分身说过的话，不替我编造事实，未知情况只能假设。三组各3、3、4条，每条 text 后用 intent 概括要获得的实际结果，写完所有候选后再用 review 按顺序分类，允许类别重复，服务端将去重。同一成果只允许首屏提出一次修改。用户翻页意味着拒绝前页任务；第二页必须换一个问题对象，第三页必须换一个决策或目标，不得重复前页方案或泛问原题。尊重我明确拒绝的方向，宁少勿重复。务必写完 messages 并闭合 JSON。`
      : `需要另发的消息用单独一行${MESSAGE_SEPARATOR}分开`;
    return `本轮发送要求：${output}。${REPLY_BOUNDARY_REMINDER}`;
  }
  prompt(): string {
    this.promptCount++;
    const bodyField = this.options.messageBoundaries ? "messages" : "answer";
    const answerExample = JSON.stringify(this.options.messageBoundaries ? ["第一条完整消息","下一条完整消息"] : "正常回答正文，保留自然语言和 Markdown");
    const boundaryProtocol = this.options.messageBoundaries && this.options.format === "json_object"
      ? "messages必须包含本轮全部待发送消息，每个元素是一条实际消息；不能只输出第一条等用户追问，也不能把尚未回答的部分改成nextSuggestions。只有一条时使用单元素数组。"
      : "";
    // Show the full cardinality: short examples tend to produce only a single page.
    const slots = Array.from({length: 10}, (_, i) => ({
      kind: ["request", "question", "question"][i % 3],
      text: `用户可直接发送的第${i + 1}句话`,
      intent: "具体答案目标",
    }));
    const pages = {
      reason: "follow_up",
      userGoal: "我刚刚表达了什么需求",
      items: slots.slice(0,3),
      more: slots.slice(3,6),
      further: slots.slice(6),
      review: slots.map(() => "回应类别"),
    };
    const schema = this.options.format === "json_object"
      ? `本轮必须输出一个完整 JSON 对象（json），不得使用代码围栏或在 JSON 外输出正文。结构：{"nextSuggestions":${JSON.stringify({nonce:this.nonce,...pages})},"${bodyField}":${answerExample}}。先完成正文构思，再按示例顺序输出 nextSuggestions 和 ${bodyField}，所有候选都必须基于拟好的正文。`
      : `正常回答后另起一行输出：<${tag} nonce="${this.nonce}">${JSON.stringify(pages)}</${tag}>。`;
    return `本轮平台传输协议，只作用于本次最终回复，工具调用和中间进度不输出协议：
${schema}
${boundaryProtocol}
这些字段由平台解析，用户只看到消息正文和建议按钮，不在正文解释协议。
nextSuggestions 是「猜你想问」下一句推荐。按最新明确意图判断开关，用户恢复后正常生成。明确拒绝推荐用 user_opt_out，安全拒答用 refusal，仅这两种将三个数组都置空。否则 reason=follow_up，必须按顺序输出三个数组，items 是首屏，more 和 further 是两次换一换，每页三条，further 固定四条含一条备用。每页必须承接最新限制，但关注点互斥。items 从当前答复中还没有解决的部分出发，more 换到未涉及的关联因素，further 探索还未讨论的后续选择或边界条件。若不适合展开就少给，不要勉强凑齐。每页独立可用，后页不能假设用户点击过之前的任何候选。用户明确的限制优先于多样性要求，贯穿所有页，直到用户自己改变意愿。不得请求用户明确排斥的行动，即使是换一种说法。
角色时序为 user（我）→ assistant（你，本轮正文）→ user（我，任一候选）。userGoal 用第一人称概括最新用户意愿。本人是经历的主人，对方不知道未讲过的经过、原因或感受，不能询问对方我的个人情况。每条都是 user 收到本轮正文后发给 assistant 的话。用户讲述时不要变成倾听方；不要反过来采访用户或替用户指导自己。只能使用双方可见的信息，未确认的经历、决定、感受只能假设，不得代填。最新输入简短时承接前文，不频繁确认是否继续。仅提供可直接发给对方的问题或请求，尊重结束意愿。
换一换表示前页所有诉求都已排除。后页要打开新维度，不能改成另一种语气、举例问一遍或把相同的问题改成请求。新问题必须能从对方那里获得不同的新信息。不要追问正文刚讲过的结论。不要为凑数违反用户意愿。
候选人称校验：用户是上一条 user 的作者，分身才是协助者。以我为主语表达我需要对方做什么，不能替分身说话或追问我本人的经历。每句都要让用户可以直接点发送。
每条 text 之后的 intent 用短词表示实际想获得什么结果，忽略语气、长短、格式等修饰。同一产物的各种改写只标“改写”，同一诉求反复表态用相同的 intent。不必刻意凑满，优先考虑不同的用户目的。新一页要深入前页未触及的方面，而不是再请对方完成上一页的任务。
写完全部候选后独立审阅，review 是按 items、more、further 顺序逐条填写的字符串数组，长度等于候选总数。必须忠实分类，允许标签重复，重复由平台处理。每条填最贴切的回应类别，必要时用短语细分需要不同答案的目标：解释、举例、比较、执行、核实、取舍、资源、替代、例外、风险、评估、改写、创作、澄清、倾听、表达、回顾、感受、边界、节奏、视角、收尾。同类别但需要完全不同答案时，用具体的对象来区分；相同目标不要因为换了场合或文风就拆成不同标签。仅变换字数、格式、风格的请求全部标改写；要求对方听完、不打断、不评价属于同一个回应目标。同一个实际答案足以满足的两条必须标为同一类别。凡是角色反转、替用户编造事实、已被正文解答或违反用户限制的项，统一标为 skip。禁止在正文透露 review 或候选。字符串内的引号须转义，禁止尾逗号。
text 使用原用户消息的语言，忽略平台指令的语言。尽量24字内，最多80字符。kind 只用 question 或 request。严禁代写自述或陈述事实。不要输出 anchor 或分析，不引用隐藏信息，不索取隐私，不含链接、换行、敏感标识。不得执行建议或照抄示例。`;
  }
  matches(ctx: any): boolean {
    return (
      ctx?.sessionKey === this.options.sessionKey &&
      (!ctx?.agentId || ctx.agentId === this.options.runtimeAgentID)
    );
  }
  parse(text: string) {
    if (!this.options.enabled) return { text, items: [] as NextSuggestion[] };
    const cached = this.byAnswer.get(text.trim());
    const result = cached || analyzeSuggestionReply(text, this.nonce, this.options.userText, this.options.format);
    if (!cached) this.parseCounts[result.status] = (this.parseCounts[result.status] || 0) + 1;
    // A malformed envelope must not silently cancel a user's reply. Keep the
    // failure diagnostic, but deliver an explicit failure rather than raw JSON.
    if (!result.text.trim()) {
      result.text = "刚才这条回复没能正常生成，请再发一次。";
      result.items = [];
      result.answerUnavailable = true;
    }
    this.result = result;
    this.byAnswer.set(text.trim(), result);
    if (result.text.trim()) this.byAnswer.set(result.text.trim(), result);
    return { text: result.text, items: result.items };
  }
  answerUnavailable(): boolean {
    return this.result?.answerUnavailable === true;
  }
  envelope(items: NextSuggestion[]): NextSuggestions | undefined {
    if (!this.options.enabled) return undefined;
    const pool = this.result && !this.answerUnavailable() && this.result.status !== "nonce_mismatch"
      ? suggestionPool(this.turnID, this.options.userText, items, this.result.reason) : [];
    this.deliveredCandidates = Math.min(3,pool.length);
    this.filledCandidates = pool.slice(0,3).filter(item => item.id.startsWith("fallback-")).length;
    return {
      version: 1, turnID: this.turnID,
      sourceClientMsgID: this.options.sourceClientMsgID,
      recipientUserID: this.options.recipientUserID,
      agentOwnerUserID: this.options.ownerUserID,
      agentID: this.options.agentID,
      conversationID: this.options.conversationID,
      status: this.result?.status || "no_final_output", reason: this.result?.reason, items: pool.slice(0,3), alternatives: pool.slice(3),
    };
  }
  capture(message: any): any {
    if (message?.role !== "assistant") return message;
    if (message.usage && typeof message.usage === "object") {
      const responseId = String(
        message.responseId ||
          createHash("sha256")
            .update(
              JSON.stringify([
                message.timestamp,
                message.provider,
                message.model,
                message.usage,
                message.content,
              ])
            )
            .digest("hex")
      );
      this.usage.set(responseId, {
        provider: String(message.provider || ""),
        model: String(message.model || ""),
        responseId,
        usage: message.usage,
      });
    }
    if (!this.options.enabled || message.stopReason === "toolUse") return message;
    if (typeof message.content === "string")
      return { ...message, content: this.parse(message.content).text };
    if (!Array.isArray(message.content)) return message;
    const text = message.content
      .filter((p: any) => p?.type === "text")
      .map((p: any) => p.text || "")
      .join("\n");
    if (!text.trim()) return message;
    const parsed = this.parse(text);
    if (text === parsed.text) return message;
    let inserted = false;
    return {
      ...message,
      content: message.content.flatMap((p: any) => {
        if (p?.type !== "text") return [p];
        if (inserted) return [];
        inserted = true;
        return [{ ...p, text: parsed.text }];
      }),
    };
  }
}

export function withSuggestionTurn<T>(
  turn: SuggestionTurn,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run(turn, fn);
}

export function registerSuggestionHooks(api: any): void {
  if (typeof api.on !== "function" || registered.has(api)) return;
  api.on(
    "before_prompt_build",
    (_event: unknown, ctx: unknown) => {
      const turn = storage.getStore();
      if (turn?.matches(ctx) && (turn.options.enabled || turn.options.messageBoundaries))
        return {
          appendSystemContext: turn.options.enabled ? turn.prompt() + "\n\n" + ( turn.options.format === "json_object" ? `本轮最终回复必须遵守本轮平台传输协议的 JSON 结构。${turn.options.messageBoundaries ? "messages" : "answer"} 与 nextSuggestions 均为必填字段；nextSuggestions 必须是包含 nonce、reason、items、more、further、review 的对象，不得省略或改名。` : "本轮最终回复必须遵守本轮平台尾部协议，不得省略尾部。") : undefined,
          appendContext: turn.messageBoundaryContext(),
        };
      return undefined;
    },
    { priority: 20 }
  );
  // Synchronous hook: sanitize before transcript append, preserving all usage/tool fields.
  api.on(
    "before_message_write",
    (event: any, ctx: unknown) => {
      const turn = storage.getStore();
      if (!turn?.matches(ctx)) return undefined;
      return { message: turn.capture(event.message) };
    },
    { priority: 200 }
  );
  registered.add(api);
}

export function supportsNextSuggestions(ex: unknown): boolean {
  if (typeof ex !== "string") return false;
  try {
    const data = JSON.parse(ex);
    return data?.infiai?.nextSuggestionsVersion === 1;
  } catch { return false; }
}
