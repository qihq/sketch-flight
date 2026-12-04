# 推送到 GitHub（含网络受限环境的绕行方案）

> 适用：本机访问 `github.com` 的 **HTTPS 被干扰**（DNS 解析到非常规 IP / TLS 握手被中断），
> 但存在一台「能正常访问 GitHub」的中转机（例如家里的 NAS / 一台云主机）。
>
> **先判定，再选方案** —— 不要一上来就挂代理。

---

## 1. 先判定：是哪种不通？

```bash
# ① DNS 是否正常（github.com 应为 140.82.x.x 等官方段）
nslookup github.com
# ② TCP 443 是否可连
curl -sI -m 10 https://github.com/            # 000 = 失败
# ③ 换官方 IP 直连（绕开 DNS，看是否只是 DNS 污染）
curl -sI -m 10 --resolve github.com:443:140.82.112.4 https://github.com/
# ④ SSH 通道是否可用（GitHub 的 SSH 通常不受 HTTPS 干扰影响）
ssh -T -o ConnectTimeout=8 git@github.com     # 期望：Hi <user>! You've successfully authenticated...
```

判定表：

| 现象 | 结论 | 用哪个方案 |
|---|---|---|
| ① 正常、② 200 | 没被干扰 | 直接 `git push`（方案 A 的 SSH 或 HTTPS 都行） |
| ① 正常、③ 200、②失败 | 只是 DNS 污染 | 换 DNS / 或走 SSH（方案 A） |
| ② 失败、③ 也失败、④ 能到服务器（报 `Permission denied (publickey)`） | HTTPS 被 SNI/TLS 层阻断，**SSH 通道可用** | **方案 A（加公钥走 SSH）** 或 方案 B（SSH 隧道） |
| ④ 超时 / 连接失败 | SSH 也被封 | 方案 B（需一台能访问 GitHub 的中转机） |

> 关键：`Permission denied (publickey)` **说明 TCP/TLS/SSH 握手其实都成功了**，只是本地公钥没加到 GitHub 账号。
> 这种情况最简单——加个公钥就好了，不需要任何代理。

---

## 2. 方案 A（推荐）：走 SSH 通道

SSH 与 HTTPS 是两个独立通道，HTTPS 被阻断时 SSH 往往仍然可用。

### 2.1 一次性配置

```bash
# 1) 生成密钥（若已有可跳过；已有公钥在 ~/.ssh/id_ed25519.pub）
ssh-keygen -t ed25519 -C "your-machine"

# 2) 复制公钥内容
cat ~/.ssh/id_ed25519.pub

# 3) 浏览器打开 https://github.com/settings/ssh/new
#    Title 随填，Key 粘贴上一步整行 → Add SSH key

# 4) 验证（应显示 Hi <username>!）
ssh -T git@github.com
```

> 若 `ssh -T git@github.com` 的 **22 端口**不通但 HTTPS 端口通，可改用 443：
> ```
> ssh -T -p 443 git@ssh.github.com
> # 并在 ~/.ssh/config 加：
> # Host github.com
> #   HostName ssh.github.com
> #   Port 443
> #   User git
> ```

### 2.2 切换远端并推送

```bash
git remote set-url origin git@github.com:<user>/<repo>.git
git push -u origin main
```

---

## 3. 方案 B：SSH 动态转发（本机 → 中转机 → GitHub）

当 SSH 到 GitHub 也不可用，或临时不想改账号设置时，用一台**能访问 GitHub 的中转机**做 SOCKS5 跳板。

本仓库自带脚本：[`tools/github-tunnel.py`](../tools/github-tunnel.py)（仅依赖 `paramiko`）。

```bash
# 0) 依赖
pip install paramiko

# 1) 终端 A：起隧道（密码用环境变量传，不要写进命令行）
SSH_PASSWORD='<中转机密码>' \
python tools/github-tunnel.py --host <中转机IP> --user <用户名> --port 9999

# 2) 终端 B：验证隧道
curl -sI --socks5-hostname 127.0.0.1:9999 https://api.github.com/     # 期望 200

# 3) 终端 B：让 git 走隧道（-c 只对本次命令生效，不改全局配置）
git -c http.proxy=socks5h://127.0.0.1:9999 push -u origin main
```

原理：

```
本机 git ──(SOCKS5 127.0.0.1:9999)──▶ SSH 加密通道 ──▶ 中转机 ──(HTTPS/TLS)──▶ github.com
        └──────────── TLS 端到端，中转机看不到明文 ────────────┘
```

要点：

* 脚本只监听 `127.0.0.1`，不会暴露到局域网。
* 密码只经环境变量传入，不落盘、不出现在 `ps` 的命令行里。
* 隧道是纯 TCP 转发，**TLS 仍是端到端加密**。
* 用完记得 `Ctrl-C` 停掉；`git -c ...` 方式不会污染仓库配置。

---

## 4. 方案 C：在「中转机」上直接推送（不推荐）

如果中转机上有 `git`，可以把仓库打成 bundle 传过去推送：

```bash
# 本机
git bundle create /tmp/repo.bundle --all
scp /tmp/repo.bundle <user>@<jump-host>:/tmp/
# 中转机
git clone /tmp/repo.bundle /tmp/repo && cd /tmp/repo
git remote set-url origin https://github.com/<user>/<repo>.git
git push -u origin main
```

缺点：中转机需要 `git`（部分 NAS 的 DSM 不预装，且包管理器不一定可用）；
推送凭据要额外处理。**能走方案 A 就不要用这个。**

---

## 5. 推送后的校验（建议每次都做）

```bash
# ① 远端引用与本地一致？
git ls-remote --heads origin
git log --oneline -1

# ② 私有仓库带 token 才能看（匿名访问会 404，这是正常的）
curl -s -H "Authorization: Bearer $TOKEN" \
     https://api.github.com/repos/<user>/<repo> | head -20

# ③ 文件数 / 是否误传了不该传的目录
curl -s -H "Authorization: Bearer $TOKEN" \
     "https://api.github.com/repos/<user>/<repo>/git/trees/main?recursive=1" \
  | grep -o '"path": *"[^"]*"' | head -20
```

---

## 6. 常见故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `schannel: failed to receive handshake, SSL/TLS connection failed` | HTTPS 被 TLS 层干扰 | 换方案 A / B |
| `TLS connect error: error:0A000126:SSL routines::unexpected eof while reading` | 同上（openssl 后端报错） | 同上 |
| `Permission denied (publickey)` | SSH 通了但公钥没加到账号 | 见 §2.1 |
| `remote: Repository not found` / API `404` | 私有仓库匿名访问本就 404；或 token 无 `repo` 权限 | 带 token 请求；确认 token scope |
| `POST /user/keys` 返回 `404` | 该 token 没有 `write:public_key` 权限 | 不能用 token 代加公钥，需在网页手动添加 |
| 提交信息开头出现 `﻿`（BOM） | 用 `Out-File -Encoding utf8` 生成了带 BOM 的文件 | 用 `UTF8Encoding($false)` 或 `WriteAllText(..., new UTF8Encoding(false))` 重写后再 `commit --amend` |
| 推送后本地与远端分叉 | 用了 `--amend` / `force` | 单人仓库可 `push -f`；多人仓库先 `pull --rebase` |

---

## 7. 安全清单

- [ ] 密码/Token 只用环境变量或凭据管理器传入，**不写进命令行参数、不写进 `.git/config`**
- [ ] 不要用 `https://<token>@github.com/...` 这种 URL 形式配置 remote（token 会留在配置文件里）
- [ ] 隧道脚本只绑 `127.0.0.1`
- [ ] 临时浏览器登录/授权完成后，检查 `git remote -v` 里没有凭据
- [ ] 推送前跑一次敏感信息扫描（见下）

```bash
# 提交前的敏感信息自检（示例：按需扩充关键词）
git grep --cached -n -E "password|secret|token|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY" || echo "CLEAN"
```
