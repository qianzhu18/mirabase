// The abstain sentence: a protocol between the engine and the answering model, and a wire value for clients.
//
// The system prompt (`adapters/llm.ts`) tells the model to output this sentence when evidence is insufficient;
// `recall.ts` and `app.ts` match on it to clear citations and report `abstained`. Both sides must use the same string
// constant, or abstentions are silently treated as normal answers.
//
// This module has no dependencies so that every layer can import it, including adapters, which do not import the
// contract modules.
//
// With `MIRABASE_RERANK_MIN_SCORE=off` a non-empty library always yields candidates, so abstaining depends entirely on
// this protocol.

// An answer abstains only when nothing remains after removing the abstain sentence, the follow-up guidance, a leading
// apology, citation markers and punctuation. Any remaining text makes it a (partial) answer.
const ABSTAIN_MARKER = "暂时没有这个问题的答案"

export const ABSTAIN_ANSWER = `知识库里${ABSTAIN_MARKER}。`

// `app.ts` sends the abstain sentence followed by this guidance; that is still an abstention.
const ABSTAIN_GUIDANCE = "可以先收藏相关内容、换个问法，或开启联网搜索。"
const REFUSAL = new RegExp(`(?:知识库里)?${ABSTAIN_MARKER}`, "g")
const APOLOGY = /^(?:很抱歉|抱歉|对不起|不好意思)/u
const CITATION_MARKER = /\[(?:c?\d{1,4})\]|【\d{1,3}】|［\d{1,3}］/g
const PUNCTUATION_OR_SPACE = /[\s\p{P}]/gu

export function isAbstainAnswer(text: string): boolean {
  if (!text.includes(ABSTAIN_MARKER)) return false
  const rest = text
    .replaceAll(ABSTAIN_GUIDANCE, "")
    .replace(REFUSAL, "")
    .replace(CITATION_MARKER, "")
    .replace(PUNCTUATION_OR_SPACE, "")
    .replace(APOLOGY, "")
  return rest === ""
}

// The developer API's abstain token. `ABSTAIN_ANSWER` is the App's Chinese sentence with the App's guidance
// ("save related content, rephrase, or turn on web search"); told to print it, an English answer could end in Chinese,
// and a partial answer ending with it was not an abstain and reached the developer as mixed-language text. On `/v2`
// the model prints this token instead (`SYSTEM_PROMPT_DEVELOPER`), the server recognizes it and strips it, and the
// developer sees `status: "abstained"` with `answer: ""`, or the partial answer without the token.
export const DEVELOPER_ABSTAIN_SENTINEL = "<<NO_ANSWER>>"

const DEVELOPER_SENTINEL = /<<\s*NO_ANSWER\s*>>/gu

/**
 * Whether a developer answer abstains: nothing is left after removing the token, citation markers and punctuation. A
 * model that still prints the App sentence is understood too (`isAbstainAnswer`).
 */
export function isDeveloperAbstainAnswer(text: string): boolean {
  if (isAbstainAnswer(text)) return true
  if (!DEVELOPER_SENTINEL.test(text)) return false
  return text.replace(DEVELOPER_SENTINEL, "").replace(CITATION_MARKER, "").replace(PUNCTUATION_OR_SPACE, "") === ""
}

/**
 * A partial developer answer without the abstain token, or the App sentence and its guidance, wherever the model put
 * them; the rest is kept as written.
 */
/** Spaces and tabs before each line break removed (`/[ \t]+\n/gu`, written as a scan: the regex is quadratic on long blank runs). */
function withoutTrailingBlanks(text: string): string {
  return text.split("\n").map((line, index, lines) => {
    if (index === lines.length - 1) return line
    let end = line.length
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1
    return line.slice(0, end)
  }).join("\n")
}

export function withoutDeveloperAbstain(text: string): string {
  const stripped = text.replace(DEVELOPER_SENTINEL, "").replaceAll(ABSTAIN_ANSWER, "").replaceAll(ABSTAIN_GUIDANCE, "").replace(REFUSAL, "")
  return stripped === text ? text : withoutTrailingBlanks(stripped).replace(/\n{3,}/gu, "\n\n").trim()
}
