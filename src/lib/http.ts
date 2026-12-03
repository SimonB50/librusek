import {Capacitor, CapacitorHttp} from "@capacitor/core";

interface FollowResult {
  /** Last response in the chain (no further redirect). */
  response: Response;
  /** URL that produced {@link response}. */
  url: string;
  /** Every visited URL, starting with the requested one - tokens masked, safe to display/log. */
  hops: string[];
}

/** Masks SSO tokens (long path segments and query values) so redirect chains can be shown/logged. */
const maskUrl = (url: string) => url
  .replace(/\/[A-Za-z0-9_-]{32,}(?=\/|$|\?)/g, "/…")
  .replace(/([?&][^=&]+=)[^&]{16,}/g, "$1…");

export default abstract class HttpClient {
  private static isProxy = import.meta.env.DEV;
  private static remoteRegex = /^https:\/\/(?:[A-Za-z0-9-]+\.)?librus\.pl(?:\/.*)?$/;

  /** Dev: `https://host/path?q` -> `/proxy/host/path?q` (see vite.config.ts). */
  private static parseUrl = (url: string) => {
    const isSafe = this.remoteRegex.test(url);
    if (!isSafe) throw new Error(`Provided request URL "${url}" is not allowed to be fetched.`);
    if (!this.isProxy) return url;
    const parsed = new URL(url);
    return `/proxy/${parsed.host}${parsed.pathname}${parsed.search}`;
  };

  /**
   * `fetch` with redirects never followed - a redirect comes back as `200` + `x-upstream-location`
   * (see {@link redirectOf}), the same on every platform.
   * - dev: through the vite proxy, which does exactly that
   * - native GET/HEAD: {@link nativeFetch}
   * - native POST/PUT/...: the CapacitorHttp-patched `window.fetch` (direct native request)
   *
   * `binary` - the body is binary (PDF): needed natively, text responses are read as UTF-8 otherwise.
   */
  static fetch = (url: string, options?: RequestInit, {binary = false}: {binary?: boolean} = {}) => {
    const method = (options?.method ?? "GET").toUpperCase();
    if (Capacitor.isNativePlatform() && !this.isProxy && (method === "GET" || method === "HEAD")) {
      return this.nativeFetch(url, method, options, binary);
    }
    return fetch(this.parseUrl(url), {
      redirect: "manual",
      ...options,
    });
  };

  /**
   * Redirect target of a response, or `null`.
   * - {@link fetch} turns redirects into `200` + `x-upstream-location` (dev proxy and native)
   * - a regular `3xx` + `location` is handled too, just in case
   */
  static redirectOf = (response: Response, url: string) => {
    const location = response.headers.get("x-upstream-location")
      ?? (response.status >= 300 && response.status < 400 ? response.headers.get("location") : null);
    return location ? new URL(location, url).href : null;
  };

  /**
   * Native GET straight through the CapacitorHttp plugin with redirects disabled.
   *
   * The patched `window.fetch` routes GETs via the WebView request interceptor, which ignores
   * `redirect: "manual"` and follows every redirect chain natively. During login that made
   * `PerformLogin` run the whole OAuth chain on its own and the explicit `Grant` step then
   * hit Synergia again (most likely with a second code) - the API kept working, but the classic
   * Synergia session (`/wiadomosci3`, `/refreshToken`) answered "Brak dostępu".
   */
  private static nativeFetch = async (url: string, method: string, options: RequestInit | undefined, binary: boolean) => {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const headers = Object.fromEntries(new Headers(options?.headers).entries());
    headers["user-agent"] ??= navigator.userAgent;
    const response = await CapacitorHttp.request({
      url: this.parseUrl(url),
      method,
      headers,
      disableRedirects: true,
      responseType: binary ? "blob" : "text",
    });
    signal?.throwIfAborted();

    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      try {
        responseHeaders.append(name, value);
      } catch {
        // non Latin-1 value (e.g. a raw UTF-8 filename) - not needed by the app
      }
    }
    const status = response.status;
    const location = status >= 300 && status < 400 ? responseHeaders.get("location") : null;
    if (location) {
      // Same shape as the dev proxy
      responseHeaders.delete("location");
      responseHeaders.set("x-upstream-location", new URL(location, url).href);
      responseHeaders.set("x-upstream-status", String(status));
      return new Response(null, {status: 200, headers: responseHeaders});
    }

    const data: unknown = response.data;
    const empty = method === "HEAD" || [204, 205, 304].includes(status) || data === null || data === undefined || data === "";
    let body: BodyInit | null = null;
    if (!empty) {
      if (typeof data !== "string") body = JSON.stringify(data); // JSON is parsed natively
      else if (binary && !(response as { error?: boolean }).error) body = this.fromBase64(data); // Android error bodies stay text
      else body = data;
    }
    return new Response(body, {status, headers: responseHeaders});
  };

  private static fromBase64 = (data: string) => {
    const raw = atob(data.replace(/\s/g, "")); // Android wraps base64 lines
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  };

  /**
   * Follows a redirect chain hop by hop, so every `Set-Cookie` on the way is stored.
   * Needed for SSO style flows (e.g. Synergia -> wiadomosci.librus.pl) - `fetch` with
   * `redirect: "follow"` cannot be used through the proxy and loses cross-origin cookies.
   */
  static follow = async (url: string, options?: RequestInit, maxHops = 10): Promise<FollowResult> => {
    const hops = [maskUrl(url)];
    let current = url;
    for (let hop = 0; hop <= maxHops; hop++) {
      const response = await this.fetch(current, {credentials: "include", ...options});
      const next = this.redirectOf(response, current);
      if (!next) return {response, url: current, hops};
      // Only follow redirects that stay within librus.pl
      if (!this.remoteRegex.test(next)) return {response, url: current, hops: [...hops, maskUrl(next)]};
      current = next;
      hops.push(maskUrl(next));
    }
    throw new Error(`Too many redirects (${maxHops}) starting at ${url}`);
  };
}

export {maskUrl};
export type {FollowResult};
