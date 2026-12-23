import { describeResponse, parseErrorCode } from "./response.js";

/** Base class of every error this package throws (the LLM client throws `openai`'s own). */
export class GnaniError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** No API key was given. A key the API *rejects* is an {@link APIError} with status 401. */
export class AuthenticationError extends GnaniError {}

/** An option is invalid. Thrown before anything is sent. */
export class ValidationError extends GnaniError {}

/** The audio input is missing, too large, or of an unsupported type. */
export class InvalidAudioError extends GnaniError {}

/** The API answered with a non-success status. */
export class APIError extends GnaniError {
  /** HTTP status code. */
  readonly statusCode: number;
  /** Raw response body. */
  readonly body: string;
  /** The `X-API-Request-ID` the request was sent with. Quote it to support. */
  readonly requestId: string | undefined;

  constructor(statusCode: number, body: string, requestId?: string) {
    super(describeResponse(statusCode, body));
    this.statusCode = statusCode;
    this.body = body;
    this.requestId = requestId;
  }

  /** Machine-readable code from the body (e.g. `RATE_LIMITED`, `FILE_TOO_LARGE`), if any. */
  get errorCode(): string | undefined {
    return parseErrorCode(this.body);
  }
}

/** The API could not be reached. */
export class APIConnectionError extends GnaniError {}

/** The request took longer than `timeoutMs`. */
export class APITimeoutError extends APIConnectionError {}

/** A WebSocket could not be opened. */
export class StreamConnectionError extends GnaniError {
  /** HTTP status of the refused handshake, when there was one. */
  readonly statusCode: number | undefined;
  /** Response body of the refused handshake, when there was one. */
  readonly body: string | undefined;

  constructor(
    message: string,
    options?: ErrorOptions & { statusCode?: number | undefined; body?: string | undefined },
  ) {
    super(message, options);
    this.statusCode = options?.statusCode;
    this.body = options?.body;
  }

  /** Machine-readable code of the refused handshake (e.g. `INVALID_API_KEY`), if any. */
  get errorCode(): string | undefined {
    return this.body === undefined ? undefined : parseErrorCode(this.body);
  }
}

/** An operation was attempted on a stream that is not open. */
export class StreamClosedError extends GnaniError {}

/** The server reported an error on an open stream, or cut the stream short. */
export class StreamError extends GnaniError {
  /** ISO-8601 time of the server error, if it sent one. */
  readonly timestamp: string | undefined;

  constructor(message: string, timestamp?: string) {
    super(message);
    this.timestamp = timestamp;
  }
}

/** Waiting for a batch job took longer than `timeoutMs`. The job keeps running. */
export class BatchTimeoutError extends GnaniError {
  readonly jobId: string;

  constructor(jobId: string, timeoutMs: number) {
    super(`Batch job ${jobId} not finished after ${timeoutMs / 1000}s (it is still running)`);
    this.jobId = jobId;
  }
}

/** A batch job ended `FAILED`, `START_FAILED` or `CANCELLED`. */
export class BatchJobFailedError extends GnaniError {
  readonly jobId: string;
  readonly status: string;
  readonly reason: string | undefined;

  constructor(jobId: string, status: string, reason?: string) {
    super(`Batch job ${jobId} ended ${status}${reason ? `: ${reason}` : ""}`);
    this.jobId = jobId;
    this.status = status;
    this.reason = reason;
  }
}
