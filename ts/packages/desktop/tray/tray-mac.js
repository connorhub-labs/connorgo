// The Gobana icon in the Mac menu bar: open the page, see whether it's running, restart it.
// Run with: osascript -l JavaScript tray-mac.js   (JavaScript for Automation + Cocoa: nothing to install)
// A separate small process started at login next to Gobana, so a problem here never takes the server down.
ObjC.import("Cocoa");
ObjC.import("stdlib");

function run(argv) {
  const sa = Application.currentApplication();
  sa.includeStandardAdditions = true;
  const here = argv[0];                       // the tray folder, passed by the LaunchAgent
  const appDir = $(here).stringByDeletingLastPathComponent.js;
  const env = $.NSProcessInfo.processInfo.environment;
  const portEnv = env.objectForKey("GOBANA_PORT");
  const port = portEnv.isNil() ? "8101" : portEnv.js;
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const node = $.NSFileManager.defaultManager.fileExistsAtPath(appDir + "/node") ? q(appDir + "/node") : "/usr/bin/env node";
  const sh = (cmd) => { try { return sa.doShellScript(cmd); } catch (e) { return null; } };
  const running = () => sh("curl -fsS -m 3 -o /dev/null http://127.0.0.1:" + port + "/api/settings && echo up") === "up";

  if (argv.indexOf("--check") >= 0 || !here) { console.log("tray ok"); return; }

  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const item = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
  const img = $.NSImage.alloc.initWithContentsOfFile(here + "/icon.png");
  if (!img.isNil()) { img.setSize($.NSMakeSize(18, 18)); item.button.setImage(img); } else item.button.setTitle("Go");
  item.button.setToolTip("Gobana");

  ObjC.registerSubclass({
    name: "GobanaTray",
    methods: {
      "openPage:": { types: ["void", ["id"]], implementation: () => { sh(node + " " + q(appDir + "/gobana.js") + " open >/dev/null 2>&1 &"); } },
      "restart:": { types: ["void", ["id"]], implementation: () => { sh("launchctl kickstart -k gui/$(id -u)/com.gobana || launchctl kickstart -k gui/$(id -u)/com.connorgo"); } },   // (connorgo: a login item from before the rename)
      "hideIcon:": { types: ["void", ["id"]], implementation: () => { $.NSStatusBar.systemStatusBar.removeStatusItem(item); app.terminate(null); } },
      "refresh:": { types: ["void", ["id"]], implementation: () => {
        const up = running();
        state.setTitle(up ? "Gobana is running" : "Gobana isn't running");
      } },
    },
  });
  const target = $.GobanaTray.alloc.init;
  const menu = $.NSMenu.alloc.init;
  const add = (title, sel) => {
    const mi = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(title, sel, "");
    if (sel) mi.setTarget(target);
    menu.addItem(mi);
    return mi;
  };
  add("Open Gobana", "openPage:");
  const state = add("Checking…", null);
  state.setEnabled(false);
  menu.addItem($.NSMenuItem.separatorItem);
  add("Restart Gobana", "restart:");
  add("Hide this icon", "hideIcon:");
  menu.setAutoenablesItems(false);
  item.setMenu(menu);
  target.refresh(null);
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(10, target, "refresh:", $(), true);
  app.run;
}
