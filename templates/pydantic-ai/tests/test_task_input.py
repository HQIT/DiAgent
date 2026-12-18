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
