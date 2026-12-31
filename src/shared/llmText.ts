// LLM の出力から、画面に出す部分を取り出す（サーバーと画面で共有）

/**
 * 考えている途中の文（<think>…</think>）を除き、全体を囲むコードブロックを外す。
 * <think> が閉じていなければ、まだ考えている途中（thinking: true）
 */
export function visibleDraft(raw: string): { text: string; thinking: boolean } {
  let s = raw.replace(/<think>[\s\S]*?<\/think>/g, "");
  let thinking = false;
  const open = s.indexOf("<think>");
  if (open >= 0) {
    s = s.slice(0, open);
    thinking = true;
  }
  s = s.trim();
  const fence = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(s);
  if (fence) s = fence[1]!.trim();
  return { text: s, thinking };
}
