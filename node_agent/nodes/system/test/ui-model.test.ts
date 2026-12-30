// The page's own logic without a browser: the permission table's checkboxes, which rows a save would
// write, the timezone list, and how a time is said. The components draw what these answer; nothing
// here needs a DOM.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  atText,
  callersKey,
  callersOf,
  changedRows,
  editableRows,
  groupsOf,
  permissionNodes,
  rowKey,
  timezoneOptions,
  toggledNode,
  type PermissionRow,
} from '../src/ui/model.ts';

function row(over: Partial<PermissionRow> & { target: string; cap: string }): PermissionRow {
  return {
    callers: ['*'],
    defaultCallers: ['*'],
    source: 'default',
    editable: true,
    ...over,
  };
}

test('a caller list compares by its members, not by their order', () => {
  assert.equal(callersKey(['agent', 'bus']), callersKey(['bus', 'agent']));
  assert.notEqual(callersKey(['*']), callersKey(['agent']));
  assert.equal(callersKey([]), '');
});

test('a node box set on top of "allow everyone" means that node alone', () => {
  assert.deepEqual(toggledNode(['*'], 'agent', true), ['agent']);
  assert.deepEqual(toggledNode(['agent'], 'bus', true), ['agent', 'bus']);
  assert.deepEqual(toggledNode(['agent', 'bus'], 'agent', false), ['bus']);
  // Unticking a node that is not there changes nothing.
  assert.deepEqual(toggledNode(['agent'], 'bus', false), ['agent']);
  assert.deepEqual(toggledNode([], 'agent', true), ['agent']);
});

test('the checkboxes offered are every node the table mentions, never the wildcard', () => {
  const rows = [
    row({ target: 'agent', cap: 'chat', defaultCallers: ['*'], callers: ['*'] }),
    row({
      target: 'system',
      cap: 'settings',
      defaultCallers: ['runtime-control'],
      callers: ['bus', 'webui'],
    }),
    row({ target: 'history', cap: 'save', callers: [] }),
  ];
  assert.deepEqual(permissionNodes(rows), [
    'agent',
    'bus',
    'history',
    'runtime-control',
    'system',
    'webui',
  ]);
});

test('the table is the editable rows only, grouped by target in order', () => {
  const rows = [
    row({ target: 'system', cap: 'settings' }),
    row({ target: 'agent', cap: 'chat' }),
    row({ target: 'agent', cap: 'status' }),
    row({ target: 'history', cap: 'authorize', editable: false }),
  ];
  const editable = editableRows(rows);
  assert.deepEqual(
    editable.map((one) => `${one.target}.${one.cap}`),
    ['system.settings', 'agent.chat', 'agent.status'],
  );
  const groups = groupsOf(editable);
  assert.deepEqual(
    groups.map((group) => [group.target, group.rows.length]),
    [
      ['agent', 2],
      ['system', 1],
    ],
  );
});

test('a row is saved with its edit when there is one, else with what the node holds', () => {
  const settings = row({ target: 'system', cap: 'settings', callers: ['runtime-control'] });
  assert.deepEqual(callersOf(settings, {}), ['runtime-control']);
  assert.deepEqual(callersOf(settings, { [rowKey(settings)]: ['agent'] }), ['agent']);
});

test('a save writes the rows whose checkboxes differ, and no others', () => {
  const a = row({ target: 'agent', cap: 'chat', callers: ['*'] });
  const b = row({ target: 'agent', cap: 'status', callers: ['webui'] });
  const drafts = {
    [rowKey(a)]: ['agent'],
    // The same members in another order are not a change.
    [rowKey(b)]: ['webui'],
  };
  assert.deepEqual(
    changedRows([a, b], drafts).map(({ row: one, callers }) => [one.cap, callers]),
    [['chat', ['agent']]],
  );
  assert.deepEqual(changedRows([a, b], {}), []);
});

test('the timezone list offers what the browser knows, and the stored zone besides', () => {
  const known = (): readonly string[] => ['UTC', 'Europe/Paris'];
  assert.deepEqual(timezoneOptions('Europe/Paris', known), ['UTC', 'Europe/Paris']);
  // A zone this browser never heard of is still offered, first, so the form holds the stored value.
  assert.deepEqual(timezoneOptions('Asia/Shanghai', known), [
    'Asia/Shanghai',
    'UTC',
    'Europe/Paris',
  ]);
  assert.deepEqual(timezoneOptions('', known), ['UTC', 'Europe/Paris']);
  // A browser that cannot enumerate its zones still gets a list to choose from.
  const fallback = timezoneOptions('', () => {
    throw new Error('no list');
  });
  assert.ok(fallback.includes('UTC') && fallback.includes('Asia/Shanghai'));
  assert.deepEqual(
    timezoneOptions('UTC', () => undefined),
    timezoneOptions('', () => undefined),
  );
});

test('a time is said in the language of the reader, an unreadable one as written', () => {
  const at = new Date('2026-12-30T15:04:05.000Z').toISOString();
  assert.match(atText(at, 'en'), /2026/);
  assert.notEqual(atText(at, 'en'), at);
  assert.equal(atText('not a date', 'en'), 'not a date');
});
