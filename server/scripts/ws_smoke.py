"""WebSocket 冒烟：连 A/B 两条连接，A 发 launch，断言 B 收到、A 未收到自己、双方都收到 hello。

运行时服务需已在 ws://127.0.0.1:8000/ws/sky 监听；通过环境变量 WS_URL 可覆盖。
"""

import asyncio
import json
import os
import sys

import websockets

URL = os.environ.get("WS_URL", "ws://127.0.0.1:8000/ws/sky")


async def main() -> int:
    async with websockets.connect(URL) as a, websockets.connect(URL) as b:
        hello_a = json.loads(await asyncio.wait_for(a.recv(), 3))
        hello_b = json.loads(await asyncio.wait_for(b.recv(), 3))
        assert hello_a["type"] == "hello" and hello_b["type"] == "hello", (hello_a, hello_b)
        assert hello_b["clients"] == 2, hello_b

        payload = {"type": "launch", "planeId": "x"}
        await a.send(json.dumps(payload))

        got_b = json.loads(await asyncio.wait_for(b.recv(), 3))
        assert got_b == payload, got_b
        try:
            await asyncio.wait_for(a.recv(), 1.5)
            raise AssertionError("A 收到了自己发出的广播（不应收到）")
        except asyncio.TimeoutError:
            pass

        print("hello_a =", hello_a)
        print("hello_b =", hello_b)
        print("B_received =", got_b)
        print("A_received_own = False")
        print("WS_SMOKE: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
