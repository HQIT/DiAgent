"""Run the actual model loop with an offline model, including Worker receipts."""
import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import AsyncMock

from dios_sdk import ToolChannelClient, WorkloadError
from dual_agent.runtime import Config
from pydantic_ai.models.test import TestModel


def config(*tools):
    return Config(provider="openai", model="demo", base_url="http://mock/v1", tools=tools)


def worker(verified=True, count=1):
    channel = AsyncMock(spec=ToolChannelClient)
    channel.request.side_effect = [
        {"tools": [{"name": name, "inputSchema": {"type": "object", "properties": {}}}
                   for name in ("lookup", "update")]},
        {"verified": verified, "required_tool_count": count},
    ]
    channel.call.return_value = {"content": [{"type": "text", "text": "checked"}]}
    return channel


class Execute(unittest.IsolatedAsyncioTestCase):
    async def test_empty_tools(self):
        from dual_agent.task import execute
        model = TestModel(custom_output_text="done")
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
            await execute(model, "check", "sid", None, config())
        frames = list(map(json.loads, out.buffer.getvalue().splitlines()))
        self.assertEqual([f["type"] for f in frames], ["session", "output", "usage", "result"])
        self.assertEqual(frames[0]["session_id"], "sid")
        self.assertEqual(frames[-1]["result"]["summary"], "done")
        self.assertTrue(frames[-1]["result"]["evidence"])

    async def test_grant_is_not_an_obligation(self):
        from dual_agent.task import execute
        model = TestModel(custom_output_text="done", call_tools=[])
        channel = worker()
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
            await execute(model, "check", "sid", channel, config("lookup", "update"))
        channel.call.assert_not_awaited()
        channel.request.assert_awaited_once_with("describe", {})
        self.assertIn(b"output:sha256:", out.buffer.getvalue())

    async def test_only_actual_calls_are_verified(self):
        from dual_agent.task import execute

        for verified, count in ((True, 1), (False, 1), (True, 2), (True, True)):
            model = TestModel(custom_output_text="done", call_tools=["lookup"])
            channel = worker(verified, count)
            with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
                run = execute(model, "check", "sid", channel, config("lookup", "update"))
                if verified and type(count) is int and count == 1:
                    await run
                    self.assertIn(b"lookup:sha256:", out.buffer.getvalue())
                else:
                    with self.assertRaises(ValueError):
                        await run
                    self.assertNotIn(b"result", out.buffer.getvalue())
                    self.assertIn(b"usage", out.buffer.getvalue())
            channel.ready.assert_awaited_once_with("sid")
            channel.call.assert_awaited_once()
            self.assertEqual(channel.call.await_args.args[:2], ("lookup", {}))
            channel.request.assert_awaited_with("verify_required", {"requirements": [
                {"tool": "lookup", "arguments": {}}]})

    async def test_verify_each_large_call_within_frame_limit(self):
        from dual_agent.task import execute
        from dios_sdk import encoded

        names = ["lookup", "update", "inspect", "report", "check"]
        schema = {"type": "object", "properties": {"text": {"type": "string", "enum": ["x" * 14000]}},
                  "required": ["text"]}

        async def request(method, params):
            if method == "describe":
                return {"tools": [{"name": name, "inputSchema": schema} for name in names]}
            self.assertEqual(method, "verify_required")
            self.assertLessEqual(len(encoded(dict(method=method, params=params))) + 1, 65536)
            return {"verified": True, "required_tool_count": 1}

        channel = worker()
        channel.request.side_effect = request
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())):
            await execute(TestModel(custom_output_text="done"), "check", "sid", channel, config(*names))
        self.assertEqual(channel.request.await_count, 1 + len(names))

    async def test_sdk_denial_stops_execution(self):
        from dual_agent.task import execute, failure_code
        channel = ToolChannelClient("offline")
        channel.request = AsyncMock(side_effect=[
            {"session_id": "sid"},
            {"tools": [{"name": "lookup", "inputSchema": {"type": "object", "properties": {}}}]},
            {"state": "denied"},
        ])
        with redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out:
            with self.assertRaises(WorkloadError) as caught:
                await execute(TestModel(), "check", "sid", channel, config("lookup"))
        self.assertEqual(failure_code(caught.exception), "TOOL_APPROVAL_DENIED")
        self.assertNotIn(b'"result"', out.buffer.getvalue())
        self.assertEqual([call.args[0] for call in channel.request.await_args_list],
                         ["ready", "describe", "request"])

    async def test_unavailable_tool_is_refused_before_model(self):
        from dual_agent.task import execute
        for channel in (None, worker()):
            with self.assertRaises(ValueError):
                await execute(TestModel(), "check", "sid", channel, config("other"))

    async def test_task_deadline(self):
        import asyncio
        from dual_agent.task import execute
        channel = worker()
        async def wait(sid):
            await asyncio.sleep(10)

        channel.ready.side_effect = wait
        with self.assertRaises(TimeoutError):
            await execute(TestModel(), "check", "sid", channel, config("lookup"), timeout=.02)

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
