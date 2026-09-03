export class LocalApiProxyUnavailableError extends Error {
  readonly originalError?: unknown;

  constructor(cause?: unknown) {
    super('Local API proxy unavailable');
    this.name = 'LocalApiProxyUnavailableError';
    this.originalError = cause;
    Object.setPrototypeOf(this, LocalApiProxyUnavailableError.prototype);
  }
}
