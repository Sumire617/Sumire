// 生成客户端配置：vless 链接 + FlClash / mihomo 完整配置
// 用法: node gen.mjs [host]
import { writeFileSync, mkdirSync } from "node:fs";

const HOST = process.argv[2] || "cf.1667312433.xyz";
const UUID = "3b5bd8fa-da4c-41e4-ae05-ca60df1d6b59";
const PATH = "/ws";
const NAME = "自建-CF-Worker";

const vless =
  `vless://${UUID}@${HOST}:443` +
  `?encryption=none&security=tls&sni=${HOST}&fp=chrome&alpn=http%2F1.1` +
  `&type=ws&host=${HOST}&path=${encodeURIComponent(PATH)}` +
  `#${encodeURIComponent(NAME)}`;

const profile = `proxies:
  - name: "${NAME}"
    type: vless
    server: ${HOST}
    port: 443
    uuid: ${UUID}
    udp: false
    tls: true
    servername: ${HOST}
    client-fingerprint: chrome
    alpn: ["http/1.1"]
    network: ws
    ws-opts:
      path: "${PATH}"
      headers:
        Host: "${HOST}"

proxy-groups:
  - name: "节点选择"
    type: select
    proxies: ["${NAME}", "DIRECT"]

rules:
  - "GEOIP,CN,DIRECT"
  - "MATCH,节点选择"

dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  fake-ip-filter: ["*.lan", "*.local", "${HOST}"]
  default-nameserver: ["223.5.5.5"]
  nameserver: ["223.5.5.5", "119.29.29.29"]
  proxy-server-nameserver: ["223.5.5.5", "119.29.29.29"]
`;

mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
writeFileSync(new URL("./out/vless.txt", import.meta.url), vless + "\n", "utf8");
writeFileSync(new URL("./out/flclash.yaml", import.meta.url), profile, "utf8");

console.log("host:", HOST);
console.log("vless:", vless);
