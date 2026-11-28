import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startApp } from '../support.ts';

describe('the greetings module', () => {
  const call = startApp();

  it('gives each greeting its own id, counting up', async () => {
    const first = await call('POST', '/greetings', { text: 'Hello' });
    const second = await call('POST', '/greetings', { text: 'Hi' });
    assert.equal(second.json!.id, (first.json!.id as number) + 1);
  });

  it('answers 404 for a path or method it does not have', async () => {
    assert.deepEqual(await call('DELETE', '/greetings'), { status: 404, json: { error: 'not found' } });
    assert.deepEqual(await call('GET', '/greetings/1/extra'), { status: 404, json: { error: 'not found' } });
  });

  it('leaves the health check to the server', async () => {
    assert.deepEqual(await call('GET', '/health'), { status: 200, json: { status: 'ok' } });
  });
});
