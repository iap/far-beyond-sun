import { describe, expect, it } from "vitest";
import { ERROR_CODES, MAX_LEVEL, MAX_TOKEN_LENGTH, PROTOCOL_VERSION, SIM_VERSION, isClientMessage, messageVersion, type ErrorCode } from "../src";

const v = PROTOCOL_VERSION;

describe("wire protocol", () => {
  it("keeps server_outdated as an additive error code without bumping the version", () => {
    const code: ErrorCode = "server_outdated";
    expect(code).toBe("server_outdated");
    expect(PROTOCOL_VERSION).toBe(8);
  });

  it("pins the simulation version the command log tag is derived from", () => {
    expect(SIM_VERSION).toBe(14);
  });

  it("accepts well-formed client messages", () => {
    expect(isClientMessage({ v, t: "hello" })).toBe(true);
    expect(isClientMessage({ v, t: "hello", token: "x".repeat(MAX_TOKEN_LENGTH) })).toBe(true);
    expect(isClientMessage({ v, t: "input", seq: 1, dx: -1, dy: 1 })).toBe(true);
    expect(isClientMessage({ v, t: "chat", text: "hi" })).toBe(true);
    expect(isClientMessage({ v, t: "group", with: "p_2" })).toBe(true);
    expect(isClientMessage({ v, t: "group_accept", from: "p_2" })).toBe(true);
    expect(isClientMessage({ v, t: "group_decline", from: "p_2" })).toBe(true);
    expect(isClientMessage({ v, t: "enter" })).toBe(true);
    expect(isClientMessage({ v, t: "return" })).toBe(true);
    expect(isClientMessage({ v, t: "attack", target: "e_1" })).toBe(true);
    expect(isClientMessage({ v, t: "ping", ts: 1 })).toBe(true);
  });

  it("allows extra unknown keys on an otherwise valid message", () => {
    expect(isClientMessage({ v, t: "hello", futureField: "ignored" })).toBe(true);
    expect(isClientMessage({ v, t: "enter", extra: { nested: true } })).toBe(true);
    expect(isClientMessage({ v, t: "attack", target: "e_1", clientSeq: 12 })).toBe(true);
  });

  it("rejects malformed messages instead of half-accepting them", () => {
    expect(isClientMessage(null)).toBe(false);
    expect(isClientMessage("hello")).toBe(false);
    expect(isClientMessage([v, "enter"])).toBe(false);
    expect(isClientMessage(Object.assign([], { v, t: "enter" }))).toBe(false);
    expect(isClientMessage(Object.create({ v, t: "enter" }))).toBe(false);
    expect(isClientMessage(Object.create({ v }))).toBe(false);
    expect(isClientMessage({ t: "hello" })).toBe(false);
    expect(isClientMessage({ v: v + 1, t: "hello" })).toBe(false);
    expect(isClientMessage({ v, t: "nope" })).toBe(false);
    expect(isClientMessage({ v, t: "hello", token: "" })).toBe(false);
    expect(isClientMessage({ v, t: "hello", token: "x".repeat(MAX_TOKEN_LENGTH + 1) })).toBe(false);
    expect(isClientMessage({ v, t: "input", seq: 0, dx: 0, dy: 0 })).toBe(false);
    expect(isClientMessage({ v, t: "input", seq: 1.5, dx: 0, dy: 0 })).toBe(false);
    expect(isClientMessage({ v, t: "input", seq: 1, dx: "1", dy: 0 })).toBe(false);
    expect(isClientMessage({ v, t: "input", seq: Number.MAX_SAFE_INTEGER + 1, dx: 0, dy: 0 })).toBe(false);
    expect(isClientMessage({ v, t: "input", seq: 1, dx: Number.NaN, dy: 0 })).toBe(false);
    expect(isClientMessage({ v, t: "input", seq: 1, dx: 0, dy: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isClientMessage({ v, t: "group", with: "" })).toBe(false);
    expect(isClientMessage({ v, t: "group_accept", from: 2 })).toBe(false);
    expect(isClientMessage({ v, t: "group_decline", from: "" })).toBe(false);
    expect(isClientMessage({ v, t: "ping", ts: "now" })).toBe(false);
    expect(isClientMessage({ v, t: "ping", ts: Number.NaN })).toBe(false);
    expect(isClientMessage(JSON.parse('{"v":3,"t":"ping","ts":1e999}'))).toBe(false); // parses to Infinity
  });

  it("names the version of any object so a mismatch can be reported, not guessed", () => {
    expect(messageVersion({ v: 1 })).toBe(1);
    expect(messageVersion({ v: 0 })).toBe(0);
    expect(messageVersion({})).toBeUndefined();
    expect(messageVersion(null)).toBeUndefined();
    expect(messageVersion({ v: "2" })).toBeUndefined();
    expect(messageVersion({ v: Number.NaN })).toBeUndefined();
    expect(messageVersion({ v: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(messageVersion({ v: Number.NEGATIVE_INFINITY })).toBeUndefined();
  });

  it("exports every ErrorCode literal once, in the documented order", () => {
    const expected: readonly ErrorCode[] = [
      "version",
      "origin",
      "bad_json",
      "bad_message",
      "hello_timeout",
      "not_authenticated",
      "already_authenticated",
      "invalid_token",
      "token_expired",
      "server_outdated",
      "room_full",
      "bad_input",
      "session_replaced",
      "internal",
    ];
    expect(ERROR_CODES).toEqual(expected);
    expect(ERROR_CODES.length).toBe(14);
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
    // Exhaustiveness is enforced by the compiler: a new ErrorCode missing from
    // this Record literal fails the typecheck.
    const all: Record<ErrorCode, true> = {
      version: true,
      origin: true,
      bad_json: true,
      bad_message: true,
      hello_timeout: true,
      not_authenticated: true,
      already_authenticated: true,
      invalid_token: true,
      token_expired: true,
      server_outdated: true,
      room_full: true,
      bad_input: true,
      session_replaced: true,
      internal: true,
    };
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(all).sort());
  });

  it("caps levels at MAX_LEVEL", () => {
    expect(MAX_LEVEL).toBe(100);
  });
});
