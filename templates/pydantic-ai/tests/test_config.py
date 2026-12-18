import unittest


class Configuration(unittest.TestCase):
    def test_fixed_sources(self):
        from dual_agent.runtime import Config
        base = dict(provider="openai", model="demo", base_url="http://mock/v1")
        for override in ({"skills": ["../x"]}, {"api_key": "redact-me"},
                         {"base_url": "http://user:redact-me@mock/v1"},
                         {"base_url": "file:///tmp"}, {"tools": ["load_skill"]}):
            with self.assertRaises(ValueError) as error:
                Config(**(base | override))
            self.assertNotIn("redact-me", str(error.exception))

    def test_skill_discovery_and_selection(self):
        import tempfile
        from pathlib import Path
        from dual_agent.runtime import Config, skills
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "check"
            path.mkdir()
            (path / "SKILL.md").write_text("---\nname: check\ndescription: Check data\n---\nOnly on demand")
            config = Config(provider="openai", model="demo", base_url="http://mock/v1", skills=["check"])
            catalog, load = skills(Path(root), config)
            self.assertIn("Check data", catalog)
            self.assertNotIn("Only on demand", catalog)
            (path / "SKILL.md").write_text("changed")
            self.assertEqual(load("check"), "Only on demand")
            with self.assertRaises(ValueError):
                load("other")
            skill = path / "SKILL.md"
            skill.write_bytes(b"x" * 65537)
            with self.assertRaisesRegex(ValueError, "invalid skill path"):
                skills(Path(root), config)
            skill.unlink()
            skill.mkdir()
            with self.assertRaisesRegex(ValueError, "invalid skill path"):
                skills(Path(root), config)
            skill.rmdir()
            try:
                skill.symlink_to(path / "other")
            except OSError:
                return
            with self.assertRaisesRegex(ValueError, "invalid skill path"):
                skills(Path(root), config)

    def test_unsupported_child_commands_are_refused(self):
        from dual_agent.runtime import Config
        for command in ("dios_task_submit", "dios_task_get", "dios_task_list"):
            with self.assertRaises(ValueError):
                Config(provider="openai", model="demo", base_url="http://mock/v1", tools=[command])
