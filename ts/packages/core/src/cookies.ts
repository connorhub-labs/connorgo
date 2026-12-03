/** A small cookie jar for one Go server session: enough for OGS/KGS/DGS logins (name=value, path "/", expiry). */
export class CookieJar {
  private jar = new Map<string, { value: string; expires: number | null }>();

  /** Read Set-Cookie headers from a response. Domain and path are ignored: one jar is used for one site only. */
  take(setCookies: string[], now = Date.now()): void {
    for (const sc of setCookies) {
      const [pair, ...attrs] = sc.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let expires: number | null = null;
      for (const a of attrs) {
        const [k, v = ""] = a.split("=").map((s) => s.trim());
        const key = k.toLowerCase();
        if (key === "max-age" && /^-?\d+$/.test(v)) expires = now + Number(v) * 1000;
        else if (key === "expires" && expires === null) {
          const t = Date.parse(v);
          if (!Number.isNaN(t)) expires = t;
        }
      }
      if (expires !== null && expires <= now) this.jar.delete(name);
      else this.jar.set(name, { value, expires });
    }
  }

  header(now = Date.now()): string {
    const out: string[] = [];
    for (const [k, v] of this.jar) {
      if (v.expires !== null && v.expires <= now) this.jar.delete(k);
      else out.push(`${k}=${v.value}`);
    }
    return out.join("; ");
  }

  get(name: string): string | undefined {
    return this.jar.get(name)?.value;
  }

  clear(): void {
    this.jar.clear();
  }
}
