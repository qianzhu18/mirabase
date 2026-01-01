export { isCitationReferenceText } from "@mirabase/chunking"

/**
 * Answer UI markers and home-page screenshot words are counted separately: home-page copy alone does not prove an old
 * answer.
 */
export const MIRABASE_ANSWER_UI_MARKERS = [
  "可核验来源", "存为笔记", "里找的", "或者让我来做", "正文片段", "图中区域",
  "verifiable sources", "save as note", "searched in",
] as const

export const MIRABASE_HOME_UI_MARKERS = [
  "晚上好", "早上好", "下午好", "稍后阅读", "最近打开",
  "good evening", "good morning", "good afternoon", "read later", "recently opened",
] as const

export function isMirabaseAnswerSelfReference(text: string): boolean {
  const lowered = text.toLowerCase()
  const answerCount = MIRABASE_ANSWER_UI_MARKERS.filter((marker) => lowered.includes(marker)).length
  const homeCount = MIRABASE_HOME_UI_MARKERS.filter((marker) => lowered.includes(marker)).length
  return answerCount >= 1 && answerCount + homeCount >= 2
}
