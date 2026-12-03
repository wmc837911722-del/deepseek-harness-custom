"""Load the deployment's scope and local paths from an explicitly selected file."""

import json
import os
from pathlib import Path


def load_settings():
    filename = os.environ.get("HARNESS_MEEGLE_CONFIG")
    if not filename:
        return {}
    settings = json.loads(Path(filename).expanduser().read_text(encoding="utf-8"))
    if not isinstance(settings, dict):
        raise RuntimeError("HARNESS_MEEGLE_CONFIG must point to a JSON object")
    return settings


SETTINGS = load_settings()


def text(name, default=""):
    value = SETTINGS.get(name, default)
    if not isinstance(value, str):
        raise RuntimeError(f"{name} must be a string")
    return value.strip()


def strings(name):
    value = SETTINGS.get(name, [])
    if not isinstance(value, list) or any(not isinstance(item, str) or not item for item in value):
        raise RuntimeError(f"{name} must be a list of nonempty strings")
    return set(value)


def require_settings(*names):
    missing = [name for name in names if not SETTINGS.get(name)]
    if missing:
        raise RuntimeError("Set HARNESS_MEEGLE_CONFIG with these settings: " + ", ".join(missing))
