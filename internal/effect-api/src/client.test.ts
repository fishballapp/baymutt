import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as HttpClientError from 'effect/http/HttpClientError';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { faultsAsDefects } from './client';
import { UnauthorizedError } from './errors';

const causeOf = async <A, E>(effect: Effect.Effect<A, E>) => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) throw new Error('the effect was expected to fail');
  return exit.cause;
};

describe('faultsAsDefects', () => {
  it('dies on a response that fails its schema', async () => {
    const cause = await causeOf(faultsAsDefects(Schema.decodeUnknownEffect(Schema.String)(1)));
    expect(Cause.hasDies(cause)).toBe(true);
    expect(Cause.hasFails(cause)).toBe(false);
  });

  it('dies on a transport-level HttpClientError', async () => {
    const transportError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get('https://api.example.com/things'),
        cause: new Error('network down'),
      }),
    });
    const cause = await causeOf(faultsAsDefects(Effect.fail(transportError)));
    expect(Cause.hasDies(cause)).toBe(true);
    expect(Cause.hasFails(cause)).toBe(false);
  });

  it('keeps an error the API declares as a failure', async () => {
    const error = new UnauthorizedError({ message: 'Sign in again.' });
    const cause = await causeOf(faultsAsDefects(Effect.fail(error)));
    expect(Cause.hasDies(cause)).toBe(false);
    expect(Cause.findErrorOption(cause)).toMatchObject({ value: error });
  });
});
