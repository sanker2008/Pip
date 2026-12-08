import assert from 'node:assert/strict';
import test from 'node:test';
import { insertSwarmCommand } from '../web/workspace.js';

test('the Swarm shortcut preserves drafts and only inserts one native command', () => {
  for (const [draft, expected] of [
    ['', '/swarm '], ['/swarm', '/swarm '], ['手写任务\n第二行', '/swarm 手写任务\n第二行'],
    ['  /swarm 已有任务', '  /swarm 已有任务'],
  ]) {
    const events = [];
    const input = {
      value: draft, maxLength: 100, focus() {}, setSelectionRange() {},
      setRangeText(text, start, end) { this.value = this.value.slice(0,start) + text + this.value.slice(end); },
      dispatchEvent(event) { events.push(event.type); },
    };
    insertSwarmCommand(input);
    insertSwarmCommand(input);
    assert.equal(input.value, expected);
    assert.deepEqual(events, expected === draft ? [] : ['input']);
  }
});

test('inserting Swarm never truncates a draft that has reached its length limit', () => {
  const input = {
    value: '完整草稿', maxLength: 4, focus() {},
    setCustomValidity(text) { this.error = text; },
    reportValidity() { assert.match(this.error, /\/swarm/); },
  };
  insertSwarmCommand(input);
  assert.equal(input.value, '完整草稿');
  assert.equal(input.error, '');
});
