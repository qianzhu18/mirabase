export type AccountDenial = "account_pending_approval" | "account_rejected"

export type AuthBoundaryErrorCode = "unauthorized" | "identity_override" | "forbidden" | "not_found" | AccountDenial

type AuthBoundaryErrorDetails = {
  readonly code: AuthBoundaryErrorCode
  readonly status: 401 | 403 | 404
  readonly message: string
  readonly field?: string
  /** The capability whose absence caused a 403 `forbidden`, when one capability check failed. */
  readonly requiredCapability?: string
}

export class AuthBoundaryError extends Error {
  override readonly name = "AuthBoundaryError"
  readonly code: AuthBoundaryErrorCode
  readonly status: 401 | 403 | 404
  readonly field: string | undefined
  readonly requiredCapability: string | undefined

  constructor(details: AuthBoundaryErrorDetails) {
    super(details.message)
    this.code = details.code
    this.status = details.status
    this.field = details.field
    this.requiredCapability = details.requiredCapability
  }
}

export function unauthorized(): AuthBoundaryError {
  return new AuthBoundaryError({
    code: "unauthorized",
    status: 401,
    message: "invalid or missing access token",
  })
}

export function identityOverride(field: string): AuthBoundaryError {
  return new AuthBoundaryError({
    code: "identity_override",
    status: 403,
    message: "identity and authorization scope are server-controlled",
    field,
  })
}

/**
 * `capability` names the missing capability. The message stays the same on every surface; `/v2` adds
 * `required_capability` to the envelope and names it in the message (`developer-remediation.ts`).
 */
export function forbidden(capability?: string): AuthBoundaryError {
  return new AuthBoundaryError({
    code: "forbidden",
    status: 403,
    message: "required capability is not granted",
    ...(capability === undefined ? {} : { requiredCapability: capability }),
  })
}

export function delegatedMcpOnly(): AuthBoundaryError {
  return new AuthBoundaryError({
    code: "forbidden",
    status: 403,
    message: "delegated access token is restricted to /mcp",
  })
}

const ACCOUNT_DENIAL_MESSAGES: Readonly<Record<AccountDenial, string>> = {
  account_pending_approval: "this account is waiting for approval; its API keys work once it is approved",
  account_rejected: "this account was not approved",
}

export function accountDenied(code: AccountDenial): AuthBoundaryError {
  return new AuthBoundaryError({ code, status: 403, message: ACCOUNT_DENIAL_MESSAGES[code] })
}

/**
 * Tells whether the error means the key is valid but the account is not allowed to use it. The middleware must rethrow
 * these codes unchanged.
 */
export function isAccountDenial(error: unknown): error is AuthBoundaryError {
  return error instanceof AuthBoundaryError && (error.code === "account_pending_approval" || error.code === "account_rejected")
}

export function resourceNotFound(): AuthBoundaryError {
  return new AuthBoundaryError({
    code: "not_found",
    status: 404,
    message: "resource not found",
  })
}
