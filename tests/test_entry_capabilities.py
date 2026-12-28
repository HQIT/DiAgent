import json
import os
import subprocess
import sys
import unittest

from app.entry_capabilities import select


def entry(transport, capabilities=None, **fields):
    adapter = dict(contract_version="0.2", id="agent", version="1", harness="deepagents",
                   harness_version="1", transport=transport, max_input_bytes=1234)
    adapter.update(fields)
    declaration = dict(adapter=adapter, capabilities=[] if capabilities is None else capabilities)
    root = dict(name="agent", kind="harness", declaration=declaration)
    lock = dict(roots=[dict(name="agent")], packages=[dict(manifest=root), dict(manifest={"name": "dep"})])
    return dict(package="agent", transport=transport, requires=[], lock=lock)


def deployment(selected="task", **entries):
    return dict(framework="deepagents", entry=selected, entries=entries)


class EntryTests(unittest.TestCase):
    def test_independent_entries(self):
        task = entry("task-files")
        service = entry("service-http-v1", ["isolated-context"])
        both = deployment(task=task, service=service)
        self.assertEqual(select(both)["capabilities"], [])
        self.assertEqual(select(deployment("service", service=service)), select(dict(both, entry="service")))
        task["requires"] = ["isolated-context"]
        with self.assertRaises(ValueError):
            select(both)

    def test_bad_declaration(self):
        item = entry("task-files")
        lock = item["lock"]
        for invalid in [
            entry("service-http-v1"), entry("jsonl-v1", contract_version="0.1"),
            entry("task-files", ["unknown"]), entry("task-files", ["task-events-v1"] * 2),
            entry("task-files", harness="pydantic-ai"), entry("task-files", version=""),
            dict(item, transport="jsonl-v1"), dict(item, package="dep"),
            dict(item, lock=dict(lock, roots=[{"name": "dep"}])),
            dict(item, lock=dict(lock, packages=lock["packages"] * 2)),
            dict(item, lock=dict(lock, packages=lock["packages"] + [dict(manifest={"name": "agent"})])),
            dict(item, managed=True),
            *(entry("task-files", max_input_bytes=n) for n in (True, 0, -1, 1.5)),
        ]:
            with self.subTest(item=invalid), self.assertRaises(ValueError):
                select(deployment(task=invalid))
        for config in ({}, deployment(), deployment("service", task=item),
                       dict(deployment(task=item), framework=""), dict(deployment(task=item), managed=True)):
            with self.assertRaises(ValueError):
                select(config)

    def test_managed_minimum(self):
        caps = ["isolated-context", "confirmed-cancellation", "tool-interception"]
        config = deployment(task=entry("jsonl-v1", caps))
        self.assertEqual(set(select(config, managed=True)["capabilities"]), set(caps))
        for item in (entry("jsonl-v1", caps, max_input_bytes=None), entry("jsonl-v1", caps[:-1])):
            select(deployment(task=item))
            with self.assertRaises(ValueError):
                select(deployment(task=item), managed=True)

    def test_preflight_before_application_imports(self):
        config = deployment(task=entry("task-files"))
        code = ("import os,json; from app.entry_capabilities import select; "
                "select(json.loads(os.environ['DIAGENT_DEPLOYMENT']))")
        for module, expected in [(code, None), ("import app.task", "deepagents"),
                                 ("import app.main", "entry")]:
            process = subprocess.run([sys.executable, "-BS", "-c", module], capture_output=True,
                                     env=dict(os.environ, DIAGENT_DEPLOYMENT=json.dumps(config)), text=True)
            if expected:
                self.assertNotEqual(process.returncode, 0)
                self.assertIn(expected, process.stderr)
            else:
                self.assertEqual(process.returncode, 0, process.stderr)

    def test_no_fallback_to_installed_framework(self):
        config = deployment(task=entry("task-files", harness="pydantic-ai"))
        config["framework"] = "pydantic-ai"
        select(config)
        process = subprocess.run([sys.executable, "-BS", "-c", "import app.task"], capture_output=True,
                                 env=dict(os.environ, DIAGENT_DEPLOYMENT=json.dumps(config)), text=True)
        self.assertIn("pydantic-ai", process.stderr)
        self.assertNotIn("No module named", process.stderr)
