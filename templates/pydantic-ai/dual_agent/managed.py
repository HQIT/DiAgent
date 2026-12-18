"""One Worker-owned JSONL task. The approved launch profile pins the config bytes."""
import asyncio
import os
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import httpx2
from dios_sdk import ToolChannelClient
from openai import AsyncOpenAI
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider

from .runtime import Config
from .task import emit, execute, failure_code, read_prompt


def configuration():
    raw = Path("/opt/dios/agent.json").read_bytes()
    if sha256(raw).hexdigest() != os.environ["DIAGENT_CONFIG_SHA256"]:
        raise ValueError("profile mismatch")
    config = Config.model_validate_json(raw)
    if config.provider != "openai" or config.base_url.scheme != "https":
        raise ValueError("expected an HTTPS OpenAI-compatible endpoint")
    key = Path("/run/secrets/model_key").read_text(encoding="utf-8").strip()
    if not key:
        raise ValueError("missing model credential")
    return config, key


async def main():
    try:
        prompt = read_prompt(os.environ.get("DIOS_WORK_INPUT", ""))
    except ValueError:
        emit("error", code="RESULT_FORMAT_INVALID")
        return 1
    committed = False
    try:
        if not all(os.environ.get(k) for k in ("DIOS_RUN_ID", "DIOS_ATTEMPT_ID", "DIOS_TOOL_SOCKET")):
            raise ValueError("Worker context required")
        channel = ToolChannelClient(os.environ["DIOS_TOOL_SOCKET"])
        config, key = configuration()
        async with httpx2.AsyncClient(follow_redirects=False) as http:
            client = AsyncOpenAI(base_url=str(config.base_url), api_key=key, http_client=http, max_retries=0)
            model = OpenAIChatModel(config.model, provider=OpenAIProvider(openai_client=client))
            await execute(model, prompt, str(uuid4()), channel, config)
            committed = True
    except Exception as exc:
        # execute already flushed the terminal result. A close error must not trigger replay.
        if committed:
            return 0
        emit("error", code=failure_code(exc))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
