/**
 * Shared wire protocol. Versioned from the first message: a server and client
 * that disagree on `v` must refuse to talk rather than half-work.
 */
export const PROTOCOL_VERSION = 1 as const;

export interface PlayerSnapshot {
  id: number;
  x: number;
  y: number;
}

export interface Snapshot {
  tick: number;
  players: PlayerSnapshot[];
}

export type ClientMessage = { v: 1; t: "input"; seq: number; dx: number; dy: number } | { v: 1; t: "ping"; ts: number };

export type ServerMessage =
  | { v: 1; t: "welcome"; id: number; tick: number; snapshot: Snapshot }
  | { v: 1; t: "snapshot"; tick: number; players: PlayerSnapshot[]; ack: Record<number, number> }
  | { v: 1; t: "pong"; ts: number }
  | { v: 1; t: "error"; code: string; message: string };

export function isClientMessage(value: unknown): value is ClientMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  if (m.v !== PROTOCOL_VERSION) return false;
  if (m.t === "input") {
    return typeof m.seq === "number" && Number.isInteger(m.seq) && m.seq > 0 && typeof m.dx === "number" && typeof m.dy === "number";
  }
  if (m.t === "ping") return typeof m.ts === "number";
  return false;
}
