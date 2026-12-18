import hashlib
import io
import json
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import AsyncMock, patch

from dual_agent import managed


class ManagedTask(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.raw = b'{"provider":"openai","model":"approved","base_url":"https://model.invalid/v1"}'
        self.env = dict(DIOS_RUN_ID="run", DIOS_ATTEMPT_ID="attempt", DIOS_TOOL_SOCKET="/test",
                        DIOS_WORK_INPUT='{"prompt":"check"}',
                        DIAGENT_CONFIG_SHA256=hashlib.sha256(self.raw).hexdigest())

    async def run_task(self, env, raw, key="test-key"):
        with (patch.dict(os.environ, env, clear=True),
              patch.object(managed.Path, "read_bytes", return_value=raw),
              patch.object(managed.Path, "read_text", return_value=key),
              redirect_stdout(io.TextIOWrapper(io.BytesIO())) as out):
            status = await managed.main()
            return status, [json.loads(line) for line in out.buffer.getvalue().splitlines()]

    async def test_profile_mismatch_or_invalid_input_fails_before_execution(self):
        with patch.object(managed, "execute") as execute:
            for env, raw, key in [
                (self.env, self.raw.replace(b"approved", b"other"), "test"),
                (self.env, self.raw.replace(b"model.invalid", b"other.invalid"), "test"),
                (self.env, self.raw, " "),
                (dict(self.env, DIOS_TOOL_SOCKET=""), self.raw, "test"),
                (dict(self.env, DIOS_WORK_INPUT='{"prompt":"test","model":"other"}'), self.raw, "test"),
            ]:
                status, frames = await self.run_task(env, raw, key)
                self.assertEqual(status, 1)
                self.assertEqual(len(frames), 1)
                self.assertEqual(frames[0]["type"], "error")
            execute.assert_not_called()

    async def test_constructs_approved_model_and_redacts_errors(self):
        with patch.object(managed, "execute", side_effect=RuntimeError("test-key")) as execute:
            status, frames = await self.run_task(self.env, self.raw)
            model, prompt, sid, channel, config = execute.await_args.args
            self.assertEqual((model.model_name, prompt, channel.path), ("approved", "check", "/test"))
            self.assertEqual(str(model.provider.base_url).rstrip("/"), str(config.base_url))
            self.assertEqual(status, 1)
            self.assertEqual(frames, [{"type": "error", "code": "AGENT_EXECUTION_REJECTED"}])

    async def test_worker_must_bind_even_without_tools(self):
        with (patch.object(managed.ToolChannelClient, "ready", new_callable=AsyncMock,
                           side_effect=RuntimeError("not bound")) as ready,
              patch.object(managed.OpenAIChatModel, "request") as request):
            status, frames = await self.run_task(self.env, self.raw)
            ready.assert_awaited_once_with(frames[0]["session_id"])
            request.assert_not_called()
            self.assertEqual(status, 1)
            self.assertEqual([f["type"] for f in frames], ["session", "error"])

    async def test_cleanup_error_does_not_reverse_committed_result(self):
        async def success(model, prompt, sid, channel, config):
            managed.emit("result", session_id=sid, result={"summary": "ok", "evidence": ["test"]})

        with (patch.object(managed, "execute", side_effect=success),
              patch.object(managed.httpx2.AsyncClient, "__aexit__", side_effect=OSError("test-key"))):
            status, frames = await self.run_task(self.env, self.raw)
            self.assertEqual([f["type"] for f in frames], ["result"])
            self.assertEqual(status, 0)
