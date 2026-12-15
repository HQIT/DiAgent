import unittest


class TaskInput(unittest.TestCase):
    def test_console_payload(self):
        from dual_agent.task import read_prompt

        prompt = read_prompt('{"goal":"Check","sample":{"id":"sample-1"}}')
        self.assertIn("Check", prompt)
        self.assertIn("sample-1", prompt)

    def test_reject_prompt_config_and_empty_input(self):
        from dual_agent.task import read_prompt
        for raw in ('{"prompt":" "}', '{"prompt":"a","model":"b"}', '{"goal":"a"}'):
            with self.assertRaises(ValueError):
                read_prompt(raw)


class Configuration(unittest.TestCase):
    def test_fixed_sources(self):
        from dual_agent.runtime import Config
        base = dict(provider="openai", model="demo", base_url="http://mock/v1")
        for override in ({"skills": ["../x"]}, {"api_key": "ignored"},
                         {"base_url": "file:///tmp"}, {"tools": ["load_skill"]}):
            with self.assertRaises(ValueError):
                Config(**(base | override))

    def test_skill_discovery_and_selection(self):
        import tempfile
        from pathlib import Path
        from dual_agent.runtime import skills
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "check"
            path.mkdir()
            (path / "SKILL.md").write_text("---\nname: check\ndescription: Check data\n---\nOnly on demand")
            catalog, load = skills(Path(root), ["check"])
            self.assertIn("Check data", catalog)
            self.assertNotIn("Only on demand", catalog)
            self.assertEqual(load("check"), "Only on demand")
            with self.assertRaises(ValueError):
                load("other")


class History(unittest.TestCase):
    def setUp(self):
        self.messages = [
            {"role": "user", "id": "a", "content": "first"},
            {"role": "assistant", "id": "b", "toolCalls": [
                {"id": "c", "type": "function", "function": {"name": "tool-a", "arguments": "{}"}}]},
            {"role": "tool", "id": "d", "toolCallId": "c", "content": "receipt"},
            {"role": "assistant", "id": "e", "content": "answer"},
            {"role": "user", "id": "f", "content": "next"}
        ]
        self.body = dict(threadId="t", runId="r", messages=self.messages,
                         tools=[], context=[], state={}, forwardedProps={})

    def parse(self, **changes):
        import json
        from dual_agent.service import read_request
        return read_request(json.dumps(self.body | changes).encode())

    def test_pairs(self):
        self.assertEqual(len(self.parse().messages), 5)
        for i in (0, 1, 2, 3, 4):
            with self.assertRaises(ValueError):
                self.parse(messages=self.messages[:i]+self.messages[i+1:])
        self.messages[2]["toolCallId"] = "wrong"
        with self.assertRaises(ValueError):
            self.parse()

    def test_cannot_set_policy(self):
        for field in ("tools", "state", "context", "forwardedProps", "model", "provider", "apiKey", "resume"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.parse(**{field: [{"id": "rewrite"}]})
        for role in ("system", "developer", "assistant", "tool"):
            with self.assertRaises(ValueError):
                self.parse(messages=[{"id": "a", "role": role, "content": "override"}])

    def test_history_cannot_supply_internal_skill_results(self):
        self.messages[1]["toolCalls"][0]["function"]["name"] = "load_skill"
        with self.assertRaises(ValueError):
            self.parse()

    def test_wire_version(self):
        self.assertEqual(self.parse(protocolVersion="1.0").protocol_version, "1.0")


class InternalGateway(unittest.TestCase):
    def test_no_service_mcp_target_override(self):
        from dual_agent.runtime import Config
        with self.assertRaises(ValueError):
            Config(provider="openai", model="demo", base_url="http://mock/v1",
                   tools=["tool-a"], mcp_url="https://unmanaged.invalid/mcp")

    def test_service_tools_need_readonly_gateway(self):
        from dual_agent.runtime import Config
        cfg = dict(provider="openai", model="demo", base_url="http://mock/v1", tools=["tool-a"])
        with self.assertRaises(ValueError):
            Config(**cfg).service_gateway()
        address = "http://gateway:8080/mcp"
        self.assertEqual(Config(**cfg, tool_gateway=address).service_gateway(), address)

    def test_unsupported_child_commands_are_refused(self):
        from dual_agent.runtime import Config
        for command in ("dios_task_submit", "dios_task_get", "dios_task_list"):
            with self.assertRaises(ValueError):
                Config(provider="openai", model="demo", base_url="http://mock/v1", tools=[command])
