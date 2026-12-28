import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from httpx import ASGITransport, AsyncClient, HTTPStatusError

from app.main import create_app, lifespan
from app.schemas.openai_types import ChatCompletionResponse, ChatMessage, Choice
from app.session.store import SessionStore

PATH = "/v1/sessions/id"


class HistoryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.app, self.other = create_app(), create_app()
        self.a = await self.client(self.app)
        self.b = await self.client(self.other)
        provider = self.enterContext(patch("app.api.routes.chat.get_agent_service"))
        provider.return_value.chat = AsyncMock(side_effect=self.answer)
        self.enterContext(patch("app.main.get_mcp_client"))

    async def client(self, app):
        return await self.enterAsyncContext(AsyncClient(transport=ASGITransport(app=app), base_url="http://test"))

    async def answer(self, request):
        async def chunks():
            self.started.set()
            await self.finish.wait()
            yield 'data: {"choices":[{"delta":{"content":"stream"}}]}\n\n'
            yield 'data: [DONE]\n\n'

        if request.stream:
            return chunks()
        msg = ChatMessage(role="assistant", content=",".join(m.content for m in request.messages))
        return ChatCompletionResponse(model="test", choices=[Choice(message=msg)])

    async def send(self, client, text, stream=False, sid="id"):
        body = dict(model="test", session_id=sid, messages=[dict(role="user", content=text)], stream=stream)
        return (await client.post("/v1/chat/completions", json=body)).raise_for_status()

    async def delayed(self):
        self.started, self.finish = asyncio.Event(), asyncio.Event()
        task = asyncio.create_task(self.send(self.a, "late", True))
        await asyncio.wait_for(self.started.wait(), 3)
        return task

    async def history(self, client):
        return [m["content"] for m in (await client.get(PATH)).json()["messages"]]

    async def test_isolated(self):
        async with lifespan(self.app), lifespan(self.other):
            task = await self.delayed()
            await self.send(self.b, "B")
            self.finish.set()
            await task
            self.assertEqual(await self.history(self.a), ["late", "stream"])
            self.assertEqual((await self.b.get("/v1/sessions")).json()["sessions"][0]["message_count"], 2)
            await self.a.delete(PATH)
            self.assertEqual((await self.a.get(PATH)).status_code, 404)
            self.assertEqual(await self.history(self.b), ["B", "B"])

    async def test_delete_and_recreate(self):
        async with lifespan(self.app):
            for first in (True, False):
                task = await self.delayed()
                self.assertEqual((await self.a.delete(PATH)).status_code, 200)
                await self.send(self.a, str(first))
                self.finish.set()
                await task
                self.assertEqual(await self.history(self.a), [str(first)] * 2)

    async def test_restart(self):
        async with lifespan(self.app):
            old = self.app.state.session_store
            task = await self.delayed()
        self.assertEqual((await self.a.get(PATH)).status_code, 503)
        async with lifespan(self.app):
            await self.send(self.a, "one", sid=None)
            self.finish.set()
            await task
            self.assertEqual((await self.a.get("/v1/sessions")).json()["sessions"], [])
            self.assertEqual(await old.list_sessions(), [])

    async def test_replaced_store(self):
        async with lifespan(self.app):
            old = self.app.state.session_store
            task = await self.delayed()
            self.app.state.session_store = SessionStore()
            self.finish.set()
            await task
            self.assertEqual(await old.list_sessions(), [])

    async def test_foreign_store(self):
        async with lifespan(self.app), lifespan(self.other):
            await self.send(self.b, "B")
            for wrong in (self.other.state.session_store, SessionStore()):
                self.app.state.session_store = wrong
                self.assertEqual((await self.a.get("/v1/sessions")).status_code, 503)
                self.assertEqual((await self.a.get(PATH)).status_code, 503)
                self.assertEqual((await self.a.delete(PATH)).status_code, 503)
                with self.assertRaisesRegex(HTTPStatusError, "503"):
                    await self.send(self.a, "A")
            self.assertEqual(await self.history(self.b), ["B", "B"])

    async def test_limits(self):
        store = SessionStore(ttl=10, max_sessions=1, max_messages=1)
        await store.append_messages("A", ["old", "recent"])
        history, turn = await store.begin_turn("A")
        self.assertEqual(history, ["recent"])
        await store.append_messages("B", ["other"])
        await store.append_messages("A", ["late"], binding=turn)
        self.assertEqual(await store.get_messages("A"), [])
        _, turn = await store.begin_turn("B")
        with patch("app.session.store.time.time", return_value=10**10):
            await store.append_messages("B", ["expired"], binding=turn)
            self.assertEqual(await store.get_messages("B"), [])
