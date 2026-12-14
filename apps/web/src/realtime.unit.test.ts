import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { io } from 'socket.io-client';
import { subscribeProject } from './realtime';
vi.mock('socket.io-client', () => ({ io: vi.fn() }));

it('shares a project socket, resubscribes on reconnect and releases it after the last hook', () => {
  const events = new EventEmitter();
  const socket = {
    on: events.on.bind(events),
    emit: vi.fn((_type, _scope, ack: (reply: { ok: true }) => void) =>
      ack({ ok: true }),
    ),
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: events.removeAllListeners.bind(events),
  };
  vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
  const projectId = '03781c10-7543-4da0-9320-9d85ed9a412c';
  const a = vi.fn(),
    b = vi.fn(),
    resync = vi.fn();
  const leaveA = subscribeProject(projectId, a, resync);
  const resyncB = vi.fn();
  const leaveB = subscribeProject(projectId, b, resyncB);
  expect(socket.connect).toHaveBeenCalledTimes(1);
  events.emit('connect');
  events.emit('connect');
  expect(socket.emit).toHaveBeenCalledTimes(2);
  expect(socket.emit).toHaveBeenCalledWith(
    'project.subscribe',
    { projectId },
    expect.any(Function),
  );
  expect(resync).toHaveBeenCalledTimes(1);
  const event = {
    id: 'msg-1',
    type: 'project.updated',
    payload: { projectId },
  };
  events.emit('project.event', {
    ...event,
    payload: { projectId: 'another-project' },
  });
  events.emit('project.event', event);
  events.emit('project.event', event);
  expect(a).toHaveBeenCalledExactlyOnceWith(event);
  expect(b).toHaveBeenCalledExactlyOnceWith(event);
  leaveA();
  expect(socket.disconnect).not.toHaveBeenCalled();
  events.emit('project.event', { ...event, id: 'msg-2' });
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledTimes(2);
  for (const type of ['permissions.changed', 'project.member.changed']) {
    events.emit('project.event', {...event, type, id: type});
  }
  expect(resyncB).toHaveBeenCalledTimes(3);
  leaveB();
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});

it('rechecks an access-sensitive result when its project subscription becomes active', () => {
  const events = new EventEmitter();
  const socket = {
    connected: true,
    on: events.on.bind(events),
    emit: vi.fn((_type, _scope, ack: (reply: {ok: true}) => void) => ack({ok: true})),
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: events.removeAllListeners.bind(events),
  };
  vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
  const id = 'c8152d18-7249-469a-83c3-768673c56b42';
  const initial = vi.fn();
  const later = vi.fn();
  const options = {resyncOnJoin: true};
  const leaveInitial = subscribeProject(id, vi.fn(), initial, options);
  try {
    expect(initial).not.toHaveBeenCalled();
    events.emit('connect');
    expect(initial).toHaveBeenCalledTimes(1);
    const leaveLater = subscribeProject(id, vi.fn(), later, options);
    try {
      expect(later).toHaveBeenCalledTimes(1);
      const permissionChange = {id: 'acl-event', type: 'permissions.changed', payload: {projectId: id}};
      events.emit('project.event', permissionChange);
      events.emit('project.event', permissionChange);
      expect(initial).toHaveBeenCalledTimes(2);
      expect(later).toHaveBeenCalledTimes(2);
    } finally {
      leaveLater();
    }
  } finally {
    leaveInitial();
  }
});

it('shares a private user socket, subscribes without a user identifier and resyncs on reconnect', async () => {
  const realtime = await import('./realtime');
  expect(realtime.subscribeUser).toBeTypeOf('function');
  const events = new EventEmitter();
  const socket = {
    on: events.on.bind(events),
    emit: vi.fn((_name, ack: (reply: {ok: true}) => void) => ack({ok: true})),
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: events.removeAllListeners.bind(events),
  };
  vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
  const userId = '03781c10-7543-4da0-9320-9d85ed9a412c';
  const first = vi.fn();
  const other = vi.fn();
  const resync = vi.fn();
  const leaveFirst = realtime.subscribeUser(userId, 'notification.changed', first, resync);
  const leaveOther = realtime.subscribeUser(userId, 'notification.changed', other);
  expect(socket.connect).toHaveBeenCalledTimes(1);
  events.emit('connect');
  events.emit('connect');
  expect(socket.emit.mock.calls).toEqual([
    ['user.subscribe', expect.any(Function)], ['user.subscribe', expect.any(Function)],
  ]);
  expect(resync).toHaveBeenCalledTimes(2);
  events.emit('notification.changed');
  expect(first).toHaveBeenCalledExactlyOnceWith();
  expect(other).toHaveBeenCalledExactlyOnceWith();
  leaveFirst();
  events.emit('notification.changed');
  expect(first).toHaveBeenCalledTimes(1);
  expect(other).toHaveBeenCalledTimes(2);
  expect(socket.disconnect).not.toHaveBeenCalled();
  leaveOther();
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});
