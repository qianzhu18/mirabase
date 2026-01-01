import { EngineError } from "../engine-error.js"

export class CorruptManifestError extends EngineError {
  override readonly name = "CorruptManifestError"

  constructor(readonly reason: string) {
    super("corrupt_manifest", 422, "canonical export manifest is corrupt")
  }
}

export class MissingLifecycleReferenceError extends EngineError {
  override readonly name = "MissingLifecycleReferenceError"

  constructor(readonly referenceKind: string, readonly referenceId: string) {
    super("missing_reference", 422, `canonical export is missing a ${referenceKind} reference`)
  }
}

export class ExportTooLargeError extends EngineError {
  override readonly name = "ExportTooLargeError"

  constructor() {
    super("export_too_large", 413, "tenant export exceeds the supported size limit")
  }
}

export class LifecycleConflictError extends EngineError {
  override readonly name = "LifecycleConflictError"

  constructor(readonly identity: string) {
    super("lifecycle_conflict", 409, "canonical identity already exists with different content")
  }
}

export class LifecycleStateError extends EngineError {
  override readonly name = "LifecycleStateError"

  constructor(readonly phase: string) {
    super("lifecycle_state", 409, "lifecycle operation is not ready for this phase")
  }
}
