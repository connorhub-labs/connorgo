import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Override point for customization after application launch.
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}

// MARK: - ConnorGo's network plugin and view controller
// Kept in this file so the Xcode project needs no new entries. See src/connornet.ts for the JavaScript side.

import Network

/// The app's screen: Capacitor's web view, with ConnorNet registered (Main.storyboard uses this class).
class ConnorGoViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(ConnorNetPlugin())
    }
}

/// HTTP with no cookie storage (the core keeps its own cookies), WebSockets with any headers and binary frames,
/// and raw TCP / TLS sockets. Bytes cross the bridge as base64.
@objc(ConnorNetPlugin)
public class ConnorNetPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionWebSocketDelegate {
    public let identifier = "ConnorNetPlugin"
    public let jsName = "ConnorNet"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "httpRequest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wsConnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wsSend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wsClose", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tcpConnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tcpWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tcpClose", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keepAlive", returnType: CAPPluginReturnPromise),
    ]

    private lazy var session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        return URLSession(configuration: c, delegate: self, delegateQueue: nil)
    }()
    private let lock = NSLock()
    private var seq = 0
    private var sockets: [String: URLSessionWebSocketTask] = [:]
    private var pendingOpen: [Int: (String, CAPPluginCall)] = [:]
    private var tcp: [String: NWConnection] = [:]
    private var bgTask: UIBackgroundTaskIdentifier = .invalid

    private func nextId(_ p: String) -> String { lock.lock(); defer { lock.unlock() }; seq += 1; return "\(p)\(seq)" }
    private func event(_ kind: String, _ id: String, _ type: String, _ extra: [String: Any] = [:]) {
        var d: [String: Any] = ["id": id, "type": type]
        for (k, v) in extra { d[k] = v }
        notifyListeners(kind, data: d)
    }

    // MARK: HTTP
    @objc func httpRequest(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let url = URL(string: s) else { call.reject("bad address"); return }
        var req = URLRequest(url: url)
        req.httpMethod = (call.getString("method") ?? "GET").uppercased()
        req.timeoutInterval = Double(call.getInt("timeoutMs") ?? 20000) / 1000
        req.httpShouldHandleCookies = false
        for (k, v) in call.getObject("headers") ?? [:] { req.setValue("\(v)", forHTTPHeaderField: k) }
        if let b = call.getString("body") { req.httpBody = b.data(using: .utf8) }
        session.dataTask(with: req) { data, resp, err in
            if let err = err { call.reject(err.localizedDescription); return }
            guard let r = resp as? HTTPURLResponse else { call.reject("no answer"); return }
            var headers: [String: String] = [:]
            var raw: [String: String] = [:]
            for (k, v) in r.allHeaderFields {
                let name = "\(k)", value = "\(v)"
                raw[name] = value
                if name.lowercased() != "set-cookie" { headers[name.lowercased()] = value }
            }
            // iOS joins several Set-Cookie headers into one; split them back into cookies the core can read
            let finalURL = r.url ?? url
            let fmt = DateFormatter()
            fmt.locale = Locale(identifier: "en_US_POSIX")
            fmt.timeZone = TimeZone(identifier: "GMT")
            fmt.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
            let cookies = HTTPCookie.cookies(withResponseHeaderFields: raw, for: finalURL).map { c -> String in
                var s = "\(c.name)=\(c.value); Path=\(c.path)"
                if !c.domain.isEmpty && c.domain.hasPrefix(".") { s += "; Domain=\(c.domain)" }
                if let e = c.expiresDate { s += "; Expires=\(fmt.string(from: e))" }
                if c.isSecure { s += "; Secure" }
                if c.isHTTPOnly { s += "; HttpOnly" }
                return s
            }
            call.resolve(["status": r.statusCode, "url": finalURL.absoluteString, "headers": headers, "setCookies": cookies,
                          "text": String(data: data ?? Data(), encoding: .utf8) ?? String(decoding: data ?? Data(), as: UTF8.self)])
        }.resume()
    }

    // MARK: WebSockets
    @objc func wsConnect(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let url = URL(string: s) else { call.reject("bad address"); return }
        var req = URLRequest(url: url)
        for (k, v) in call.getObject("headers") ?? [:] { req.setValue("\(v)", forHTTPHeaderField: k) }
        let id = nextId("w")
        let task = session.webSocketTask(with: req)
        task.maximumMessageSize = 16 * 1024 * 1024
        lock.lock(); sockets[id] = task; pendingOpen[task.taskIdentifier] = (id, call); lock.unlock()
        task.resume()
    }

    public func urlSession(_ s: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol p: String?) {
        lock.lock(); let pending = pendingOpen.removeValue(forKey: webSocketTask.taskIdentifier); lock.unlock()
        guard let (id, call) = pending else { return }
        call.resolve(["id": id])
        receive(id, webSocketTask)
    }

    public func urlSession(_ s: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        closed(webSocketTask, "closed (\(code.rawValue))")
    }

    public func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let ws = task as? URLSessionWebSocketTask else { return }
        closed(ws, error?.localizedDescription ?? "closed")
    }

    private func closed(_ task: URLSessionWebSocketTask, _ why: String) {
        lock.lock()
        let pending = pendingOpen.removeValue(forKey: task.taskIdentifier)
        let id = sockets.first(where: { $0.value === task })?.key
        if let id = id { sockets.removeValue(forKey: id) }
        lock.unlock()
        if let (_, call) = pending { call.reject(why); return }
        if let id = id { event("ws", id, "close", ["reason": why]) }
    }

    private func receive(_ id: String, _ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .success(.string(let t)): self.event("ws", id, "text", ["text": t])
            case .success(.data(let d)): self.event("ws", id, "binary", ["b64": d.base64EncodedString()])
            case .success: break
            case .failure(let e): self.closed(task, e.localizedDescription); return
            }
            self.receive(id, task)
        }
    }

    @objc func wsSend(_ call: CAPPluginCall) {
        lock.lock(); let task = sockets[call.getString("id") ?? ""]; lock.unlock()
        guard let t = task else { call.reject("closed"); return }
        let msg: URLSessionWebSocketTask.Message
        if let b = call.getString("b64") { msg = .data(Data(base64Encoded: b) ?? Data()) } else { msg = .string(call.getString("text") ?? "") }
        t.send(msg) { err in if let e = err { call.reject(e.localizedDescription) } else { call.resolve() } }
    }

    @objc func wsClose(_ call: CAPPluginCall) {
        lock.lock(); let task = sockets.removeValue(forKey: call.getString("id") ?? ""); lock.unlock()
        task?.cancel(with: .normalClosure, reason: nil)
        call.resolve()
    }

    // MARK: TCP
    @objc func tcpConnect(_ call: CAPPluginCall) {
        guard let host = call.getString("host"), let port = NWEndpoint.Port(rawValue: UInt16(call.getInt("port") ?? 0)) else {
            call.reject("bad address"); return
        }
        let params: NWParameters = (call.getBool("tls") ?? false) ? .tls : .tcp
        let conn = NWConnection(host: NWEndpoint.Host(host), port: port, using: params)
        let id = nextId("t")
        var answered = false
        let timeout = Double(call.getInt("timeoutMs") ?? 15000) / 1000
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
            if !answered { answered = true; conn.cancel(); call.reject("timed out") }
        }
        conn.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                if !answered {
                    answered = true
                    self.lock.lock(); self.tcp[id] = conn; self.lock.unlock()
                    call.resolve(["id": id])
                    self.read(id, conn)
                }
            case .failed(let e):
                if !answered { answered = true; call.reject(e.localizedDescription) } else { self.tcpGone(id, e.localizedDescription) }
            case .cancelled:
                if answered { self.tcpGone(id, "closed") }
            default: break
            }
        }
        conn.start(queue: DispatchQueue(label: "connornet.\(id)"))
    }

    private func read(_ id: String, _ conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, err in
            guard let self = self else { return }
            if let d = data, !d.isEmpty { self.event("tcp", id, "data", ["b64": d.base64EncodedString()]) }
            if done || err != nil { conn.cancel(); self.tcpGone(id, err?.localizedDescription ?? "closed"); return }
            self.read(id, conn)
        }
    }

    private func tcpGone(_ id: String, _ why: String) {
        lock.lock(); let had = tcp.removeValue(forKey: id) != nil; lock.unlock()
        if had { event("tcp", id, "close", ["reason": why]) }
    }

    @objc func tcpWrite(_ call: CAPPluginCall) {
        lock.lock(); let conn = tcp[call.getString("id") ?? ""]; lock.unlock()
        guard let c = conn else { call.reject("closed"); return }
        c.send(content: Data(base64Encoded: call.getString("b64") ?? "") ?? Data(), completion: .contentProcessed { err in
            if let e = err { call.reject(e.localizedDescription) } else { call.resolve() }
        })
    }

    @objc func tcpClose(_ call: CAPPluginCall) {
        lock.lock(); let conn = tcp[call.getString("id") ?? ""]; lock.unlock()
        conn?.cancel()
        call.resolve()
    }

    // MARK: background
    /// iOS gives an app in the background a short while to finish; ask for it, so a move in flight isn't lost.
    @objc func keepAlive(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if call.getBool("on") ?? false {
                if self.bgTask == .invalid {
                    self.bgTask = UIApplication.shared.beginBackgroundTask(withName: "ConnorGo games") {
                        UIApplication.shared.endBackgroundTask(self.bgTask); self.bgTask = .invalid
                    }
                }
            } else if self.bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTask); self.bgTask = .invalid
            }
            call.resolve()
        }
    }
}
