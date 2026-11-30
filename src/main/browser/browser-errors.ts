/** Error codes the agent-facing browser API raises; the broker maps them to HTTP statuses. */
export type BrowserAgentErrorCode =
  | 'TAB_NOT_FOUND'
  | 'NO_CONTROL'
  | 'USER_HAS_CONTROL'
  | 'USER_TOOK_OVER'
  | 'POLICY_BLOCKED'
  | 'STALE_REF'
  | 'REF_NOT_FOUND'
  | 'NOT_INTERACTABLE'
  | 'SENSITIVE_FIELD'
  | 'TIMEOUT'
  | 'NAVIGATION_FAILED'
  | 'BUSY'
  | 'UNAVAILABLE'
  | 'CDP_ERROR';

export class BrowserAgentError extends Error {
  constructor(
    readonly code: BrowserAgentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BrowserAgentError';
  }
}

export function isBrowserAgentError(error: unknown): error is BrowserAgentError {
  return error instanceof BrowserAgentError;
}
