// The output language of an answer (optional field `output_language` of the cloud answer).
//
// It only decides the language the model writes in, by adding one line to the system prompt. It is not part of the
// retrieval query or of follow-up detection: `answer-history.ts` decides from the question whether to add the previous
// question, and appending words to it would turn a follow-up such as "Why?" into a standalone question and lose the
// topic. It does not change the abstain or citation protocol: the abstain sentence stays `ABSTAIN_ANSWER` verbatim and
// citation labels stay [cN].
//
// This module has no dependencies, like `abstain.ts`: both the adapters (`llm.ts`) and the contract
// (`recall-contract.ts`) import it.

import { ABSTAIN_ANSWER, DEVELOPER_ABSTAIN_SENTINEL } from "./abstain.js"

/** Supported primary languages. To add one, add it here and give its English name below. */
export const ANSWER_OUTPUT_LANGUAGES = ["zh", "en", "ja", "ko", "fr", "de", "es"] as const
export type AnswerOutputLanguage = (typeof ANSWER_OUTPUT_LANGUAGES)[number]

/**
 * The shape the contract accepts: a BCP 47 style language tag (a primary language of 2–3 letters with optional subtags,
 * such as `en-US` or `zh-Hans-CN`), at most 35 characters. A well-formed tag that is not on the allow list (such as
 * `pt-BR`) is accepted and treated as absent, so clients can send a language before the engine supports it.
 */
export const OUTPUT_LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/
export const OUTPUT_LANGUAGE_TAG_MAX_CHARS = 35

const LANGUAGE_NAMES: Readonly<Record<Exclude<AnswerOutputLanguage, "zh">, string>> = {
  en: "English",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  de: "German",
  es: "Spanish",
}

/** `en-US` → `en`. A tag that is absent or not on the allow list gives undefined, and no language line is added. */
export function resolveAnswerOutputLanguage(tag: string | undefined): AnswerOutputLanguage | undefined {
  if (tag === undefined) return undefined
  const primary = tag.split("-")[0]?.toLowerCase()
  return ANSWER_OUTPUT_LANGUAGES.find((language) => language === primary)
}

/**
 * The system prompt line. `evidence`: library Q&A, with [cN] labels and the fixed abstain sentence. `page`: page-only
 * answers, which have no labels and no abstain sentence, so the line does not mention them.
 */
export function outputLanguageInstruction(language: AnswerOutputLanguage, mode: "evidence" | "page" | "developer"): string {
  // The developer answer: one English line for every language, with the developer's abstain token.
  if (mode === "developer") {
    return `Output language: Answer in ${language === "zh" ? "Chinese" : LANGUAGE_NAMES[language]}. Keep quotations, titles and names in their source language. ` +
      `Keep citation markers exactly as written, such as [c1]. If you must abstain, output only the token ${DEVELOPER_ABSTAIN_SENTINEL}.`
  }
  if (language === "zh") {
    return "输出语言：用中文回答。原文引文、标题和名称保留来源语言。" +
      (mode === "evidence" ? `引用编号照原样标注，形如 [c1]。需要弃答时仍逐字输出“${ABSTAIN_ANSWER}”，不要改写。` : "")
  }
  return `Output language: Answer in ${LANGUAGE_NAMES[language]}. Keep quotations, titles and names in their source language.` +
    (mode === "evidence"
      ? ` Keep citation markers exactly as written, such as [c1]. If you must abstain, output the fixed sentence “${ABSTAIN_ANSWER}” exactly as given above, without translating it.`
      : "")
}
