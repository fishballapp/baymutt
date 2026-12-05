import * as Effect from 'effect/Effect';
import * as HttpClientError from 'effect/http/HttpClientError';
import * as Schema from 'effect/Schema';

/**
 * A lost connection or a response that fails its schema is a fault, so it dies. A view then shows
 * an error's `message` only when the API sent it, and its own fallback for anything else.
 */
export const faultsAsDefects = <A, E, R>(
  effect: Effect.Effect<A, E | HttpClientError.HttpClientError | Schema.SchemaError, R>,
): Effect.Effect<A, E, R> =>
  Effect.catchIf(
    effect,
    (error): error is HttpClientError.HttpClientError | Schema.SchemaError =>
      HttpClientError.isHttpClientError(error) || Schema.isSchemaError(error),
    Effect.die,
  );
