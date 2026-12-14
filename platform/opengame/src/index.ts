/**
 * OpenGame platform adapter.
 *
 * OpenGame injects a global `og` runtime into the page. The SDK package is not
 * installed in this repository, so this adapter models only what the project
 * uses, treats every field as optional, and degrades to a no-op outside
 * OpenGame (local dev, tests, the offline first frame).
 *
 * The exact mapping of these names to the SDK surface is unverified until the
 * SDK is installed and read; keep every OpenGame call behind this module.
 */
export interface OpenGamePlayer {
  id?: string;
  handle?: string;
  signedIn?: boolean;
}

export interface OpenGameRuntime {
  init?: () => void | Promise<void>;
  player?: OpenGamePlayer;
  invite?: { code?: string; link?: (code?: string) => string };
  achievement?: (id: string) => void;
  leaderboard?: (key: string, score: number, columns?: Record<string, number>) => void;
}

export interface Platform {
  readonly available: boolean;
  init(): Promise<void>;
  player(): OpenGamePlayer;
  inviteCode(): string | undefined;
  inviteLink(code?: string): string | undefined;
  unlock(achievementId: string): void;
  submitScore(key: string, score: number, columns?: Record<string, number>): void;
}

export function getRuntime(): OpenGameRuntime | undefined {
  return (globalThis as { og?: OpenGameRuntime }).og;
}

export function createPlatform(runtime: OpenGameRuntime | undefined = getRuntime()): Platform {
  return {
    available: runtime !== undefined,
    async init() {
      await runtime?.init?.();
    },
    player() {
      return runtime?.player ?? {};
    },
    inviteCode() {
      return runtime?.invite?.code;
    },
    inviteLink(code) {
      try {
        return runtime?.invite?.link?.(code);
      } catch {
        return undefined;
      }
    },
    unlock(achievementId) {
      runtime?.achievement?.(achievementId);
    },
    submitScore(key, score, columns) {
      runtime?.leaderboard?.(key, score, columns);
    },
  };
}
