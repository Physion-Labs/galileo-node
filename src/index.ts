/**
 * @physionlabs/galileo — Node client for the Galileo video evaluation API.
 *
 * Note what is NOT exported: `internal/contract.d.ts`. It is generated from the
 * OpenAPI description and its shape (`paths`, `operations`, deep index types) is
 * an artefact of the generator, not an API. Everything worth naming is
 * re-exported from `types.ts` under a name a caller should see.
 */

export { Client, Galileo, DEFAULT_BASE_URL, type ClientOptions, type GalileoOptions } from "./client.js";
export { VERSION } from "./version.js";
export { Galileo as default } from "./client.js";

export type { UploadParams } from "./resources/videos.js";
export type { PollOptions } from "./internal/poll.js";
export type { RequestOptions } from "./internal/options.js";
export type { FetchLike } from "./internal/transport.js";

export {
  GalileoError,
  APIError,
  InvalidRequestError,
  AuthenticationError,
  NotFoundError,
  InsufficientCreditsError,
  RateLimitError,
  OverloadedError,
  ServerError,
  ConnectionError,
  PollTimeoutError,
} from "./errors.js";

export type * from "./types.js";

export type { SubmissionOptions, EvaluationWithRaw } from "./resources/evaluations.js";
