import { body, send, type Handler } from '../../../http.ts';
import { checkedText, type GreetingStore } from '../../store.ts';

/** POST /greetings, body {"text": "..."}: adds a greeting and answers 201 with it. */
export function addGreeting(store: GreetingStore): Handler {
  return async ({ method, parts, request, response }) => {
    if (method !== 'POST' || parts.length !== 1 || parts[0] !== 'greetings') return false;
    const text = checkedText((await body(request)).text);
    send(response, 201, store.add(text));
    return true;
  };
}
