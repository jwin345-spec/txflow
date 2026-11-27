import { ProviderError, classifyRpcError } from '../errors.js';

/**
 * Runs an RPC call with a deadline and guarantees that whatever comes out is a `ProviderError`.
 * JavaScript cannot cancel the underlying request; a late result is ignored.
 */
export async function guardRpc<T>(
  label: string,
  timeoutMs: number,
  call: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ProviderError('timeout', `${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  const attempt = Promise.resolve().then(call);
  attempt.catch(() => undefined); // a late rejection after the deadline must not go unhandled
  try {
    return await Promise.race([attempt, deadline]);
  } catch (error) {
    throw classifyRpcError(error);
  } finally {
    clearTimeout(timer);
  }
}
