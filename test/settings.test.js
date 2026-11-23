import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSettings } from '../src/settings.js';

test('merges nested overrides while replacing arrays and preserving explicit values', () => {
  const template = { name: 'Template', game_password: '', visibility: { public: true, lan: true }, tags: ['old'], auto_pause: true };
  const overrides = { game_password: 'a"b\\c', visibility: { public: false }, tags: ['new'], auto_pause: false };
  const result = mergeSettings(template, overrides);
  assert.deepEqual(result, { name: 'Template', game_password: 'a"b\\c', visibility: { public: false, lan: true }, tags: ['new'], auto_pause: false });
  result.visibility.lan = false;
  result.tags.push('extra');
  assert.equal(template.visibility.lan, true);
  assert.deepEqual(overrides.tags, ['new']);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('treats null as an explicit replacement rather than deletion', () => {
  assert.deepEqual(mergeSettings({ value: 1 }, { value: null }), { value: null });
});

test('rejects invalid input and unsafe keys, including nested array contents', () => {
  assert.throws(() => mergeSettings([], {}), /JSON objects/);
  assert.throws(() => mergeSettings({}, { value: undefined }), /JSON values/);
  assert.throws(() => mergeSettings({}, JSON.parse('{"nested":[{"__proto__":{"polluted":true}}]}')), /Unsupported settings key/);
  assert.equal({}.polluted, undefined);
});
