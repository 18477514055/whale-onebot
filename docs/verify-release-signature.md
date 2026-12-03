# 验证 Release 资产的 Sigstore 签名

本项目每个 Release 的真实产物都会附带一个 `<文件名>.cosign.bundle`，由 GitHub Actions 在发布时用 **Sigstore keyless** 签名产出。

**keyless 的含义**：签名身份来自 GitHub Actions 的 OIDC token，**项目方不保管任何签名私钥**，因此不存在"密钥丢失"或"私钥泄露"的问题。签名记录同时写入公开的 Rekor 透明日志。

---

## 你需要装什么

只需要 `cosign`（Sigstore 官方 CLI）：

```bash
# macOS
brew install cosign

# Windows（scoop）
scoop install cosign

# Linux
curl -sSLO https://github.com/sigstore/cosign/releases/latest/download/cosign-linux-amd64
chmod +x cosign-linux-amd64 && sudo mv cosign-linux-amd64 /usr/local/bin/cosign
```

---

## 怎么验证

以 `whale-onebot-1.2.32.apk` 为例：

```bash
cosign verify-blob \
  --bundle whale-onebot-1.2.32.apk.cosign.bundle \
  --certificate-identity-regexp '^https://github\.com/18477514055/whale-onebot/' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  whale-onebot-1.2.32.apk
```

看到下面这行就说明**通过**：

```
Verified OK
```

### 参数在说啥

| 参数 | 含义 |
|---|---|
| `--bundle` | 签名包（内含签名值、证书链、签名时间戳） |
| `--certificate-identity-regexp` | **签名者必须是谁** —— 这里限定为本仓库的工作流身份，防止别人用自己仓库的 Actions 签一个同名文件来冒充 |
| `--certificate-oidc-issuer` | 身份必须由 GitHub Actions 签发，防止伪造 OIDC |

**这两个参数都不能省**，否则验证通过只代表「某个 Sigstore 用户签过它」，不代表「是我们签的」。

---

## 失败了意味着什么

| 现象 | 含义 | 该怎么办 |
|---|---|---|
| `Error: verifying blob: ... no matching signatures` | 签名与文件不匹配 | **文件被改过或下错了**，不要用 |
| `Error: ... certificate identity ... does not match` | 签名者不是本仓库 | **可能被冒充**，不要用 |
| `Error: ... bundle not found` | 没下载 `.cosign.bundle` | 回 Release 页把 bundle 一起下下来 |
| 其他网络类错误 | Rekor / Sigstore 服务不可达 | 重试；不影响文件本身 |

---

## 这三层信任各自管什么

| 机制 | 防什么 | 谁维护 |
|---|---|---|
| **GitHub 账号权限** | 谁能往 Release 传东西 | GitHub |
| **`SHA256SUMS`** | 下载过程是否损坏、文件是否被替换 | 项目方 |
| **Sigstore `.cosign.bundle`**（本页） | **这个文件是否真的从这个仓库的这次构建产出** | 公开透明日志，项目方无法伪造 |
| **`channel.json` RSA-3072 签名** | 更新渠道指针是否被伪造 | 项目方自建信任根（公钥烧在 APK 里） |

> Sigstore 这一层解决的是「**第三方可独立验证**」—— 你不需要事先信任我们，也能自己确认这个文件确实出自这个仓库的 CI。

---

## 为什么不用 CA 代码签名证书

Android 安装/升级只校验「同一包名的签名必须一致」，**不校验 CA 证书链**。因此 CA 签发的 Android 代码签名证书对 sideload 分发**没有任何技术收益**。

真正能解决「签名密钥丢失」的只有 Google Play App Signing（Google 托管密钥），但前提是上架 Play。

⇒ 本项目选择：APK 用本地自签名（对 Android 完全有效），**发布链的第三方可验证性交给 Sigstore keyless**（无密钥可丢）。
