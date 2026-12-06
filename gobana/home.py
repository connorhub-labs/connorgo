"""The data folder ~/.gobana, and the one-time move from ~/.connorgo (its name before ConnorGo became Gobana).

The move keeps desktop logins, settings and game logs: the whole folder is renamed (or, when that can't be done, for
example while an older copy still has a file open, copied, with a note left in the old folder). It only happens when
the new folder is missing or empty and nobody chose a folder with GOBANA_HOME / CONNORGO_HOME. Nothing leaves the
computer: the folder only changes its name.
"""
import os
import pathlib
import shutil
import time

MOVED_NOTE = "MOVED-TO-GOBANA.txt"


def legacy_env(env=None):
    """Settings made under the old name (CONNORGO_PORT, CONNORGO_HOSTS, ... in an older login item) still apply."""
    env = os.environ if env is None else env
    for k, v in list(env.items()):
        if k.startswith("CONNORGO_") and not k.startswith("CONNORGO_KEY"):
            env.setdefault("GOBANA_" + k[len("CONNORGO_"):], v)


def migrate_home(new=None, old=None, env=None, tries=10):
    """Move ~/.connorgo to ~/.gobana once. Returns "moved", "copied" or None (nothing to do)."""
    env = os.environ if env is None else env
    if new is None and env.get("GOBANA_HOME"):
        return None                                   # a folder of their own choosing: leave it as it is
    new = pathlib.Path(new or pathlib.Path.home() / ".gobana").expanduser()
    old = pathlib.Path(old or pathlib.Path.home() / ".connorgo").expanduser()
    if not old.is_dir() or (old / MOVED_NOTE).exists():
        return None
    if new.exists() and (not new.is_dir() or any(new.iterdir())):
        return None                                   # already in use: never mix the two
    if new.exists():
        new.rmdir()
    # right after an update the old copy may still be closing its log file (Windows won't rename a folder with an open
    # file): wait a little for it before copying instead
    for i in range(tries):
        try:
            old.rename(new)
            return "moved"
        except OSError:
            if i < tries - 1:
                time.sleep(0.5)
    shutil.copytree(old, new, dirs_exist_ok=True)
    (old / MOVED_NOTE).write_text(
        f"Gobana (formerly ConnorGo) copied this folder to {new} on {time.strftime('%Y-%m-%d %H:%M')} and uses "
        "that one now. This old copy holds your logins too: delete this folder when you no longer need it.\n",
        encoding="utf-8")
    return "copied"
