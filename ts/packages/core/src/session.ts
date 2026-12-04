import { CookieJar } from "./cookies";
import type { Http, HttpResponse } from "./platform";

/** HTTP for one Go server: default headers, its own cookies, JSON helpers. Like the aiohttp ClientSession per adapter. */
export class HttpSession {
  readonly jar = new CookieJar();
  constructor(private http: Http, public headers: Record<string, string> = {}) {}

  async request(method: string, url: string, opts: { headers?: Record<string, string>; json?: unknown;
                form?: Record<string, string>; body?: string; timeoutMs?: number } = {}): Promise<HttpResponse> {
    const headers: Record<string, string> = { ...this.headers, ...(opts.headers || {}) };
    let body = opts.body;
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers["Content-Type"] = "application/json";
    } else if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    const cookie = this.jar.header();
    if (cookie) headers["Cookie"] = cookie;
    const r = await this.http.request({ method, url, headers, body, timeoutMs: opts.timeoutMs ?? 20000 });
    this.jar.take(r.setCookies);
    return r;
  }

  get(url: string, headers?: Record<string, string>) {
    return this.request("GET", url, { headers });
  }
}

/** JSON.parse that returns undefined instead of throwing. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
