import type { Session } from "../model.ts";

export function sessionKey(session: Pick<Session, "id" | "key">) {
  return session.key ?? session.id;
}

export function sessionReference(sessions: readonly Session[], session: Session) {
  return sessions.some((other) => other !== session && other.id === session.id) ? sessionKey(session) : session.id;
}

export function findSessionIndex(sessions: readonly Pick<Session, "id" | "key" | "pr">[], key: string): number {
  // Older payloads only have an abbreviated ID. Never guess when that ID is ambiguous.
  const index = sessions.findIndex((session) => sessionKey(session) === key);
  if (index < 0 || sessions[index].pr === -1 || sessions.some((session, i) => i !== index && sessionKey(session) === key)) return -1;
  return index;
}
