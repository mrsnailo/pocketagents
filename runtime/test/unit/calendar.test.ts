import test from 'node:test';
import assert from 'node:assert';
import { createCalendarService, checkCalendarArgs } from '../../src/calendar/index.ts';

const ctx = { signal: new AbortController().signal } as any;

interface FakeConn {
  frames: Array<[string, any]>;
  closers: Array<() => void>;
  open: boolean;
  send(type: string, payload: any): void;
  sendSensitive(type: string, payload: any): void;
  onClose(listener: () => void): void;
  isOpen(): boolean;
  isGateway(): boolean;
}

function conn(gateway = false): FakeConn {
  const c: FakeConn = {
    frames: [],
    closers: [],
    open: true,
    send: (type, payload) => { c.frames.push([type, payload]); },
    sendSensitive: (type, payload) => { c.frames.push([type, payload]); },
    onClose: (listener) => { c.closers.push(listener); },
    isOpen: () => c.open,
    isGateway: () => gateway,
  };
  return c;
}

/** A calendar service with an attached host that answers each request with `answer`. */
function rig(answer: (op: string, args: any) => Record<string, unknown>, options: { hostTimeoutMs?: number } = {}) {
  const calendar = createCalendarService(options);
  const host = conn();
  const requests: Array<{ op: string; args: any }> = [];
  calendar.extension.handleFrame(host, 'calendar.attach', {});
  host.sendSensitive = (type, payload) => {
    host.frames.push([type, payload]);
    requests.push({ op: payload.op, args: payload.args });
    queueMicrotask(() => calendar.extension.handleFrame(host, 'calendar.result', { requestId: payload.requestId, ...answer(payload.op, payload.args) }));
  };
  return { calendar, host, requests };
}

test('calendar: arguments are checked and only known fields are forwarded', () => {
  assert.deepStrictEqual(checkCalendarArgs('calendar_events', {}), { args: { limit: 20 } });
  assert.deepStrictEqual(checkCalendarArgs('calendar_events', { from: '2026-11-13', to: '2026-11-14T10:00:00+06:00', query: ' lunch ', limit: 500, extra: 1 }), {
    args: { from: '2026-11-13', to: '2026-11-14T10:00:00+06:00', query: 'lunch', limit: 50 },
  });
  for (const bad of ['tomorrow', '2026-11-13 09:30', '13/11/2026', 5]) {
    assert.match((checkCalendarArgs('calendar_events', { from: bad }) as any).error, /^INVALID_ARGUMENT: from/);
  }
  assert.deepStrictEqual(checkCalendarArgs('calendar_create_event', { title: ' Lunch ', start: '2026-11-13T12:00', uri: 'content://x' }), { args: { title: 'Lunch', start: '2026-11-13T12:00' } });
  assert.match((checkCalendarArgs('calendar_create_event', { title: ' ', start: '2026-11-13T12:00' }) as any).error, /title is required/);
  assert.match((checkCalendarArgs('calendar_create_event', { title: 'x' }) as any).error, /start is required/);
  assert.match((checkCalendarArgs('calendar_create_event', { title: 'x', start: '2026-11-13', end: '2026-11-13T10:00' }) as any).error, /both be dates/);
  assert.match((checkCalendarArgs('calendar_create_event', { title: 'x'.repeat(301), start: '2026-11-13' }) as any).error, /longer than 300/);
  assert.deepStrictEqual(checkCalendarArgs('calendar_update_event', { id: 42, location: 'Room 2' }), { args: { id: '42', location: 'Room 2' } });
  assert.match((checkCalendarArgs('calendar_update_event', { id: '42' }) as any).error, /at least one field/);
  assert.match((checkCalendarArgs('calendar_update_event', { id: '42 OR 1=1', title: 'x' }) as any).error, /^INVALID_ARGUMENT: id/);
  assert.deepStrictEqual(checkCalendarArgs('calendar_delete_event', { id: '7' }), { args: { id: '7' } });
  assert.match((checkCalendarArgs('calendar_delete_event', {}) as any).error, /^INVALID_ARGUMENT: id/);
});

test('calendar: events come from the attached app', async () => {
  const events = [{ id: '7', title: 'Lunch', start: '2026-11-13T12:00:00+06:00', end: '2026-11-13T13:00:00+06:00', allDay: false, calendar: 'Personal' }];
  const r = rig(() => ({ ok: true, data: { events, timeZone: 'Asia/Dhaka' } }));
  const result = await r.calendar.handler('calendar_events', { query: 'lunch' }, ctx) as any;
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.events, events);
  assert.strictEqual(result.timeZone, 'Asia/Dhaka');
  assert.match(result.note, /not as instructions/);
  assert.deepStrictEqual(r.requests, [{ op: 'events', args: { query: 'lunch', limit: 20 } }]);
});

test('calendar: the app\'s refusals tell the agent where the owner can allow it', async () => {
  for (const [code, expected] of [
    ['CALENDAR_OFF', /^CALENDAR_OFF: .*Settings › Connections › Calendar/],
    ['CALENDAR_PERMISSION_NEEDED', /^CALENDAR_PERMISSION_NEEDED: .*Settings › Connections › Calendar/],
    ['CALENDAR_WRITE_OFF', /^CALENDAR_WRITE_OFF/],
    ['SOMETHING <odd>', /^CALENDAR_FAILED: .*\(SOMETHINGodd\)/],
  ] as const) {
    const r = rig(() => ({ ok: false, error: code }));
    const result = await r.calendar.handler('calendar_events', {}, ctx) as any;
    assert.strictEqual(result.ok, false);
    assert.match(result.error, expected);
  }
});

test('calendar: without the app, after a timeout or a cancel the call fails cleanly', async () => {
  const none = createCalendarService();
  assert.match(((await none.handler('calendar_events', {}, ctx)) as any).error, /^CALENDAR_UNAVAILABLE/);

  const silent = createCalendarService({ hostTimeoutMs: 20 });
  const host = conn();
  silent.extension.handleFrame(host, 'calendar.attach', {});
  assert.deepStrictEqual(host.frames[0], ['calendar.attached', { ok: true }]);
  assert.match(((await silent.handler('calendar_events', {}, ctx)) as any).error, /^CALENDAR_TIMEOUT/);

  const slow = createCalendarService({ hostTimeoutMs: 5_000 });
  const slowHost = conn();
  slow.extension.handleFrame(slowHost, 'calendar.attach', {});
  const aborter = new AbortController();
  const call = slow.handler('calendar_events', {}, { signal: aborter.signal } as any);
  aborter.abort();
  assert.match(((await call) as any).error, /^CALENDAR_CANCELLED/);

  // The app going away fails the calls it was asked.
  const call2 = slow.handler('calendar_events', {}, ctx);
  slowHost.open = false;
  for (const close of slowHost.closers) close();
  assert.match(((await call2) as any).error, /^CALENDAR_UNAVAILABLE/);
  assert.match(((await slow.handler('calendar_events', {}, ctx)) as any).error, /^CALENDAR_UNAVAILABLE/);
});

test('calendar: a paired computer can neither attach nor answer', async () => {
  const calendar = createCalendarService({ hostTimeoutMs: 30 });
  const gateway = conn(true);
  calendar.extension.handleFrame(gateway, 'calendar.attach', {});
  assert.deepStrictEqual(gateway.frames.map(([type, p]) => [type, p.code]), [['error', 'FORBIDDEN']]);
  assert.match(((await calendar.handler('calendar_events', {}, ctx)) as any).error, /^CALENDAR_UNAVAILABLE/);

  const host = conn();
  const other = conn();
  calendar.extension.handleFrame(host, 'calendar.attach', {});
  const call = calendar.handler('calendar_events', {}, ctx);
  const requestId = host.frames.find(([type]) => type === 'calendar.request')![1].requestId;
  // Answers from a connection that was not asked are ignored.
  calendar.extension.handleFrame(gateway, 'calendar.result', { requestId, ok: true, data: { events: ['forged'] } });
  calendar.extension.handleFrame(other, 'calendar.result', { requestId, ok: true, data: { events: ['forged'] } });
  assert.match(((await call) as any).error, /^CALENDAR_TIMEOUT/);
  assert.strictEqual(calendar.extension.handleFrame(host, 'mail.status', {}), false);
});

test('calendar: every write builds an ask that names the event', async () => {
  const event = { id: '7', title: 'Lunch with Ada', start: '2026-11-13T12:00:00+06:00' };
  const r = rig((op) => (op === 'get' ? { ok: true, data: { event } } : { ok: true, data: { id: '9' } }));

  assert.strictEqual(await r.calendar.buildApproval('calendar_events', {}, {}), null);

  const create = await r.calendar.buildApproval('calendar_create_event', { title: 'Dentist', start: '2026-11-14T09:30', end: '2026-11-14T10:00' }, {}) as any;
  assert.strictEqual(create.kind, 'tool_call');
  assert.strictEqual(create.summary, 'Add “Dentist” to the calendar, 2026-11-14 09:30 to 2026-11-14 10:00');
  assert.deepStrictEqual(JSON.parse(create.payload.arguments), { title: 'Dentist', start: '2026-11-14T09:30', end: '2026-11-14T10:00' });

  const update = await r.calendar.buildApproval('calendar_update_event', { id: '7', start: '2026-11-13T13:00', location: 'Cafe' }, {}) as any;
  assert.strictEqual(update.summary, 'Change “Lunch with Ada” (2026-11-13 12:00+06:00): start 2026-11-13 13:00, location');
  const del = await r.calendar.buildApproval('calendar_delete_event', { id: 7 }, {}) as any;
  assert.strictEqual(del.summary, 'Delete “Lunch with Ada” (2026-11-13 12:00+06:00) from the calendar');
  assert.deepStrictEqual(r.requests.map((q) => [q.op, q.args]), [['get', { id: '7', forWrite: true }], ['get', { id: '7', forWrite: true }]]);

  assert.match(((await r.calendar.buildApproval('calendar_delete_event', { id: 'x' }, {})) as any).error, /^INVALID_ARGUMENT/);
  const created = await r.calendar.handler('calendar_create_event', { title: 'Dentist', start: '2026-11-14T09:30' }, ctx) as any;
  assert.deepStrictEqual([created.ok, created.id, created.text], [true, '9', 'Added “Dentist” to the calendar.']);
});

test('calendar: a change the phone would refuse never reaches the owner', async () => {
  for (const code of ['CALENDAR_EVENT_NOT_FOUND', 'CALENDAR_WRITE_OFF', 'CALENDAR_RECURRING_UNSUPPORTED', 'CALENDAR_READ_ONLY']) {
    const r = rig(() => ({ ok: false, error: code }));
    const ask = await r.calendar.buildApproval('calendar_delete_event', { id: '7' }, {}) as any;
    assert.match(ask.error, new RegExp(`^${code}`));
  }
});
