"""Gobana: a self-hosted web client for the online Go servers."""
__version__ = "0.8.0"

from .home import legacy_env as _legacy_env

_legacy_env()   # CONNORGO_* settings from before the rename still apply (as GOBANA_*)
