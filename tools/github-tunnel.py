#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SOCKS5 over SSH —— 让本机的 HTTP(S) 流量经由一台能访问目标的远程主机中转。

适用场景：本机到某站点（例如 github.com）的 HTTPS 被网络干扰（DNS 污染 / TLS 握手被重置），
但本机 SSH 可以登录一台中转机，且该中转机能正常访问目标站点。

用法
----
    # 1) 安装依赖（仅需 paramiko）
    pip install paramiko

    # 2) 启动隧道（密码从环境变量读，不落盘、不出现在命令行参数里）
    SSH_PASSWORD='<ssh-password>' python tools/github-tunnel.py \
        --host <JUMP_HOST> --user <JUMP_USER> [--port 9999]

    # 3) 另开一个终端，让 git / curl 走隧道
    git -c http.proxy=socks5h://127.0.0.1:9999 push
    curl --socks5-hostname 127.0.0.1:9999 https://api.github.com/

安全
----
* 只监听 ``127.0.0.1``，不对局域网暴露。
* 密码仅通过环境变量 ``SSH_PASSWORD``（或 ``NAS_PW``）传入，不写入文件、不进 argv。
* 隧道是纯 TCP 转发，TLS 仍是端到端（本机 ↔ 目标站点），中转机看不到明文内容。

依赖：python>=3.8, paramiko
"""

from __future__ import annotations

import argparse
import os
import select
import socket
import struct
import sys
import threading

try:
    import paramiko
except ImportError:  # pragma: no cover
    sys.exit("缺少依赖 paramiko：pip install paramiko")


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("peer closed")
        buf += chunk
    return buf


class Tunnel:
    """SSH 连接 + 本地 SOCKS5 服务。"""

    def __init__(self, host: str, user: str, password: str, port: int = 22,
                 listen: str = "127.0.0.1", listen_port: int = 9999) -> None:
        self.host = host
        self.user = user
        self.password = password
        self.port = port
        self.listen = listen
        self.listen_port = listen_port
        self.transport = paramiko.Transport((host, port))

    # -- 生命周期 ---------------------------------------------------------
    def connect(self) -> None:
        self.transport.connect(username=self.user, password=self.password)
        print(f"[tunnel] SSH up: {self.user}@{self.host}:{self.port}", flush=True)

    def close(self) -> None:
        try:
            self.transport.close()
        except Exception:
            pass

    # -- 单连接转发 -------------------------------------------------------
    def _handle(self, client: socket.socket) -> None:
        chan = None
        try:
            client.settimeout(30)
            ver, nmethods = _recv_exact(client, 2)
            if ver != 5:
                return
            _recv_exact(client, nmethods)
            client.sendall(b"\x05\x00")  # 无需认证
            _ver, cmd, _rsv, atyp = _recv_exact(client, 4)
            if cmd != 1:  # 仅支持 CONNECT
                client.sendall(b"\x05\x07\x00\x01" + b"\x00" * 6)
                return
            if atyp == 1:
                host = socket.inet_ntoa(_recv_exact(client, 4))
            elif atyp == 3:
                host = _recv_exact(client, _recv_exact(client, 1)[0]).decode("idna")
            elif atyp == 4:
                host = socket.inet_ntop(socket.AF_INET6, _recv_exact(client, 16))
            else:
                client.sendall(b"\x05\x08\x00\x01" + b"\x00" * 6)
                return
            port = struct.unpack("!H", _recv_exact(client, 2))[0]

            chan = self.transport.open_channel(
                "direct-tcpip", (host, port), client.getpeername(), timeout=20
            )
            client.sendall(b"\x05\x00\x00\x01" + b"\x00" * 6)
            client.settimeout(None)
            chan.settimeout(None)

            while True:
                readable, _, _ = select.select([client, chan], [], [], 300)
                if not readable:
                    continue
                if client in readable:
                    data = client.recv(65536)
                    if not data:
                        break
                    chan.sendall(data)
                if chan in readable:
                    data = chan.recv(65536)
                    if not data:
                        break
                    client.sendall(data)
        except Exception as exc:  # 单连接异常不影响服务
            print(f"[tunnel] connection error: {type(exc).__name__}: {exc}", flush=True)
        finally:
            try:
                if chan is not None:
                    chan.close()
            except Exception:
                pass
            try:
                client.close()
            except Exception:
                pass

    # -- 主循环 -----------------------------------------------------------
    def serve_forever(self) -> None:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((self.listen, self.listen_port))
        server.listen(64)
        print(f"[tunnel] SOCKS5 listening on {self.listen}:{self.listen_port}", flush=True)
        try:
            while True:
                client, _addr = server.accept()
                threading.Thread(target=self._handle, args=(client,), daemon=True).start()
        finally:
            server.close()


def main() -> int:
    ap = argparse.ArgumentParser(description="SOCKS5 over SSH tunnel")
    ap.add_argument("--host", required=True, help="中转主机（SSH 可登录，且能访问目标站点）")
    ap.add_argument("--user", required=True, help="SSH 用户名")
    ap.add_argument("--ssh-port", type=int, default=22, help="SSH 端口，默认 22")
    ap.add_argument("--port", type=int, default=9999, help="本地 SOCKS5 端口，默认 9999")
    ap.add_argument("--bind", default="127.0.0.1", help="本地监听地址，默认仅 127.0.0.1")
    ap.add_argument("--password-env", default="SSH_PASSWORD",
                    help="从哪个环境变量读密码，默认 SSH_PASSWORD")
    args = ap.parse_args()

    password = os.environ.get(args.password_env) or os.environ.get("NAS_PW")
    if not password:
        sys.exit(f"未找到密码：请设置环境变量 {args.password_env}（不要用命令行参数传密码）")

    tunnel = Tunnel(args.host, args.user, password, args.ssh_port, args.bind, args.port)
    tunnel.connect()
    try:
        tunnel.serve_forever()
    except KeyboardInterrupt:
        print("\n[tunnel] bye", flush=True)
    finally:
        tunnel.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
