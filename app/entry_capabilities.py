"""Check the adapter projection of a reviewed lock, without importing a runtime."""

import json
import os
import re
from importlib.metadata import version

BASELINE = {"isolated-context", "confirmed-cancellation", "tool-interception"}
COMMON = BASELINE | {"model-socket-v1"}
TASK = COMMON | {"task-events-v1", "task-result-v2", "resident-jsonl-v1", "resident-tools-v1"}
TRANSPORTS = {"task": ("task-files", "jsonl-v1"), "service": ("service-http-v1",)}
FIELDS = {"contract_version", "id", "version", "harness", "harness_version", "transport", "max_input_bytes"}


def _capabilities(items, allowed):
    if (not isinstance(items, list) or any(item not in allowed for item in items)
            or len(items) != len(set(items))):
        raise ValueError("Invalid or duplicate capabilities")
    return set(items)


def _read(framework, entry, spec, managed):
    if set(spec) != {"package", "transport", "requires", "lock"}:
        raise ValueError("Unexpected entry fields")
    lock = spec["lock"]
    manifests = [row["manifest"] for row in lock["packages"]]
    root, = [m for m in manifests if "adapter" in m.get("declaration", {})]
    name = root["name"]
    if (root["kind"] != "harness" or name != spec["package"]
            or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,79}", name)
            or [m["name"] for m in manifests].count(name) != 1
            or [r["name"] for r in lock["roots"]].count(name) != 1):
        raise ValueError("Expected a single adapter root matching the selected package")
    declaration = root["declaration"]
    adapter = declaration["adapter"]
    if (set(adapter) != FIELDS or adapter["contract_version"] != "0.2"
            or adapter["harness"] != framework or adapter["transport"] != spec["transport"]
            or adapter["transport"] not in TRANSPORTS[entry]
            or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,79}", adapter["id"])
            or any(not re.fullmatch(r"[0-9][A-Za-z0-9.+_-]{0,79}", adapter[k])
                   for k in ("version", "harness_version"))):
        raise ValueError("Invalid adapter declaration for this entry")
    limit = adapter["max_input_bytes"]
    if (managed or limit is not None) and (type(limit) is not int or limit < 1):
        raise ValueError("Invalid adapter input limit")
    provided = _capabilities(declaration["capabilities"], TASK if entry == "task" else COMMON)
    _capabilities(spec["requires"], provided)
    if managed and not BASELINE <= provided:
        raise ValueError("Missing managed capabilities")
    return declaration


def select(deployment, *, managed=False):
    """Validate every declaration, applying managed requirements only to the selected one."""
    try:
        if set(deployment) != {"framework", "entry", "entries"} or type(managed) is not bool:
            raise ValueError("Invalid deployment fields")
        framework, entry, entries = (deployment[k] for k in ("framework", "entry", "entries"))
        if framework not in ("deepagents", "pydantic-ai") or entry not in entries:
            raise ValueError("Explicit framework and declared entry required")
        return {key: _read(framework, key, spec, managed and key == entry)
                for key, spec in entries.items()}[entry]
    except (KeyError, AttributeError, TypeError) as error:
        raise ValueError("Invalid deployment or entry") from error


def _unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError("Duplicate deployment field")
    return dict(pairs)


def check_manual_entry(entry):
    """The legacy commands only implement manual DeepAgents file tasks and HTTP."""
    if "DIAGENT_DEPLOYMENT" not in os.environ:
        return
    spec = json.loads(os.environ["DIAGENT_DEPLOYMENT"], object_pairs_hook=_unique)
    adapter = select(spec)["adapter"]
    if entry != spec["entry"]:
        raise ValueError("Manual entry mismatch")
    if spec["framework"] != "deepagents":
        raise ValueError("pydantic-ai not available in this launcher")
    if adapter["transport"] == "jsonl-v1" or spec["entries"][entry]["requires"]:
        raise ValueError("Unsupported manual deployment requirements")
    if version("deepagents") != adapter["harness_version"]:
        raise ValueError("Installed deepagents version does not match deployment")
