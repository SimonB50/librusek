import {useEffect, useRef} from "react";
import HttpClient from "./http.js";
import remotePaths from "../client/paths.js";
import {Session} from "../client/session.js";
import {reportError} from "./crashlytics.js";

const REFRESH_INTERVAL = 2 * 60 * 1000;
/** Back from the background after at least this long - check the session right away. */
const RESUME_CHECK_AFTER = 60 * 1000;
/** Set by `enterApp` right before the reload into the app after a login. */
const FRESH_LOGIN_KEY = "librusek.freshLogin";

const takeFreshLogin = () => {
  try {
    const fresh = sessionStorage.getItem(FRESH_LOGIN_KEY) === "1";
    sessionStorage.removeItem(FRESH_LOGIN_KEY);
    return fresh;
  } catch {
    return false;
  }
};

let freshLogin = takeFreshLogin();
/** `/refreshToken` turned out not to work for this account - stop treating its `401` as a logout. */
let unreliable = false;

const markFreshLogin = () => {
  try {
    sessionStorage.setItem(FRESH_LOGIN_KEY, "1");
  } catch {
    // only the safety net below is lost
  }
};

/**
 * `true` only when the Synergia session is really gone (network errors, `403`, `5xx` -> `false`).
 *
 * `/refreshToken` is the check on purpose - after an app restart the native cookie store drops
 * session cookies, `/Me` (API) may still answer `200` while the classic Synergia session (messages,
 * printouts, refresh) is gone and `/refreshToken` answers `401`.
 *
 * Safety net: should `/refreshToken` answer `401` right after a successful login while `/Me` works
 * (an account type it does not support), the check is disabled for this run instead of bouncing
 * the user back to the login page forever.
 */
const isSessionExpired = async () => {
  if (unreliable) return false;
  const state = await Session.checkSynergia().catch(() => "unknown" as const);
  const afterLogin = freshLogin;
  freshLogin = false;
  if (state !== "expired") return false;
  if (afterLogin) {
    const me = await HttpClient.fetch(remotePaths.resources.me, {credentials: "include"}).catch(() => null);
    if (me?.ok) {
      unreliable = true;
      reportError(new Error("/refreshToken answered 401 right after login while /Me works"), "sessionCheck");
      return false;
    }
  }
  return true;
};

/**
 * Keeps the Synergia session alive while the app is open (same interval as the old app) and
 * detects a dead one: on start, after returning from the background and on every refresh.
 */
const useSessionKeepAlive = (onExpired: () => void) => {
  const expiredRef = useRef(onExpired);
  expiredRef.current = onExpired;

  useEffect(() => {
    const check = () => {
      void isSessionExpired()
        .then(expired => {
          if (expired) expiredRef.current();
        })
        .catch((error: unknown) => console.warn("Session check failed", error));
    };

    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt !== null && Date.now() - hiddenAt >= RESUME_CHECK_AFTER) check();
      hiddenAt = null;
    };

    check();
    const intervalId = setInterval(check, REFRESH_INTERVAL);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
};

export {useSessionKeepAlive, isSessionExpired, markFreshLogin};
