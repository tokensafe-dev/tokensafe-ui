/**
 * Browser bridge broker: the server half of the page bridge, transport-agnostic.
 *
 * Ported from tokensafe-backend's `browser/bridge.ts` so a host that is not a
 * Next.js route (the Angular CLI dev-server builder) can own the same contract:
 * a page registers over POST, keeps an SSE stream open for commands, and posts
 * its results back. The invariants that matter are kept verbatim:
 *
 * - `connected` means snapshot AND an open stream AND a fresh `lastSeen`, not
 *   just a registration — a registered page that never opened its stream cannot
 *   answer a probe, and claiming otherwise is how a verify "passes" with no tab.
 * - Tokens are compared in constant time; a stale session is swept on read.
 */
import crypto from 'node:crypto';

export interface BridgeSession {
  sessionId: string;
  token: string;
  url: string;
  title: string;
  createdAt: number;
  lastSeen: number;
  hasSnapshot: boolean;
  stream?: (event: string, data: unknown) => void;
}

export interface BridgeBrokerOptions {
  /** A session with no traffic for this long is gone. */
  ttlMs?: number;
  /** `connected` requires activity within this window. */
  connectedWindowMs?: number;
  /** Maximum active registered sessions retained at once. */
  maxSessions?: number;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export class BridgeBroker {
  private sessions = new Map<string, BridgeSession>();
  private ttlMs: number;
  private connectedWindowMs: number;
  private maxSessions: number;

  constructor(options: BridgeBrokerOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.connectedWindowMs = options.connectedWindowMs ?? 60 * 1000;
    this.maxSessions = Math.max(1, options.maxSessions ?? 64);
  }

  private sweep(now = Date.now()): void {
    for (const [id, session] of this.sessions) {
      if (now - session.lastSeen > this.ttlMs) this.sessions.delete(id);
    }
  }

  register(url: string, title: string): BridgeSession {
    this.sweep();
    if (this.sessions.size >= this.maxSessions) {
      // Only evict idle/disconnected sessions; never let unauthenticated
      // registration churn kick out live connected browser tabs.
      let oldestDisconnectedId: string | undefined;
      let oldestSeen = Infinity;
      const now = Date.now();
      for (const [id, existing] of this.sessions) {
        if (this.isConnected(id, now)) continue;
        if (existing.lastSeen < oldestSeen) {
          oldestSeen = existing.lastSeen;
          oldestDisconnectedId = id;
        }
      }
      if (!oldestDisconnectedId) {
        throw new Error('Bridge session capacity reached: all slots are active connected tabs');
      }
      this.sessions.delete(oldestDisconnectedId);
    }
    const session: BridgeSession = {
      sessionId: crypto.randomUUID(),
      token: crypto.randomBytes(24).toString('base64url'),
      url: String(url || ''),
      title: String(title || ''),
      createdAt: Date.now(),
      lastSeen: Date.now(),
      hasSnapshot: false,
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  /** Resolves a session only when the token matches; touches `lastSeen`. */
  authenticate(sessionId: string, token: string): BridgeSession | undefined {
    this.sweep();
    const session = this.sessions.get(String(sessionId || ''));
    if (!session) return undefined;
    if (!safeEqual(session.token, String(token || ''))) return undefined;
    session.lastSeen = Date.now();
    return session;
  }

  markSnapshot(sessionId: string, token: string): boolean {
    const session = this.authenticate(sessionId, token);
    if (!session) return false;
    session.hasSnapshot = true;
    return true;
  }

  openStream(sessionId: string, token: string, push: (event: string, data: unknown) => void): (() => void) | undefined {
    const session = this.authenticate(sessionId, token);
    if (!session) return undefined;
    session.stream = push;
    return () => {
      const live = this.sessions.get(session.sessionId);
      if (live && live.stream === push) live.stream = undefined;
    };
  }

  /** A page that answers a dispatched command is by definition attached. */
  isConnected(sessionId: string, now = Date.now()): boolean {
    const session = this.sessions.get(String(sessionId || ''));
    if (!session) return false;
    if (!session.stream) return false;
    if (!session.hasSnapshot) return false;
    return now - session.lastSeen <= this.connectedWindowMs;
  }

  /** Sends a named SSE command to the page; false when no stream is open. */
  command(sessionId: string, event: string, data: unknown): boolean {
    const session = this.sessions.get(String(sessionId || ''));
    if (!session || !session.stream) return false;
    try {
      session.stream(event, data);
      return true;
    } catch {
      session.stream = undefined;
      return false;
    }
  }

  /** The freshest live session (the only one a command may be sent to). */
  freshest(now = Date.now()): BridgeSession | undefined {
    let best: BridgeSession | undefined;
    for (const session of this.sessions.values()) {
      if (!this.isConnected(session.sessionId, now)) continue;
      if (!best || session.lastSeen > best.lastSeen) best = session;
    }
    return best;
  }

  size(): number {
    this.sweep();
    return this.sessions.size;
  }
}
