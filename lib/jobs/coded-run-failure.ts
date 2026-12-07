/**
 * A job failure with a stable code and parameters: failRunFrom stores them on
 * the run (errorCode / errorParams) and the UI words it from the
 * `runErrors.<code>` catalog entry. The message is the English sentence kept
 * for logs and readers that do not know the code.
 */
export class CodedRunFailure extends Error {
  constructor(
    readonly code: string,
    readonly params: Record<string, unknown>,
    message: string
  ) {
    super(message);
    this.name = "CodedRunFailure";
  }
}
