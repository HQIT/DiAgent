"""会话存储 — 维护多轮对话上下文

默认内存存储，可选 Redis 持久化。
"""

import asyncio
import time
from collections import OrderedDict
from weakref import WeakValueDictionary

from fastapi import HTTPException, Request

from ..schemas.openai_types import ChatMessage


class _Record(dict):
    """Uncommitted first turns keep a weakly indexed record alive until they finish."""


class SessionStore:
    """内存会话存储，带 TTL 和 LRU 淘汰"""

    def __init__(self, ttl: int = 86400, max_sessions: int = 200, max_messages: int = 50, *, owner=None):
        self._owner = owner
        self._ttl = ttl
        self._max_sessions = max_sessions
        self._max_messages = max_messages
        self._sessions: OrderedDict[str, dict] = OrderedDict()
        self._lock = asyncio.Lock()
        self._pending = WeakValueDictionary()

    async def get_messages(self, session_id: str) -> list[ChatMessage]:
        history, _ = await self.begin_turn(session_id)
        return history

    async def begin_turn(self, session_id: str):
        async with self._lock:
            self._evict()
            now = time.time()
            entry = self._sessions.get(session_id)
            if entry is None:
                entry = self._pending.get(session_id)
                if entry is None or now - entry["last_access"] > self._ttl:
                    entry = self._pending[session_id] = _Record(messages=[], created=now, last_access=now)
            else:
                entry["last_access"] = now
                self._sessions.move_to_end(session_id)
            return list(entry["messages"]), entry

    async def append_messages(self, session_id: str, messages: list[ChatMessage], *, binding=None) -> None:
        async with self._lock:
            self._evict()
            if self._owner is not None and getattr(self._owner, "session_store", None) is not self:
                return
            current = self._sessions.get(session_id) or self._pending.get(session_id)
            if binding is not None and (binding is not current or time.time() - binding["last_access"] > self._ttl):
                return
            if session_id not in self._sessions:
                self._sessions[session_id] = self._pending.pop(session_id, None) or {
                    "messages": [],
                    "created": time.time(),
                    "last_access": time.time(),
                }
            entry = self._sessions[session_id]
            entry["messages"].extend(messages)
            if len(entry["messages"]) > self._max_messages:
                entry["messages"] = entry["messages"][-self._max_messages:]
            entry["last_access"] = time.time()
            self._sessions.move_to_end(session_id)
            self._evict()

    async def delete_session(self, session_id: str) -> bool:
        async with self._lock:
            return (self._sessions.pop(session_id, None) or self._pending.pop(session_id, None)) is not None

    async def close(self):
        async with self._lock:
            self._sessions.clear()
            self._pending.clear()

    async def list_sessions(self) -> list[dict]:
        async with self._lock:
            now = time.time()
            result = []
            for sid, entry in self._sessions.items():
                if now - entry["last_access"] <= self._ttl:
                    result.append({
                        "session_id": sid,
                        "message_count": len(entry["messages"]),
                        "created": entry["created"],
                        "last_access": entry["last_access"],
                    })
            return result

    def _evict(self) -> None:
        now = time.time()
        while self._sessions:
            sid, entry = next(iter(self._sessions.items()))
            if now - entry["last_access"] > self._ttl:
                self._sessions.pop(sid)
            else:
                break
        while len(self._sessions) > self._max_sessions:
            self._sessions.popitem(last=False)


def get_session_store(request: Request) -> SessionStore:
    store = getattr(request.app.state, "session_store", None)
    if not isinstance(store, SessionStore) or store._owner is not request.app.state:
        raise HTTPException(status_code=503, detail="Manual session history unavailable")
    return store
