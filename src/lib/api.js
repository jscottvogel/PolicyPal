import { generateClient } from 'aws-amplify/data';

let _client;
export function getClient() {
  if (!_client) _client = generateClient();
  return _client;
}

/** Parse an AWSJSON value that may be double (or more) encoded. */
export function parseJsonDeep(value, maxDepth = 5) {
  let v = value;
  for (let i = 0; i < maxDepth && typeof v === 'string'; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      break;
    }
  }
  return v;
}

/** Unwrap the {ok,data}|{ok:false,error} envelope. */
export function unwrapEnvelope(raw) {
  const env = parseJsonDeep(raw);
  if (env == null) throw new Error('Empty response from API');
  if (typeof env !== 'object') throw new Error('Malformed API response');
  if (env.ok === false) {
    const err = env.error;
    throw new Error(typeof err === 'string' ? err : err?.message || 'Request failed');
  }
  if ('ok' in env) return parseJsonDeep(env.data);
  return env;
}

export async function callApi(action, payload = {}, { mutation = false } = {}) {
  const client = getClient();
  const op = mutation ? client.mutations?.policyMutation : client.queries?.policyQuery;
  if (!op) throw new Error('Platform API is not available (backend not deployed?)');
  const { data, errors } = await op({ action, payload: JSON.stringify(payload ?? {}) });
  if (errors?.length) throw new Error(errors[0].message || 'GraphQL error');
  return unwrapEnvelope(data);
}

export const mutate = (action, payload) => callApi(action, payload, { mutation: true });
