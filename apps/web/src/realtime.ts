import { useContext, useEffect, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import type {
  DeliveredEvent,
  ProjectClientEvents,
  ProjectServerEvents,
} from '@taskcup/shared';
import {SnapshotReads} from './ui/hooks';

type Subscriber = {
  receive: (event: DeliveredEvent) => void;
  resync?: () => void;
  resyncOnJoin?: boolean;
};
type Room = {
  socket: Socket<ProjectServerEvents, ProjectClientEvents>;
  subscribers: Set<Subscriber>;
  subscribed: boolean;
  report?: {id: string; refresh: () => void};
};
const rooms = new Map<string, Room>();

function followReport(projectId: string, room: Room) {
  const report = room.report;
  room.socket.emit('report.subscribe', report ? {projectId,reportId:report.id} : null, () => {
    if (report && room.report === report) report.refresh();
  });
}

function openRoom(projectId: string): Room {
  const socket: Room['socket'] = io({
    autoConnect: false,
    transports: ['websocket'],
  });
  const subscribers = new Set<Subscriber>();
  const recent = new Set<string>();
  const room: Room = {socket, subscribers, subscribed: false};
  socket.on('connect', () => {
    socket.emit('project.subscribe', { projectId }, (reply) => {
      // Re-fetch through HTTP to apply current access and fill any gaps after reconnect.
      for (const subscriber of subscribers) {
        if (room.subscribed || 'error' in reply || subscriber.resyncOnJoin) subscriber.resync?.();
      }
      room.subscribed = 'ok' in reply;
    });
    if (room.report) followReport(projectId,room);
  });
  socket.on('report.filters.changed', reportId => {
    if (room.report?.id === reportId) room.report.refresh();
  });
  socket.on('project.event', (event) => {
    if (
      !('projectId' in event.payload) ||
      event.payload.projectId !== projectId ||
      recent.has(event.id)
    )
      return;
    recent.add(event.id);
    if (recent.size > 256) recent.delete(recent.values().next().value!);
    for (const subscriber of subscribers) {
      subscriber.receive(event);
      if (event.type === 'permissions.changed' || event.type === 'project.member.changed')
        subscriber.resync?.();
    }
  });
  socket.on('disconnect', (reason) => {
    // Socket.IO automatically reconnects transport failures. A server disconnect may revoke a session.
    if (reason === 'io server disconnect') {
      for (const subscriber of subscribers) subscriber.resync?.();
    }
  });
  return room;
}

function projectRoom(projectId: string) {
  let room = rooms.get(projectId);
  if (!room) {
    room = openRoom(projectId);
    rooms.set(projectId, room);
  }
  return room;
}

function closeUnusedRoom(projectId: string, room: Room) {
  if (room.subscribers.size || room.report || rooms.get(projectId) !== room) return;
  room.socket.removeAllListeners();
  room.socket.disconnect();
  rooms.delete(projectId);
}

export function subscribeProject(
  projectId: string,
  receive: Subscriber['receive'],
  resync?: () => void,
  {resyncOnJoin = false}: {resyncOnJoin?: boolean} = {},
) {
  const room = projectRoom(projectId);
  const subscriber = { receive, resync, resyncOnJoin };
  room.subscribers.add(subscriber);
  if (room.subscribers.size === 1) room.socket.connect();
  else if (resyncOnJoin && room.socket.connected && room.subscribed) resync?.();
  return () => {
    if (room.subscribers.delete(subscriber)) closeUnusedRoom(projectId,room);
  };
}

export function useProjectEvents(
  projectId: string | undefined,
  receive: Subscriber['receive'],
  resync?: () => void,
) {
  const snapshot = useContext(SnapshotReads);
  const latest = useRef({ receive, resync });
  useEffect(() => {
    latest.current = { receive, resync };
  }, [receive, resync]);
  useEffect(() => {
    if (!projectId || snapshot) return;
    return subscribeProject(
      projectId,
      (event) => latest.current.receive(event),
      () => latest.current.resync?.(),
    );
  }, [projectId,snapshot]);
}

export function useReportFilterChanges(projectId: string, reportId: string | undefined, refresh: () => void) {
  const latest = useRef(refresh);
  useEffect(() => {latest.current = refresh;}, [refresh]);
  useEffect(() => {
    if (!reportId) return;
    const room = projectRoom(projectId);
    const report = {id:reportId.toLowerCase(),refresh:() => latest.current()};
    room.report = report;
    if (room.socket.connected) followReport(projectId,room);
    else room.socket.connect();
    return () => {
      if (room.report !== report) return;
      delete room.report;
      if (room.socket.connected) followReport(projectId,room);
      closeUnusedRoom(projectId,room);
    };
  }, [projectId,reportId]);
}

const userEvents = ['notification.changed', 'identity.preferences.changed'] as const;
type UserEvent = typeof userEvents[number];
type UserSubscriber = {
  event: UserEvent;
  receive: () => void;
  resync?: () => void;
};
type UserRoom = {socket: Room['socket']; subscribers: Set<UserSubscriber>};
const userRooms = new Map<string, UserRoom>();

function openUserRoom(): UserRoom {
  const socket: Room['socket'] = io({autoConnect: false, transports: ['websocket']});
  const subscribers = new Set<UserSubscriber>();
  const resync = () => {
    for (const subscriber of subscribers) subscriber.resync?.();
  };
  socket.on('connect', () => {
    // The initial HTTP request may finish before the server joins the room.
    socket.emit('user.subscribe', resync);
  });
  for (const event of userEvents) {
    socket.on(event, () => {
      for (const subscriber of subscribers) {
        if (subscriber.event === event) subscriber.receive();
      }
    });
  }
  socket.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') resync();
  });
  return {socket, subscribers};
}

export function subscribeUser(
  userId: string,
  event: UserEvent,
  receive: UserSubscriber['receive'],
  resync?: UserSubscriber['resync'],
) {
  // The user ID only keys the local connection. The gateway derives it from the cookie.
  let room = userRooms.get(userId);
  if (!room) {
    room = openUserRoom();
    userRooms.set(userId, room);
  }
  const subscriber = {event, receive, resync};
  room.subscribers.add(subscriber);
  if (room.subscribers.size === 1) room.socket.connect();
  return () => {
    if (!room.subscribers.delete(subscriber) || room.subscribers.size) return;
    room.socket.removeAllListeners();
    room.socket.disconnect();
    userRooms.delete(userId);
  };
}

export function useUserEvents(
  userId: string,
  event: UserEvent,
  receive: UserSubscriber['receive'],
  resync?: UserSubscriber['resync'],
) {
  const latest = useRef({receive, resync});
  useEffect(() => {
    latest.current = {receive, resync};
  }, [receive, resync]);
  useEffect(() => subscribeUser(
    userId,
    event,
    () => latest.current.receive(),
    () => latest.current.resync?.(),
  ), [userId, event]);
}

export function useBulkTaskEvents(taskId: string | undefined, refresh: () => void) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);
  useEffect(() => {
    if (!taskId) return;
    const socket: Room['socket'] = io({transports:['websocket']});
    socket.on('connect', () => socket.emit('bulk.task.subscribe',{taskId},() => latest.current()));
    socket.on('bulk.task.changed', () => latest.current());
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [taskId]);
}
