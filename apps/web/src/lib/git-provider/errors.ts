/** HTTP error from a git provider API, carrying the response status. */
export class GitProviderHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAt?: Date) {
    super(message)
    this.name = 'GitProviderHttpError'
  }
}

/** The provider has no implementation of the requested list method. */
export class GitListUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitListUnsupportedError'
  }
}

export function isNotFound(e: unknown): boolean {
  return e instanceof GitProviderHttpError && e.status === 404
}
