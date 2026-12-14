# cf-proxy — Cloudflare Worker 版 VLESS 节点

客户端 → `wss://cf.1667312433.xyz/ws` → Cloudflare 边缘 → 目标站。不用 VPS，零流量费，只花域名年费。

## 参数

| 项 | 值 |
| --- | --- |
| 节点域名 | `cf.1667312433.xyz`（AAAA `100::`，橙云） |
| 传输 | VLESS + WebSocket + TLS，443 |
| UUID | `3b5bd8fa-da4c-41e4-ae05-ca60df1d6b59` |
| WS 路径 | `/ws`（任意路径都能用） |
| Worker | `cf-worker-vless`，路由 `cf.1667312433.xyz/*` |
| Zone | `1667312433.xyz`（免费版，Active） |
| 域名 NS | `carioca` + `ed`.ns.cloudflare.com（在西部数码改） |

## 文件

```
wrangler.toml        部署配置（UUID 在 [vars]）
src/worker.js        VLESS 解析 + cloudflare:sockets 双向转发 + 伪装页
gen.mjs              生成 out/vless.txt 与 out/flclash.yaml
out/vless.txt        分享链接
out/flclash.yaml     完整客户端配置（分组 + 规则 + DNS）
test_vless_tls.py    连通性自检
README.md
```

## 部署

```powershell
cd G:\Sumire\cf-proxy
npx wrangler deploy
```

换 UUID：改 `wrangler.toml` 的 `[vars] UUID` → `npx wrangler deploy` → `node gen.mjs`。

## 客户端

- FlClash / mihomo：导入 `out/flclash.yaml`（整份），或粘贴 `out/vless.txt` 的链接
- v2rayN / v2rayNG / Shadowrocket：导入 `out/vless.txt`

**重要**：从分享链接导入时 FlClash 只生成 `proxies`，没有 `proxy-groups` 和 `rules`，规则为空会全部直连（表现为「节点能用但 Google 打不开」）。用 `out/flclash.yaml` 这份完整配置，或手动补：

```yaml
proxy-groups:
  - { name: "节点选择", type: select, proxies: ["自建-CF-Worker", "DIRECT"] }
rules:
  - "GEOIP,CN,DIRECT"
  - "MATCH,节点选择"
```

## 自检

```powershell
python .\test_vless_tls.py cf.1667312433.xyz www.google.com none 104.21.62.124
```

期望：`outer TLS ok` → `101 Switching Protocols` → `vless resp header: 0000` → `HTTP/1.1 204`。
（`none` 是本地绑定地址占位；`104.21.62.124` 是该域名的 CF 入口 IP，可用 `nslookup cf.1667312433.xyz 223.5.5.5` 现查。）

## 性能现实

| 指标 | 实测 |
| --- | --- |
| 到 CF 边缘 RTT | 207 ms |
| 外层 TLS | 0.68–0.98 s |
| 内层 TLS（到 google） | 0.23 s |
| 首字节 | 1.34 s |
| 页面 30 个资源 | 约 7 s 首屏 |

双层 TLS + 无连接复用，这是架构上限。查资料够用，不适合视频和大流量；要快就上 VPS + Xray Reality。

## 踩过的坑

1. **NS 少一个字母**：西部数码填了 `d.ns.cloudflare.com`，正确是 `ed.ns.cloudflare.com`，Zone 卡 pending 两天。以 whois 注册局记录为准，别信公共 DNS。
2. **Zone 激活后证书未签**：TLS 报 `SEC_E_ILLEGAL_MESSAGE`，等约 4 分钟自动签发。
3. **CF 出口连某些目标会立刻 EOF**：`example.com:80` 就是这样，换目标即正常，不是节点故障。
4. **FlClash 导入只给节点不给规则**：见上文「客户端」。
5. **UDP 必须关**：Worker 只支持 TCP，`udp: true` / `xudp: true` 会让 mihomo 反复走死路，增加延迟。

## 排错

| 现象 | 排查 |
| --- | --- |
| 域名打不开 | `nslookup cf.1667312433.xyz 223.5.5.5` 应返回 `104.21.x` / `172.67.x`；返回 `100::` 说明 Zone 没 Active |
| 握手超时 | `npx wrangler deployments list`；路由是否为 `cf.1667312433.xyz/*` |
| 能连不能上网 | UUID、`path`、`Host`、`sni` 四处是否一致 |
| 部分站不通 | CF 出口到该站被拒（如 x.com），换机场 |
| 每天用满 | 免费版 10 万请求/天 |
