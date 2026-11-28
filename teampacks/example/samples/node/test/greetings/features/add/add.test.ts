import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startApp } from '../../../support.ts';

describe('adding a greeting', () => {
  const call = startApp();

  it('answers 201 with the greeting, its text trimmed', async () => {
    const added = await call('POST', '/greetings', { text: '  Hello  ' });
    assert.equal(added.status, 201);
    assert.equal(added.json!.text, 'Hello');
    assert.equal(typeof added.json!.id, 'number');
  });

  it('refuses a greeting with no text, or text that is not text', async () => {
    assert.deepEqual(await call('POST', '/greetings', { text: '   ' }), { status: 400, json: { error: 'text must be text' } });
    assert.deepEqual(await call('POST', '/greetings', { text: 7 }), { status: 400, json: { error: 'text must be text' } });
  });

  it('refuses text longer than 100 characters', async () => {
    assert.deepEqual(await call('POST', '/greetings', { text: 'a'.repeat(101) }), { status: 400, json: { error: 'text must be at most 100 characters' } });
  });

  it('refuses a body that is not a JSON object', async () => {
    assert.deepEqual(await call('POST', '/greetings', 'hello'), { status: 400, json: { error: 'the body must be JSON' } });
    assert.deepEqual(await call('POST', '/greetings', [1]), { status: 400, json: { error: 'the body must be a JSON object' } });
  });
});
