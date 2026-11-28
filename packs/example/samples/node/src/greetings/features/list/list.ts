import { send, type Handler } from '../../../http.ts';
import type { GreetingStore } from '../../store.ts';

/** GET /greetings: every greeting, in the order they were added. */
export function listGreetings(store: GreetingStore): Handler {
  return async ({ method, parts, response }) => {
    if (method !== 'GET' || parts.length !== 1 || parts[0] !== 'greetings') return false;
    send(response, 200, { greetings: store.all() });
    return true;
  };
}
