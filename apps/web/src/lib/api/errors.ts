/** Error thrown by every data-access call; mirrors the backend error envelope. */
export class ApiError extends Error {
  code: string
  retryable: boolean
  constructor(code: string, message: string, retryable = false) {
    super(message)
    this.name = "ApiError"
    this.code = code
    this.retryable = retryable
  }
}
