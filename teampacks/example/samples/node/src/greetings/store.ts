import { ValidationError } from '../http.ts';

export interface Greeting {
  id: number;
  text: string;
}

/** The most characters a greeting may have, after trimming. */
const MAX_TEXT_LENGTH = 100;

/** The text as it is stored. Throws when it is not text, is empty, or is too long. */
export function checkedText(text: unknown): string {
  if (typeof text !== 'string' || text.trim() === '') throw new ValidationError('text must be text');
  const trimmed = text.trim();
  if ([...trimmed].length > MAX_TEXT_LENGTH) throw new ValidationError(`text must be at most ${MAX_TEXT_LENGTH} characters`);
  return trimmed;
}

/** The greetings, kept in memory. One instance per server. */
export class GreetingStore {
  private readonly greetings: Greeting[] = [];
  private nextId = 1;

  add(text: string): Greeting {
    const greeting = { id: this.nextId++, text };
    this.greetings.push(greeting);
    return greeting;
  }

  /** Every greeting, in the order they were added. */
  all(): Greeting[] {
    return [...this.greetings];
  }
}
