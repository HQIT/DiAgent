"""Executed inside the fixture container. Only the isolated Docker network is needed."""
import json
import sys
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def call(host, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = Request(f"http://{host}:8000{path}", data, {"Content-Type": "application/json"})
    return urlopen(request, timeout=35)


def run(name, messages):
    return dict(threadId="thread", runId=name, messages=messages, tools=[], context=[], state={}, forwardedProps={})


def logs():
    with urlopen("http://127.0.0.1:8080/log", timeout=5) as response:
        return json.load(response)


def user(name):
    return dict(id=name, role="user", content=name)


def main(host, mode):
    for _ in range(90):
        try:
            with call(host, "/health") as health:
                assert json.load(health) == {"status": "ok"}
                break
        except URLError:
            time.sleep(.2)
    else:
        raise AssertionError("health timeout")
    path = "/v1/runs"
    first = user("check sample-1")
    body = run(mode, [first])
    if mode == "history":
        history = Path("/tmp") / host.removesuffix("-next")
        body["messages"] = json.loads(history.read_text()) + [user("next question")]
    if mode in ("stop-now", "provider-error"):
        body["messages"] = [user(mode)]
    if mode == "reject":
        before = len(logs())
        for field in ("tools", "model", "provider", "apiKey", "forwardedProps", "state", "tool_gateway"):
            try:
                call(host, path, body | {field: [{"id": "unauthorized"}]})
            except HTTPError as exc:
                assert exc.code == 400 and json.load(exc) == {"error": "invalid_request"}
            else:
                raise AssertionError(field)
        assert len(logs()) == before
        print(json.dumps({"http": 400, "error": "invalid_request"}), flush=True)
        return
    events, wire = [], []
    before = len(logs())
    started = time.monotonic()
    with call(host, path, body) as reply:
        assert reply.headers.get_content_type() == "text/event-stream"
        for line in reply:
            wire.append(line.decode())
            if line.startswith(b"data:"):
                events.append(json.loads(line[5:]))
                if mode == "stop-now" and events[-1]["type"] == "TEXT_MESSAGE_CONTENT":
                    # Keep this request open while a separate turn completes on the same instance.
                    other = run("parallel", [user("second conversation")])
                    other["threadId"] = "separate"
                    with call(host, path, other) as concurrent:
                        response = concurrent.read()
                        assert b"RUN_FINISHED" in response and b"parallel" in response
                        assert b"stop-now" not in response
                    break
    assert "load_skill" not in str(events) and "Skill marker" not in str(events)
    assert "Skill marker" not in str(body)
    kinds = [event["type"] for event in events]
    print(json.dumps(dict(body=body, sse="".join(wire))), flush=True)
    assert kinds[0] == "RUN_STARTED" and events[0]["runId"] == mode
    if mode == "stop-now":
        assert time.monotonic() - started < 15
        start = time.monotonic()
        while not any(item.get("disconnected") for item in logs()[before:]):
            assert time.monotonic() - start < 6
            time.sleep(.15)
        assert "RUN_FINISHED" not in kinds
    elif mode == "provider-error":
        assert kinds[-1] == "RUN_ERROR" and "RUN_FINISHED" not in kinds
        assert "upstream-private-detail" not in str(events)
    else:
        assert kinds[-1] == "RUN_FINISHED" and "RUN_ERROR" not in kinds
        assert kinds.count("TEXT_MESSAGE_CONTENT") >= 2
        assert "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT") == "Checked sample-1."
        if mode == "tools":
            assert "TOOL_CALL_RESULT" in kinds
            history = [first]
            for event in events:
                if event["type"] == "TOOL_CALL_START":
                    fn = dict(name=event["toolCallName"], arguments="")
                    call_id = event["toolCallId"]
                    history.append(dict(id="message-" + call_id, role="assistant",
                                        toolCalls=[dict(id=call_id, type="function", function=fn)]))
                elif event["type"] == "TOOL_CALL_ARGS":
                    fn["arguments"] += event["delta"]
                elif event["type"] == "TOOL_CALL_RESULT":
                    history.append(dict(id=event["messageId"], role="tool", toolCallId=event["toolCallId"],
                                        content=event["content"]))
            answer = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
            history.append(dict(id="answer", role="assistant", content=answer))
            (Path("/tmp") / host).write_text(json.dumps(history))
        if mode == "history":
            followups = [e["request"] for e in logs()[before:] if "request" in e]
            assert len(followups) == 1 and "TOOL_CALL_START" not in kinds
            last = followups[0]
            assert all(t in str(last["messages"]) for t in ("sample-1: OK", "Checked sample-1.", "next question"))


if __name__ == "__main__":
    if sys.argv[1] == "log":
        print(json.dumps(logs()))
    else:
        main(*sys.argv[1:])
