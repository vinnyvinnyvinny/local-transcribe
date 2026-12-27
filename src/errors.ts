/** A problem reported to the caller as it is. `details` are extra fields for the service's own endpoints. */
export class RequestError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string, readonly details: object = {}) {
    super(message);
  }
}
