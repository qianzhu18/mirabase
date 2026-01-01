import { createRecognitionAudioStore } from "../object-store/recognition-audio.js"
import { log } from "../observability/logger.js"

/** Called once per Worker startup; configuration-only, no S3 or provider request. */
export function warnDiarizationConfiguration(env: Readonly<Record<string, string | undefined>>): void {
  if (env["MIRABASE_ASR_DIARIZATION_ENABLED"] !== "1") return
  const store = createRecognitionAudioStore(env)
  if (store === undefined) {
    log.warn("startup.asr_diarization_unavailable", { reason_code: "object_store_missing" })
    return
  }
  store.close()
}
