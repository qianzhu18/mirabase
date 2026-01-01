/**
 * Model self-talk in a summary: the model reasons about the prompt's rules in its answer and corrects itself ("…the
 * lead line must be Chinese… Wait, the rules say… Let me redo."). An evaluation run with claude-haiku-5-5
 * stored one such summary on a file card. A summary is shown to people and to agents as the file's gist, so
 * such text must never be stored: the summarizer asks once more, and if the second answer talks to itself too, keeps
 * only what follows the last self-talk line (the model's final answer), or fails the attempt (the job backs off).
 *
 * Only phrases that address the prompt or the model's own drafting are matched, so a document about rules or
 * instructions is summarized as usual ("The rules say refunds over 100 USD need review" does not match: the subject has
 * to be the instructions themselves and what they say about the summary, as in "the instructions say the lead line…").
 */
const SELF_TALK_PATTERNS: readonly RegExp[] = [
  /^\s*(?:wait|hmm+|oops|actually|okay|ok|alright|hold on)\s*[,.!…:—-]/iu,
  /\blet me (?:redo|re-do|rewrite|re-write|try again|start over|reconsider|re-?check|fix (?:that|this|it)|correct (?:that|this|it)|revise|re-?read)\b/iu,
  /\b(?:the|these|my|your) (?:rules|instructions|guidelines|requirements|prompt) (?:say|said|require|requires|ask|asks|state|states|want|wants)\b[^\n]{0,60}?\b(?:summary|lead line|first line|output|language|bullets?|headings?|sections?|markdown)\b/iu,
  /\bthe lead line (?:must|should|needs to|has to)\b/iu,
  /\bI (?:need|have|should|must) to (?:write|output|redo|re-?write|summarize|follow|re-?check|fix|start)\b/iu,
  /\b(?:final|revised|corrected) (?:answer|summary|version)\s*:/iu,
  /让我(?:重新|再)(?:写|来|检查|整理|想|输出|概括)/u,
  /^\s*等等[，,。！!]/u,
  /(?:规则|指令|提示词)(?:说|写着|规定|要求)(?:了)?[^\n。]{0,20}(?:首行|概要|摘要|输出|语言)/u,
]

function selfTalkLine(line: string): boolean {
  return SELF_TALK_PATTERNS.some((pattern) => pattern.test(line))
}

/** Whether a summary contains the model talking to itself. */
export function hasSelfTalk(text: string): boolean {
  return text.split(/\r?\n/u).some(selfTalkLine)
}

/**
 * The part of a summary after its last self-talk line, when that part is a clean answer; undefined otherwise. A line
 * that mixes self-talk with the answer ("Wait, let me redo. 核心结论是…") is not cut inside.
 */
export function finalAnswerAfterSelfTalk(text: string): string | undefined {
  const lines = text.split(/\r?\n/u)
  let last = -1
  for (const [index, line] of lines.entries()) if (selfTalkLine(line)) last = index
  if (last < 0) return text
  const rest = lines.slice(last + 1).join("\n").trim()
  return rest === "" || hasSelfTalk(rest) ? undefined : rest
}
