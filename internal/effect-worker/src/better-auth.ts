const isRefusal = (value: unknown): value is Error =>
  value instanceof Error &&
  'statusCode' in value &&
  typeof value.statusCode === 'number' &&
  value.statusCode >= 400 &&
  value.statusCode < 500;

/**
 * Better Auth's `logger.log`. The API key plugin logs every key it refuses as an error, and an error
 * log opens a Cloudflare Workers Issue, so anyone sending a bad key would page us: a 4xx `APIError`
 * is the caller's mistake and logs as info. Any other failure keeps its level, which matters because
 * `verifyApiKey` also answers a database fault with `valid: false` and leaves only this log of it.
 */
export const logBetterAuth = (
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  ...details: unknown[]
): void => {
  const prefixedMessage = `[Better Auth]: ${message}`;
  const refusal = details.find(isRefusal);
  if (refusal !== undefined) {
    // biome-ignore lint/suspicious/noConsole: Better Auth runs outside Effect, so its log goes to the Worker's console.
    console.info(`${prefixedMessage} ${refusal.message}`);
    return;
  }
  // biome-ignore lint/suspicious/noConsole: Better Auth runs outside Effect, so its log goes to the Worker's console.
  console[level](prefixedMessage, ...details);
};
