"""Short-lived draft metadata and controls shared by Vercel instances."""

import asyncio
import json
import os
from contextlib import asynccontextmanager, suppress
from hashlib import sha256

import httpx
from fastapi import HTTPException


REGISTRATION_SECONDS = 180
POLL_SECONDS = 1

# Every transition checks the key inside Redis. In particular, a progress
# update racing with cancellation (DEL) must never recreate the operation.
_REGISTER = """
redis.call('HSET', KEYS[1], 'control', 'registered', 'status', '{"ready":false}')
return redis.call('EXPIRE', KEYS[1], ARGV[1])
"""
_CLAIM = """
if redis.call('HGET', KEYS[1], 'control') ~= 'registered' then return 0 end
redis.call('HSET', KEYS[1], 'control', 'running')
return redis.call('EXPIRE', KEYS[1], 900)
"""
_PUBLISH = """
local control = redis.call('HGET', KEYS[1], 'control')
if control == 'running' then
    redis.call('HSET', KEYS[1], 'status', ARGV[1], 'ready', ARGV[2])
end
return control
"""
_FINISH = """
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HGET', KEYS[1], 'ready') ~= '1' then return -1 end
redis.call('HSET', KEYS[1], 'control', 'finish')
return 1
"""


def draft_status_data(search):
    status = {"ready": bool(search and search.ready.is_set())}
    if search and (priority := search.priority):
        status.update(priority=priority, has_requests=search.has_requests)
    return status


async def draft_store():
    for prefix in ("UPSTASH_REDIS_REST", "KV_REST_API"):
        url = os.getenv(f"{prefix}_URL")
        token = os.getenv(f"{prefix}_TOKEN")
        if url and token and url.startswith("https://"):
            async with httpx.AsyncClient(headers={"Authorization": f"Bearer {token}"}, timeout=3) as client:
                yield RedisDrafts(client, url)
            return
        if url or token:
            raise HTTPException(503, "Draft storage configuration is incomplete.")
    if os.getenv("VERCEL_ENV") in ("preview", "production"):
        raise HTTPException(503, "Connect Redis to this deployment before generating drafts.")
    yield None


class RedisDrafts:
    def __init__(self, client, url):
        self.client = client
        self.url = url

    async def command(self, *args):
        try:
            response = await self.client.post(self.url, json=args)
            response.raise_for_status()
            return response.json()["result"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            raise HTTPException(503, "Draft storage is temporarily unavailable. Please retry.") from None

    @staticmethod
    def key(token):
        return "draft:" + sha256(token.encode()).hexdigest()

    async def register(self, token):
        await self.command("EVAL", _REGISTER, 1, self.key(token), REGISTRATION_SECONDS)

    async def claim(self, token):
        return await self.command("EVAL", _CLAIM, 1, self.key(token))

    async def status(self, token):
        data = await self.command("HGET", self.key(token), "status")
        return json.loads(data) if data else None

    async def finish(self, token):
        return await self.command("EVAL", _FINISH, 1, self.key(token))

    async def remove(self, token):
        return await self.command("DEL", self.key(token))

    async def _sync(self, token, search, cancel):
        key = self.key(token)
        previous = None
        while not cancel.is_set():
            status = draft_status_data(search)
            try:
                if status != previous:
                    control = await self.command("EVAL", _PUBLISH, 1, key, json.dumps(status), int(status["ready"]))
                    previous = status
                else:
                    control = await self.command("HGET", key, "control")
                if not control:
                    cancel.set()
                elif control == "finish":
                    search.finish.set()
            except HTTPException:
                pass  # Retry on the next tick without interrupting a valid solve.
            await asyncio.sleep(POLL_SECONDS)

    @asynccontextmanager
    async def track(self, token, search, cancel):
        task = asyncio.create_task(self._sync(token, search, cancel))
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            # DEL is also the final cancellation check for a result that beat
            # the next poll. Only the first of cancel and completion succeeds.
            if not await self.remove(token):
                cancel.set()
