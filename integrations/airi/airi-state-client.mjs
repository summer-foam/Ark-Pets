/** Creates the AIRI-side transport; it does not attach to an AIRI host. */
export function createAiriStateClient({ url, token, timeoutMs = 1000 }) {
  let endpoint;
  try { endpoint = new URL(url); }
  catch { throw new Error('Invalid state endpoint'); }
  // Match the bridge's literal IPv4 listener; do not resolve hostnames.
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1'
    || endpoint.pathname !== '/state' || endpoint.search || endpoint.hash
    || endpoint.username || endpoint.password) {
    throw new Error('State endpoint must be http://127.0.0.1:<port>/state');
  }
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token))
    throw new Error('Invalid bridge token');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
    throw new Error('Timeout must be an integer between 1 and 30000 milliseconds');

  return async function sendState(message) {
    if (!message || !['thinking', 'voicing', 'silent'].includes(message.state))
      throw new Error('Invalid AIRI state');
    const state = message.state;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state }),
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Rejected response');
      }
      const acknowledgement = await response.json();
      if (acknowledgement?.accepted !== true || acknowledgement.state !== state)
        throw new Error('Invalid acknowledgement');
    }
    catch {
      // Never expose response bodies, URLs, credentials, or fetch error causes.
      throw new Error(controller.signal.aborted
        ? 'Bridge state request timed out'
        : 'Bridge state request failed');
    }
    finally { clearTimeout(timer); }
  };
}
