"""Worker jsonl-v1 input and terminal frames."""
import asyncio
import json
from hashlib import sha256
from pathlib import Path

from dios_sdk import ToolChannelClient, WorkloadError, digest, emit as sdk_emit, work_input
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from pydantic_ai import Agent, Tool
from pydantic_ai.models import Model

from .runtime import Config, skills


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


async def execute(model: Model, prompt: str, sid: str, channel: ToolChannelClient | None,
                  config: Config, *, timeout=120):
    from pydantic_ai.usage import RunUsage

    """The managed launcher supplies the approved model and maps exceptions to error frames."""
    emit("session", session_id=sid)
    usage = RunUsage()
    try:
        async with asyncio.timeout(timeout):
            result = await complete(model, prompt, sid, channel, config, usage)
    finally:
        if usage.requests or usage.unmeasured_requests or usage.total_tokens:
            emit_usage(sid, usage)
    emit("result", session_id=sid, result=result)


async def complete(model, prompt, sid, channel, config, usage):
    from pydantic_ai.usage import UsageLimits

    if not isinstance(model, Model):
        raise ValueError("a platform-provided model is required")
    evidence, tools = [], []
    catalog, load = skills(Path("/opt/dios/skills"), config)
    if catalog:
        tools.append(Tool(load))

    def governed_tool(name, schema):
        async def invoke(ctx, **arguments):
            if not ctx.tool_call_id:
                raise EvidenceError("missing tool call id")
            key = "adapter:" + digest([sid, ctx.tool_call_id])
            value = await channel.call(name, arguments, key)
            if not isinstance(value, dict) or value.get("isError"):
                raise EvidenceError("failed tool result")
            # Keep each receipt request within the same SDK frame limit as the call.
            requirement = dict(tool=name, arguments=arguments)
            receipt = await channel.request("verify_required", {"requirements": [requirement]})
            count = receipt.get("required_tool_count")
            if receipt.get("verified") is not True or type(count) is not int or count != 1:
                raise EvidenceError("unverified tool result")
            evidence.append(f"{name}:sha256:{digest(value)}")
            return value

        return Tool.from_schema(invoke, name, schema.get("description"), schema["inputSchema"],
                                takes_ctx=True, sequential=True)

    if config.tools and channel is None:
        raise ValueError("tool channel required")
    if channel is not None:
        await channel.ready(sid)
    if config.tools:
        available = await channel.request("describe", {})
        schemas = {tool["name"]: tool for tool in available["tools"]}
        for name in config.tools:
            if name not in schemas:
                raise ValueError("tool not granted")
            tools.append(governed_tool(name, schemas[name]))

    async with Agent(model, tools=tools, instructions=catalog, retries=0) as agent:
        result = await agent.run(prompt, usage=usage, usage_limits=UsageLimits(request_limit=8, tool_calls_limit=16))
    answer = result.output.strip()
    if not answer:
        raise EvidenceError("empty answer")
    if not evidence:
        evidence.append("output:sha256:" + sha256(answer.encode()).hexdigest())
    emit("output", text=answer)
    return dict(summary=answer, evidence=evidence)
