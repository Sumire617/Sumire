# -*- coding: utf-8 -*-
"""起一个带 no-cache 头的静态服务器，用来在浏览器里验收页面。

普通 http.server 会缓存 book-data.js，改完数据文件刷新页面看不到变化 —— 验收时很误导。

用法:
    python tools/serve.py [端口]
"""
import http.server
import os
import socketserver
import sys
from http.server import ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8777


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    os.chdir(ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    # 多线程：一个卡住的连接不能堵死整个服务
    with ThreadingHTTPServer(("127.0.0.1", PORT), NoCacheHandler) as httpd:
        print("serving %s at http://127.0.0.1:%d" % (ROOT, PORT))
        httpd.serve_forever()
