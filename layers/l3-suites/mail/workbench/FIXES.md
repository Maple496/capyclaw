# Mail Workbench 修复记录

## 2026-11-26 — himalaya v2.2.1 兼容性修复（两处）

环境：`himalaya v2.2.1`（+imap +smtp），账户 QQ IMAP/SMTP，配置 `%APPDATA%\himalaya\config.toml`。

### 1. `mail_send_draft` 报 clap 参数错误（代码）

现象：

```
error: unexpected argument 'C:\...\dsh-mail-send-XXXX\message.eml' found
Usage: himalaya.exe message send [OPTIONS] [-- <MESSAGE>...]
```

根因：himalaya v2 的 `message send` 把 MESSAGE 定义为 clap `last = true` 的位置参数，
必须写在 `--` 之后，且所有选项必须在它前面。原实现把临时 `.eml` 路径直接追加到 argv 末尾，
被 clap 当成「多余的位置参数」。

修复（`lib/himalaya.mjs` → `async sendRaw({ raw, saveMailbox = 'sent', account = null })`）：

```js
const args = ['message', 'send']
if (saveMailbox) args.push('--save', saveMailbox)
// himalaya v2: MESSAGE 是 last=true 的位置参数，必须置于 -- 之后；选项必须在前
args.push('--json', '--', file)
```

同时补了 `--json`：否则发送成功后 `execJson` 解析空 stdout 会抛 `empty_output` 假失败。

影响面：`sendRaw` 只被 `sendDraft`（工具 `mail_send_draft` 与 HTTP `/api/send-draft`）调用。
`compose` / `reply` / `forward` 走的是 `message compose|reply|forward` 的内联参数形式，不受影响
（这也是此前 `mail_compose send=true` 能正常发信的原因）。

### 2. 删除邮件时报「找不到 trash」（配置）

现象：`Cannot determine the trash mailbox; set 'mailbox.alias.trash' in your config`。

根因：QQ 邮箱的文件夹名是本地化中文/英文别名（`Deleted Messages` 等），himalaya 无法按 role 推断。

修复（`%APPDATA%\himalaya\config.toml`，已先备份 `config.toml.bak-*`）：

```toml
[accounts.qq.mailbox.alias]
inbox = "Inbox"
sent = "Sent Messages"
drafts = "Drafts"
trash = "Deleted Messages"
```

### 验证

- CLI：`message send --save sent --json -- <file>` → `{"message":"Message successfully saved and sent"}`，exit 0；收件箱收到自测邮件。
- 工具层：`mail_delete` 成功（依赖 trash 别名，配置类修复即时生效）。
- 工具层 `mail_send_draft` 在打补丁后仍报同样的 clap 错 → 运行中的进程缓存了旧模块，**代码补丁需重启 DSH（或重载 mail-workbench）后生效**。