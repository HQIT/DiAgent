"""Run the actual model loop with an offline model, including Worker receipts."""
import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import AsyncMock

from pydantic_ai import Agent
from pydantic_ai.models.test import TestModel


class Execute(unittest.IsolatedAsyncioTestCase):
    async def test_empty_tools(self):
        from dual_agent.task import execute
        agent = Agent(TestModel(custom_output_text="done"))
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
            await execute(agent, "check", "sid", None, [])
        frames = list(map(json.loads, out.buffer.getvalue().splitlines()))
        self.assertEqual([f["type"] for f in frames], ["output", "usage", "result"])
        self.assertEqual(frames[-1]["result"]["summary"], "done")
        self.assertTrue(frames[-1]["result"]["evidence"])

    async def test_grant_is_not_an_obligation(self):
        from dual_agent.task import execute
        agent = Agent(TestModel(custom_output_text="done", call_tools=[]))
        channel = AsyncMock()
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
            await execute(agent, "check", "sid", channel, ["lookup", "update"])
        channel.request.assert_not_awaited()
        self.assertIn(b"output:sha256:", out.buffer.getvalue())

    async def test_only_actual_calls_are_verified(self):
        from dual_agent.task import execute

        def lookup() -> str:
            return "checked"

        for verified, count in ((True, 1), (False, 1), (True, 2)):
            agent = Agent(TestModel(custom_output_text="done", call_tools=["lookup"]), tools=[lookup])
            channel = AsyncMock()
            channel.request.return_value = dict(verified=verified, required_tool_count=count)
            with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
                run = execute(agent, "check", "sid", channel, ["lookup", "update"])
                if verified and count == 1:
                    await run
                    self.assertIn(b"lookup:sha256:", out.buffer.getvalue())
                else:
                    with self.assertRaises(ValueError):
                        await run
                    self.assertNotIn(b"result", out.buffer.getvalue())
                    self.assertIn(b"usage", out.buffer.getvalue())
            channel.request.assert_awaited_once_with("verify_required", {"requirements": [
                {"tool": "lookup", "arguments": {}}]})

    async def test_upstream_failure_is_sanitized(self):
        from dual_agent.service import stream
        from ag_ui.core import RunErrorEvent
        class Adapter:
            async def run_stream(self, **kwargs):
                yield RunErrorEvent(message="private upstream detail")
        data = "".join([chunk async for chunk in stream(Adapter())])
        self.assertIn("RUN_ERROR", data)
        self.assertNotIn("private", data)
        self.assertNotIn("RUN_FINISHED", data)

    async def test_task_deadline(self):
        import asyncio
        from dual_agent.task import execute
        agent = AsyncMock()

        async def wait(*args, **kwargs):
            await asyncio.sleep(10)

        agent.run.side_effect = wait
        with self.assertRaises(TimeoutError):
            await execute(agent, "check", "sid", None, [], timeout=.02)

    async def test_stream_deadline_closes_provider(self):
        import asyncio
        from dual_agent.service import stream
        from ag_ui.core import RunStartedEvent
        closed = asyncio.Event()

        class Adapter:
            async def run_stream(self, **kwargs):
                try:
                    yield RunStartedEvent(thread_id="thread", run_id="turn")
                    await asyncio.sleep(10)
                finally:
                    closed.set()

        chunks = [json.loads(chunk[5:]) async for chunk in stream(Adapter(), timeout=.02)]
        self.assertEqual([v["type"] for v in chunks], ["RUN_STARTED", "RUN_ERROR"])
        self.assertTrue(closed.is_set())

    def test_canonical_codes(self):
        from pydantic_ai.exceptions import ModelHTTPError
        from dual_agent.task import failure_code, EvidenceError
        self.assertEqual(failure_code(ModelHTTPError(429, "demo")), "PROVIDER_RATE_LIMITED")
        self.assertEqual(failure_code(ModelHTTPError(408, "demo")), "PROVIDER_TIMEOUT")
        self.assertEqual(failure_code(TimeoutError()), "PROCESS_DEADLINE_EXCEEDED")
        self.assertEqual(failure_code(EvidenceError()), "EVIDENCE_INSUFFICIENT")

    def test_unmeasured_usage_is_invalid(self):
        from pydantic_ai.usage import RunUsage
        from dual_agent.task import emit_usage
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
            emit_usage("sid", RunUsage(requests=1, unmeasured_requests=1))
        event = json.loads(out.buffer.getvalue())
        self.assertEqual(event["quality"], "invalid")
        self.assertEqual(event["values"], {})
