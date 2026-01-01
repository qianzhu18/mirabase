type Env = Readonly<Record<string, string | undefined>>

/**
 * Deployment switch `MIRABASE_DOSSIER_PROVIDER_NAMES`: whether the source dossier (`GET /v2/entries/{id}/dossier`,
 * `cloud-api/source-dossier.ts`) names the model provider and model of each processing call. Off by default: the
 * dossier then gives a neutral processor label (`ocr`, `transcription`, `embedding:1024`, `summarize`, `distill`, …),
 * because which vendor processed a file is the operator's business.
 *
 * Read only when the developer API is on (`resolveDeveloperApiConfig`). Only the literals `on` and `off` are accepted;
 * anything else fails at startup with a message naming only the variable.
 */
export const DOSSIER_PROVIDER_NAMES_ENV = "MIRABASE_DOSSIER_PROVIDER_NAMES"

/** The variable when its value is neither `on` nor `off`, for the caller's startup error. */
export function invalidDossierProviderNamesSwitch(env: Env): string | undefined {
  return ["", "on", "off"].includes(env[DOSSIER_PROVIDER_NAMES_ENV]?.trim() ?? "") ? undefined : DOSSIER_PROVIDER_NAMES_ENV
}

/** Runtime check: the literal `on`. Startup has already rejected any other value but `off`. */
export function dossierProviderNamesEnabled(env: Env): boolean {
  return env[DOSSIER_PROVIDER_NAMES_ENV]?.trim() === "on"
}
