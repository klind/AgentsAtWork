import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startApp } from '../../../support.ts';

describe('listing the greetings', () => {
  const call = startApp();

  it('answers an empty list when there are none', async () => {
    assert.deepEqual(await call('GET', '/greetings'), { status: 200, json: { greetings: [] } });
  });

  it('lists the greetings in the order they were added', async () => {
    await call('POST', '/greetings', { text: 'Hello' });
    await call('POST', '/greetings', { text: 'Hi' });
    const texts = ((await call('GET', '/greetings')).json!.greetings as { text: string }[]).map((greeting) => greeting.text);
    assert.deepEqual(texts, ['Hello', 'Hi']);
  });
});
