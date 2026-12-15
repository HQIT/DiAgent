"""Worker jsonl-v1 input and terminal frames."""
import asyncio
import json

from dios_sdk import WorkloadError, emit as sdk_emit, work_input
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


class Prompt(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    prompt: str = Field(min_length=1, max_length=8000)


class WorkItem(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    goal: str = Field(min_length=1, max_length=8000)
    sample: dict


def read_prompt(raw: str) -> str:
    try:
        payload = work_input({"DIOS_WORK_INPUT": raw})
    except WorkloadError as exc:
        raise ValueError("invalid payload") from exc
    value = TypeAdapter(Prompt | WorkItem).validate_python(payload)
    if isinstance(value, Prompt):
        return value.prompt
    return value.goal + "\nSample data:\n" + json.dumps(value.sample, ensure_ascii=False)


def emit(frame_type, **fields):
    sdk_emit(dict(type=frame_type, **fields))


class EvidenceError(ValueError):
    pass


def failure_code(exc: Exception) -> str:
    from pydantic_ai import exceptions as errors

    if isinstance(exc, EvidenceError):
        return "EVIDENCE_INSUFFICIENT"
    if isinstance(exc, WorkloadError) and exc.code in {"TOOL_APPROVAL_DENIED", "EVIDENCE_INSUFFICIENT"}:
        return exc.code
    if isinstance(exc, errors.ModelQuotaExceededError):
        return "PROVIDER_QUOTA_EXHAUSTED"
    status = exc.status_code if isinstance(exc, errors.ModelHTTPError) else None
    if isinstance(exc, errors.ModelRateLimitError) or status == 429:
        return "PROVIDER_RATE_LIMITED"
    if isinstance(exc, errors.ModelTimeoutError) or status in (408, 504):
        return "PROVIDER_TIMEOUT"
    if isinstance(exc, errors.ModelConnectionError):
        return "PROVIDER_NETWORK_ERROR"
    if isinstance(exc, TimeoutError):
        return "PROCESS_DEADLINE_EXCEEDED"
    return "AGENT_EXECUTION_REJECTED"


def emit_usage(sid, usage):
    measured = not usage.unmeasured_requests and usage.total_tokens > 0
    values = dict(inputTokens=usage.input_tokens, outputTokens=usage.output_tokens,
                  totalTokens=usage.total_tokens) if measured else {}
    emit("usage", session_id=sid, sequence=1, kind="acp_prompt",
         quality="reported" if measured else "invalid", values=values)


async def execute(agent, prompt, sid, channel, allowed, *, timeout=120):
    from pydantic_ai.usage import RunUsage

    usage = RunUsage()
    try:
        async with asyncio.timeout(timeout):
            result = await complete(agent, prompt, channel, allowed, usage)
    finally:
        if usage.requests or usage.unmeasured_requests or usage.total_tokens:
            emit_usage(sid, usage)
    emit("result", session_id=sid, result=result)


async def complete(agent, prompt, channel, allowed, usage):
    from hashlib import sha256

    from pydantic_ai.messages import ToolCallPart, ToolReturnPart
    from pydantic_ai.usage import UsageLimits

    async with agent:
        result = await agent.run(prompt, usage=usage, usage_limits=UsageLimits(request_limit=8, tool_calls_limit=16))
    answer = result.output.strip()
    if not answer:
        raise EvidenceError("empty answer")
    calls, evidence = [], []
    for message in result.new_messages():
        for part in message.parts:
            if isinstance(part, ToolCallPart) and part.tool_name in allowed:
                calls.append(dict(tool=part.tool_name, arguments=part.args_as_dict()))
            if isinstance(part, ToolReturnPart) and part.tool_name in allowed:
                digest = sha256(part.model_response_str().encode()).hexdigest()
                evidence.append(f"{part.tool_name}:sha256:{digest}")
    if calls:
        if len(evidence) != len(calls):
            raise EvidenceError("missing tool result")
        receipt = await channel.request("verify_required", {"requirements": calls})
        if receipt.get("verified") is not True or receipt.get("required_tool_count") != len(calls):
            raise EvidenceError("unverified tool result")
    else:
        evidence.append("output:sha256:" + sha256(answer.encode()).hexdigest())
    emit("output", text=answer)
    return dict(summary=answer, evidence=evidence)


async def main():
    import os
    import sys
    from uuid import uuid4

    from dios_sdk.tools import ToolChannelClient
    from opentelemetry import trace

    from .runtime import configuration, make_agent

    sid = str(uuid4())
    emit("session", session_id=sid)
    try:
        prompt = read_prompt(os.environ.get("DIOS_WORK_INPUT", ""))
    except ValueError:
        emit("error", code="RESULT_FORMAT_INVALID")
        return 1
    try:
        deadline = asyncio.get_running_loop().time() + 120
        with trace.get_tracer(__name__).start_as_current_span("agent.task", record_exception=False) as span:
            span.set_attribute("agent.session_id", sid)
            config, key = configuration()
            channel = transport = None
            if config.tools:
                from pydantic_ai.mcp import StdioTransport
                socket = os.environ["DIOS_TOOL_SOCKET"]
                channel = ToolChannelClient(socket)
                async with asyncio.timeout_at(deadline):
                    await channel.ready(sid)
                transport = StdioTransport(sys.executable, [
                    "-m", "dios_sdk.mcp", "--socket", socket, "--instance", sid
                ], keep_alive=False)
            agent = make_agent(config, key, transport)
            await execute(agent, prompt, sid, channel, config.tools,
                          timeout=deadline - asyncio.get_running_loop().time())
        return 0
    except Exception as exc:
        emit("error", code=failure_code(exc))
        return 1
