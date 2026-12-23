import { createHash } from "node:crypto";
import type { NextSuggestion } from "./nextSuggestions";

// Fill only missing first-page slots. Never introduce a new subject on refresh.
const topics = [
  "可以接着刚才的话题聊聊吗？",
  "我想再补充一点，可以吗？",
  "你怎么看刚才说的这件事？",
  "能陪我把思路理一理吗？",
  "你觉得还有什么值得聊的细节？",
];
const key = (s: string) => s.toLowerCase().replace(/[\s\p{P}]/gu, "");
export function suggestionPool(
  turn: string,
  user: string,
  items: NextSuggestion[],
  reason?: string
) {
  if (reason === "refusal" || reason === "user_opt_out") return [];
  const seen = new Set([key(user)]);
  const result: NextSuggestion[] = [];
  const add = (item: NextSuggestion) => {
    const k = key(item.text);
    if (!k || seen.has(k)) return;
    seen.add(k);
    result.push(item);
  };
  for (const item of items) {
    add(item);
    if (result.length === 9) break;
  }
  if (result.length >= 3) return result;
  const start = createHash("sha256").update(turn).digest()[0];
  const rotate = (xs: string[]) =>
    xs.slice(start % xs.length).concat(xs.slice(0, start % xs.length));
  for (const [i, text] of rotate(topics).entries())
    add({
      id: "fallback-" + i,
      kind: "question",
      text,
    });
  return result.slice(0, 3);
}
