/**
 * Everything the core needs from the device it runs on. The core never touches the network, disk or clock-free
 * APIs directly: a platform (desktop Node, Capacitor on phones) fills these in. Keep them small; every method here
 * has to be written once per platform.
 */

/** One HTTP request. The core keeps its own cookies (see cookies.ts), so the platform must not add or store any. */
export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  /** A string body is sent as-is; set Content-Type yourself. */
  body?: string;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  /** The final URL, after any redirects. */
  url: string;
  /** Lower-case header names. */
  headers: Record<string, string>;
  /** Every Set-Cookie header, unjoined. */
  setCookies: string[];
  text: string;
}

export interface Http {
  request(req: HttpRequest): Promise<HttpResponse>;
}

/** A WebSocket the core opened to a Go server. Text frames, plus binary ones for Tygem. */
export interface WebSocketConn {
  send(text: string): void;
  sendBinary?(data: Uint8Array): void;
  close(): void;
  onMessage(fn: (text: string) => void): void;
  onBinary?(fn: (data: Uint8Array) => void): void;
  /** Called once, whether the server closed it, the network failed or close() was called. */
  onClose(fn: (reason: string) => void): void;
}

export interface WebSockets {
  connect(url: string, headers?: Record<string, string>): Promise<WebSocketConn>;
}

/** A raw TCP (optionally TLS) connection, for IGS (telnet), Fox and Tygem. Bytes in, bytes out. */
export interface SocketConn {
  write(data: Uint8Array): void;
  close(): void;
  onData(fn: (data: Uint8Array) => void): void;
  onClose(fn: (reason: string) => void): void;
}

export interface Sockets {
  connect(host: string, port: number, opts?: { tls?: boolean; timeoutMs?: number }): Promise<SocketConn>;
}

/** A TCP listener on the home network (Wi-Fi lobbies). Platforms only hand over connections from private addresses. */
export interface LanListener {
  readonly port: number;
  onConnection(fn: (conn: SocketConn, from: string) => void): void;
  close(): void;
}

/** A UDP socket for finding lobbies on the Wi-Fi: broadcasts out, announcements in (private senders only). */
export interface LanUdp {
  send(text: string, host: string, port: number): void;
  onMessage(fn: (text: string, from: string) => void): void;
  close(): void;
}

/** The home network: optional, since not every device can do all of it (iPhones can't broadcast without Apple's OK). */
export interface Lan {
  /** This device's address on the home network (192.168.x.x first), or null when it isn't on one. */
  address(): Promise<string | null>;
  /** Listen on a port on every interface (0 = any free port). */
  listen(port: number): Promise<LanListener>;
  /** A broadcast-capable UDP socket bound to this port, shared with other Gobana copies on the same device. */
  udp?(port: number): Promise<LanUdp>;
}

/**
 * Small named records: settings, logins, OAuth tokens, game logs. Desktop keeps them as files in ~/.gobana (logins
 * in ~/.gobana/logins, mode 0600, same files as the Python version); phones keep secrets in Keychain/Keystore.
 * Keys are like "settings", "logins/ogs" or "gamelogs/ogs/123".
 */
export interface Storage {
  get(key: string): Promise<string | null>;
  /** Atomic: a reader never sees half a value. */
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** Keys under a prefix ("gamelogs/"), for listing. */
  list(prefix: string): Promise<string[]>;
  /** Add to the end of a value (made if missing). Game logs grow this way, line by line. */
  append(key: string, text: string): Promise<void>;
  /** Last change (ms since 1970) and size, or null if there's no such key. */
  stat(key: string): Promise<{ mtime: number; size: number } | null>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

export interface Platform {
  http: Http;
  ws: WebSockets;
  sockets: Sockets;
  storage: Storage;
  log: Logger;
  /** "desktop" or "mobile": a few features (phone access, tray, updater) only exist on one. */
  kind: "desktop" | "mobile";
  /** This computer's name, where there is one (desktop): Fox derives its guest identity from it, like the Python
   * version, so switching versions keeps the same Fox guest. Without it a random id is kept in storage. */
  deviceName?: string;
  /** Device details for problem reports (report.ts): OS, log tail, home folder (redacted), ... */
  diagnostics?(): Promise<import("./report").DiagInfo>;
  /** The app's own log, newest last, at most about `maxBytes` (the Report button sends the lines about the page's
   *  server). Without it a report has only the diagnostics' last lines. */
  recentLog?(maxBytes: number): Promise<string[]>;
  /** Wi-Fi lobbies and games between Gobana devices on the same network. */
  lan?: Lan;
  /** Gobana's own version, sent to the Go servers as the client version. */
  version: string;
}
