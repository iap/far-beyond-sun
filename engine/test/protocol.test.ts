import { describe, expect, it } from "vitest";
import { MAX_TOKEN_LENGTH, PROTOCOL_VERSION, SIM_VERSION, isClientMessage, messageVersion, type ErrorCode } from "../src";

const v = PROTOCOL_VERSION;

describe("wire protocol", () => {
  it("keeps server_outdated as an additive error code without bumping the version", () => {
    const code: ErrorCode = "server_outdated";
    expect(code).toBe("server_outdated");
    expect(PROTOCOL_VERSION).toBe(8);
  });

  it("pins the simulation version the command log tag is derived from", () => {
    expect(SIM_VERSION).toBe(13);
  });

  it("accepts well-formed client messages", () => {
    expect(isClientMessage({ v, t: "hello" })).toBe(true);
    expect(isClientMessage({ v, t: "hello", token: "x".repeat(MAX_TOKEN_LENGTH) })).toBe(true);
    expect(isClientMessage({ v, t: "group", with: "p_2" })).toBe(true);
    expect(isClientMessage({ v, t: "group_accept", from: "p_2" })).toBe(true);
    expect(isClientMessage({ v, t: "group_decline", from: "p_2" })).toBe(true);
    expect(isClientMessage({ v, t: "input", seq: 1, dx: -1, dy: 1 })).toBe(true);
    expect(isClientMessage({ v, t: "ping", ts: 1 })).toBe(true);
  });

  it("rejects malformed messages instead of half-accepting them", () => {
    expect(isClientMessage(null)).toBe(false);
    expect(isClientMessage("hello")).toBe(false);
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
    expect(messageVersion({})).toBeUndefined();
    expect(messageVersion(null)).toBeUndefined();
    expect(messageVersion({ v: "2" })).toBeUndefined();
  });
});
