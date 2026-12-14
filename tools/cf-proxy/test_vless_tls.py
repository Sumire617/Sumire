# -*- coding: utf-8 -*-
"""端到端验证：VLESS over WS 隧道里跑一层真实 TLS（到 www.gstatic.com:443）。
证明 443 出站 + 二进制透传都正常。
"""
import socket
import ssl
import time
import os
import struct
import sys
import uuid as uuidlib

CF_HOST = sys.argv[1] if len(sys.argv) > 1 else "cf.1667312433.xyz"
CF_PORT = 443
BIND_IP = sys.argv[3] if len(sys.argv) > 3 else None
if BIND_IP in ("", "-", "none", "None"): BIND_IP = None
CONNECT_IP = sys.argv[4] if len(sys.argv) > 4 else CF_HOST
PATH = "/ws"
UUID = "3b5bd8fa-da4c-41e4-ae05-ca60df1d6b59"

TARGET_HOST = sys.argv[2] if len(sys.argv) > 2 else "www.gstatic.com"
TARGET_PORT = 443


def ws_frame(payload, opcode=0x2):
    mask = os.urandom(4)
    header = bytes([0x80 | opcode])
    n = len(payload)
    if n < 126:
        header += bytes([0x80 | n])
    elif n < 65536:
        header += bytes([0x80 | 126]) + struct.pack(">H", n)
    else:
        header += bytes([0x80 | 127]) + struct.pack(">Q", n)
    return header + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(payload))


def read_exact(sock, n):
    buf = b""
    while len(buf) < n:
        c = sock.recv(n - len(buf))
        if not c:
            raise ConnectionError("eof")
        buf += c
    return buf


def read_frame(sock):
    h = read_exact(sock, 2)
    opcode = h[0] & 0x0F
    ln = h[1] & 0x7F
    if ln == 126:
        ln = struct.unpack(">H", read_exact(sock, 2))[0]
    elif ln == 127:
        ln = struct.unpack(">Q", read_exact(sock, 8))[0]
    mask = read_exact(sock, 4) if h[1] & 0x80 else b""
    data = read_exact(sock, ln)
    if mask:
        data = bytes(c ^ mask[i % 4] for i, c in enumerate(data))
    return opcode, data


def vless_header(uuid_str, host, port):
    u = uuidlib.UUID(uuid_str).bytes
    return bytes([0]) + u + bytes([0]) + bytes([1]) + struct.pack(">H", port) + bytes([2]) + bytes([len(host)]) + host.encode()


def main():
    T0 = time.time()
    def mark(msg):
        print(f'    [t={time.time()-T0:5.2f}s] {msg}')
    ctx = ssl.create_default_context()
    raw = socket.create_connection((CONNECT_IP, CF_PORT), timeout=15, source_address=(BIND_IP, 0) if BIND_IP else None)
    ws = ctx.wrap_socket(raw, server_hostname=CF_HOST)
    mark("outer TLS done")

    key = os.urandom(16).hex()
    ws.sendall(
        (
            f"GET {PATH} HTTP/1.1\r\nHost: {CF_HOST}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
            f"User-Agent: Mozilla/5.0\r\n\r\n"
        ).encode()
    )
    resp = b""
    while b"\r\n\r\n" not in resp:
        resp += ws.recv(4096)
    mark("ws upgraded")
    # 去掉 101 响应后可能夹杂的 WS 帧（通常没有）
    rest = resp.split(b"\r\n\r\n", 1)[1]
    if rest:
        print("    (extra bytes after 101:", len(rest), ")")

    ws.sendall(ws_frame(vless_header(UUID, TARGET_HOST, TARGET_PORT)))
    mark("vless header sent")

    inbio = ssl.MemoryBIO()
    outbio = ssl.MemoryBIO()
    tls = ctx.wrap_bio(inbio, outbio, server_hostname=TARGET_HOST)

    pending = b""
    first = True

    def flush_out():
        nonlocal first
        data = outbio.read()
        if data:
            ws.sendall(ws_frame(data))

    def pump():
        nonlocal pending, first
        while True:
            try:
                opcode, data = read_frame(ws)
            except Exception as e:
                raise ConnectionError(f"frame read fail: {e}")
            if opcode == 0x8:
                raise ConnectionError("server closed: " + repr(data[:80]))
            if first:
                if len(data) < 2:
                    raise ConnectionError("short vless resp")
                vless_resp, data = data[:2], data[2:]
                print("[4] vless resp header:", vless_resp.hex())
                first = False
            if data:
                inbio.write(data)
                return

    # TLS 握手
    for _ in range(20):
        try:
            tls.do_handshake()
            break
        except ssl.SSLWantReadError:
            flush_out()
            pump()
        except ssl.SSLWantWriteError:
            flush_out()
    else:
        raise RuntimeError("handshake loop exhausted")
    mark("inner TLS handshake ok")
    flush_out()

    req = f"GET /generate_204 HTTP/1.1\r\nHost: {TARGET_HOST}\r\nUser-Agent: curl/8.0\r\nConnection: close\r\n\r\n"
    tls.write(req.encode())
    flush_out()

    got = b""
    for _ in range(30):
        try:
            chunk = tls.read(4096)
            if chunk:
                got += chunk
        except ssl.SSLWantReadError:
            pass
        except ssl.SSLZeroReturnError:
            break
        flush_out()
        if got:
            break
        try:
            pump()
        except ConnectionError as e:
            print("[!]", e)
            break
    mark("got response")
    print(got[:400].decode("utf-8", "replace"))


if __name__ == "__main__":
    main()




