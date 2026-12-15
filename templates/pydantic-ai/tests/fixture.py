"""Synthetic HTTP model providers, MCP and a Worker socket double for isolated smoke tests."""
import asyncio
import json
import os
from contextlib import asynccontextmanager

import uvicorn
from starlette.applications import Starlette
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

LOG = []
SCHEMA = {"name": "tool-a", "description": "Check a sample", "inputSchema": {
    "type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}}
RESULT = {"content": [{"type": "text", "text": "sample-1: OK"}], "isError": False}


async def worker(reader, writer):
    try:
        msg = json.loads(await reader.readline())
        method, args = msg["method"], msg["params"]
        LOG.append(msg)
        if method == "ready":
            value = args
        elif method == "describe":
            value = {"tools": [SCHEMA, SCHEMA | {"name": "unselected"}]}
        elif method == "request":
            value = {"id": "call", "state": "awaiting_approval", "expired": False}
        elif method == "advance":
            value = {"state": "succeeded", "result": RESULT}
        elif method == "verify_required":
            expected = [{"tool": "tool-a", "arguments": {"query": "sample-1"}}]
            value = {"verified": args["requirements"] == expected, "required_tool_count": 1}
        else:
            raise ValueError(method)
        writer.write(json.dumps(dict(ok=True, value=value)).encode() + b"\n")
        await writer.drain()
    finally:
        writer.close()


async def mcp(request):
    if request.method != "POST":
        return Response(status_code=405)
    msg = await request.json()
    if "id" not in msg:
        return Response(status_code=202)
    if msg["method"] == "initialize":
        value = {"protocolVersion": msg["params"]["protocolVersion"], "capabilities": {"tools": {}},
                 "serverInfo": {"name": "fixture", "version": "1"}}
    elif msg["method"] == "tools/list":
        value = {"tools": [SCHEMA, SCHEMA | {"name": "unselected"}]}
    elif msg["method"] == "tools/call":
        LOG.append(msg)
        value = RESULT
    else:
        return Response(status_code=400)
    return JSONResponse(dict(jsonrpc="2.0", id=msg["id"], result=value))


def openai(model, call, args, streaming):
    meta = dict(id="chatcmpl-demo", created=1, model=model)
    msg = dict(role="assistant")
    finish = "tool_calls" if call else "stop"
    if call:
        fn = dict(name=call, arguments=json.dumps(args))
        msg["tool_calls"] = [dict(id="call-" + call, type="function", function=fn)]
    else:
        msg["content"] = "Checked sample-1."
    if not streaming:
        return dict(meta, object="chat.completion", choices=[dict(index=0, message=msg, finish_reason=finish)],
                    usage=dict(prompt_tokens=7, completion_tokens=3, total_tokens=10))
    if call:
        msg["tool_calls"][0]["index"] = 0
    parts = [msg] if call else [dict(role="assistant", content="Checked "), dict(content="sample-1.")]
    return [dict(meta, object="chat.completion.chunk",
                 choices=[dict(index=0, delta=delta, finish_reason=None if delta else finish)]) for delta in parts + [{}]]


def anthropic(model, call, args, streaming):
    usage = dict(input_tokens=7, output_tokens=3)
    msg = dict(id="msg-demo", type="message", role="assistant", model=model,
               usage=usage, stop_reason=None, stop_sequence=None, content=[])
    block = dict(type="tool_use", id="call-" + call, name=call, input={}) if call else dict(type="text", text="")
    stop = dict(stop_reason="tool_use" if call else "end_turn", stop_sequence=None)
    if not streaming:
        return dict(msg, **stop, content=[dict(block, input=args) if call else dict(block, text="Checked sample-1.")])
    deltas = [dict(type="input_json_delta", partial_json=json.dumps(args))] if call else [
        dict(type="text_delta", text=part) for part in ("Checked ", "sample-1.")]
    return [dict(type="message_start", message=msg), dict(type="content_block_start", index=0, content_block=block),
            *[dict(type="content_block_delta", index=0, delta=d) for d in deltas],
            dict(type="content_block_stop", index=0), dict(type="message_delta", delta=stop, usage=usage),
            dict(type="message_stop")]


async def model(request):
    body = await request.json()
    is_openai = request.url.path.endswith("/chat/completions")
    header = request.headers.get("authorization")
    if header != "Bearer " + os.environ["FIXTURE_KEY"]:
        return Response(status_code=401)
    LOG.append(dict(path=request.url.path, request=body))
    messages = json.dumps(body["messages"])
    tools = [t.get("function", t)["name"] for t in body.get("tools", [])]
    if "provider-error" in messages:
        return JSONResponse({"error": {"message": "upstream-private-detail"}}, status_code=400)
    call, args = "", {}
    if "load_skill" in tools and "Skill marker" not in messages and "next question" not in messages:
        call, args = "load_skill", {"name": "check"}
    elif "tool-a" in tools and "sample-1: OK" not in messages:
        call, args = "tool-a", {"query": "sample-1"}
    streaming = body.get("stream", False)
    data = (openai if is_openai else anthropic)(body["model"], call, args, streaming)
    if not streaming:
        return JSONResponse(data)

    async def chunks():
        for i, item in enumerate(data):
            yield ("" if is_openai else "event: " + item["type"] + "\n") + "data: " + json.dumps(item) + "\n\n"
            if i == (0 if is_openai else 2) and "stop-now" in messages:
                try:
                    await asyncio.sleep(20)
                finally:
                    LOG.append({"disconnected": True})
        if is_openai:
            yield "data: [DONE]\n\n"

    return StreamingResponse(chunks(), media_type="text/event-stream")


@asynccontextmanager
async def lifespan(app):
    async with await asyncio.start_unix_server(worker, os.environ["FIXTURE_SOCKET"]):
        os.chmod(os.environ["FIXTURE_SOCKET"], 0o666)
        yield


routes = [Route("/v1/chat/completions", model, methods=["POST"]), Route("/v1/messages", model, methods=["POST"]),
          Route("/mcp", mcp, methods=["GET", "POST"]), Route("/log", lambda request: JSONResponse(LOG))]
if __name__ == "__main__":
    uvicorn.run(Starlette(routes=routes, lifespan=lifespan), host="0.0.0.0", port=8080, access_log=False)
