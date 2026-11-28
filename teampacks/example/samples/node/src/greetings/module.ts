import type { Handler } from '../http.ts';
import { addGreeting } from './features/add/add.ts';
import { listGreetings } from './features/list/list.ts';
import { GreetingStore } from './store.ts';

/** The greetings module: its features, asked in turn. A new feature is one more line here. */
export function greetings(store: GreetingStore = new GreetingStore()): Handler {
  const features: Handler[] = [addGreeting(store), listGreetings(store)];
  return async (route) => {
    for (const feature of features) if (await feature(route)) return true;
    return false;
  };
}
