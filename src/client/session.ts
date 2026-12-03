import HttpClient, {type FollowResult} from "../lib/http.js";
import remotePaths from "./paths.js";
import {RequestError} from "./errors.js";
import {reportError} from "../lib/crashlytics.js";

/**
 * Shares one in-flight promise between concurrent callers; the next call after it
 * settles runs `fn` again. Unlike {@link once} the result is not cached.
 */
const shared = <T>(fn: () => Promise<T>) => {
  let inflight: Promise<T> | undefined;
  return () => {
    inflight ??= fn().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
};

/** Runs `fn` once and caches the result; re-runs after a failure or `reset()`. */
const once = <T>(fn: () => Promise<T>) => {
  let promise: Promise<T> | undefined;
  const run = () => {
    promise ??= fn().catch((error: unknown) => {
      promise = undefined;
      throw error;
    });
    return promise;
  };
  return Object.assign(run, {
    reset: () => {
      promise = undefined;
    },
  });
};

/**
 * Session prerequisites of every Librus service. Used by {@link Request} to recover
 * from `401` automatically, and by `AuthManager` on login/logout.
 *
 * - Synergia API: cookie session, extended with `GET /refreshToken` (what the official
 *   web client does on every 401 - verified).
 * - Messages (wiadomosci.librus.pl): separate cookie session created by following the
 *   redirect chain of `synergia.librus.pl/wiadomosci3` (link used by the official client).
 */
type SynergiaSessionState = "alive" | "expired" | "unknown";

const Session = {
  /**
   * Extends the Synergia session and reports its state:
   * - `alive` - `200`
   * - `expired` - `401` or a redirect (to the login page)
   * - `unknown` - anything else (`403`, `5xx`...) - not a reason to log anybody out
   */
  checkSynergia: shared(async (): Promise<SynergiaSessionState> => {
    const response = await HttpClient.fetch(remotePaths.auth.refresh, {credentials: "include"});
    if (response.status === 401 || HttpClient.redirectOf(response, remotePaths.auth.refresh)) return "expired";
    return response.ok ? "alive" : "unknown";
  }),

  /** Extends the Synergia session. Resolves `true` when Librus accepted it. */
  refreshSynergia: async () => (await Session.checkSynergia()) === "alive",

  /** Activates the messages session (cached until {@link Session.reset}). */
  ensureMessages: once<FollowResult>(async () => {
    const result = await HttpClient.follow(remotePaths.auth.messages);
    // The chain alone does not prove much - check the outcome
    const probe = await HttpClient.fetch(remotePaths.resources.messages.me, {credentials: "include"});
    if (!probe.ok) {
      // Synergia answers `/wiadomosci3` with a "Brak dostępu" page when its own (classic) session is gone -
      // that needs a new login, not a messages fix. `checkSynergia` tells the two apart (`401` = gone).
      if (await Session.checkSynergia().catch(() => "unknown") === "expired") {
        throw new RequestError(remotePaths.auth.refresh, "Synergia session expired", {kind: "http", status: 401});
      }
      const error = new Error(`Messages session was not activated (${probe.status}), redirect chain: ${result.hops.join(" -> ")}`);
      // Reported here - `recover` swallows it, so it would never reach the query cache
      reportError(error, "messagesSession", {status: probe.status, hops: result.hops.length, finalUrl: result.url});
      throw error;
    }
    return result;
  }),

  /** Re-activates the messages session - concurrent 401s share one redirect chain. */
  renewMessages: shared(async () => {
    Session.ensureMessages.reset();
    await Session.ensureMessages();
    return true;
  }),

  /** Forget cached sessions - call on login and logout. */
  reset: () => {
    Session.ensureMessages.reset();
  },

  /**
   * Tries to recover a session after `401` from `url`.
   * Resolves `true` when the request is worth retrying.
   */
  recover: async (url: string) => {
    if (url.startsWith(remotePaths.base.messages)) {
      return Session.renewMessages().catch(() => false);
    }
    if (url.startsWith(remotePaths.base.api)) {
      return Session.refreshSynergia().catch(() => false);
    }
    return false;
  },
};

export {Session, once, shared};
export type {SynergiaSessionState};
