import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionHint } from '../../src/connections/hint.ts';

test('connection hint: an agent without tools hears about every connection and where to add it', () => {
  const hint = connectionHint([]);
  assert.match(hint, /calendar, mail, GitHub, Notion, Linear, Sentry, Stripe, Asana/);
  assert.match(hint, /Settings › Connections/);
  assert.match(hint, /do not guess or invent/);
});

test('connection hint: connections the agent already has are left out', () => {
  const hint = connectionHint([
    { tool: 'calendar_events', serverName: 'calendar' },
    { tool: 'mail_search', serverName: 'mail' },
    { tool: 'notion-search', serverName: 'Notion' },
  ]);
  assert.doesNotMatch(hint, /calendar|mail|Notion/);
  assert.match(hint, /GitHub, Linear, Sentry, Stripe, Asana/);
});

test('connection hint: nothing is added when every connection is there', () => {
  const tools = [
    { tool: 'calendar_events' }, { tool: 'mail_read' }, { tool: 'github_pr_list' },
    ...['Notion', 'Linear 2', 'sentry', 'Stripe', 'Asana'].map((serverName) => ({ tool: 'search', serverName })),
  ];
  assert.equal(connectionHint(tools), '');
});

test('connection hint: the same tools give the same text (the cached prefix does not move)', () => {
  const tools = [{ tool: 'web_search', serverName: 'web-search' }];
  assert.equal(connectionHint(tools), connectionHint(new Map([['a', tools[0]]]).values()));
});
