# dsh-session-path-export

会话导出成**一个目录**，并把目录的绝对路径放进剪贴板——接手的人或另一个 agent 拿到路径就能直接读。

替代原先「下载 zip → 解压 → 复制文件地址」三步：点一下，「…」菜单里多出来的那一行就做完了。

## 在哪能点到

同一行出现在两个「…」菜单里，共用一份状态和实现：

| 位置 | 触发目标 | `order` |
|---|---|---|
| 会话头部「…」 | `sessionHeader` | 300（官方「下载 Session 日志」100 之后、「反馈」600 之前） |
| 左侧会话行「…」 | `session` | 470（官方「复制 Session ID」450 之后、「在应用中打开」500 之前） |

菜单是 rc.3 的 `ctx.contextMenus` 注册表，不是 Slot；图标走 `contextMenu.icon` 的键 `session-path-export.folder`。

## 导出出来长什么样

落在 `~/.dsh/exports/<sessionId>/`：

```
session-d1b7995b-.../
├─ transcript.md            官方 Markdown 全文，图片标签已改写成相对链接
└─ media/
   └─ sha256_abc123....png  被引用的图片原字节，按附件 id 命名、同一张只存一份
```

- 文本来自官方 `/api/session.markdown`（不自己造一份 Markdown），所以与「复制会话为 Markdown」完全一致。
- 图片来自 `attachments.readImage`，靠 `[Image: 名字 (宽×高, N bytes)]` 这个官方标签逐条反查替换；对不上的标签原样保留，不会破坏正文。
- 宿主端路由 `POST /api/session.export-file`，body 是 `{ sessionId, markdown }`，回 `{ path, transcript, media, mediaFailures, bytes, pruned, retentionDays, ms }`。
- **3 天后自动清理**：插件启动时扫一次，每次导出成功后顺带扫一次（不用常驻定时器）。只动自己写的目录，`retentionDays` 可配，≤0 关闭。
- 每次导出在 `~/.dsh/exports/.export-log.jsonl` 追加一行（耗时、图片数、失败原因、路径），出问题先看这个文件。

## 剪贴板

导出可能耗时几十秒，点击的“用户激活”窗口早就过期，`navigator.clipboard.writeText` 会抛 `NotAllowedError`。
所以点击瞬间先用 `ClipboardItem` 占住剪贴板槽（它接受一个 Promise），导出完再填内容；失败才回退 `execCommand('copy')`。
复制不到时 toast 会明说「已导出到该路径，但复制未成功」，并把路径显示出来——不会再谎报导出失败。

## 装上

```
dsh plugin install link:C:\Users\mota\Desktop\工程自动化\插件\dsh-session-path-export
```

或手工在 `C:\Users\mota\.dsh\profiles\desktop\package.json` 加：

```json
"dependencies": { "dsh-session-path-export": "link:C:/Users/mota/Desktop/工程自动化/插件/dsh-session-path-export" }
"dsh": { "profile": { "bundles": [ "dsh-session-path-export" ] } }
```

之后重启 DeepSeek Harness（客户端 bundle 启动时加载一次，不重启看不到新菜单行）。

## 结构

```
package.json          包清单：dsh.bundle.patch 指到 src/
README.md             本文件
src/index.js          宿主半：注册 /api/session.export-file，落盘、抓图、清理
src/client.js         浏览器半：两处 contextMenus 注册 + 剪贴板 + toast
src/cordis.patch.yml  insert 一行插件
src/icon.svg          插件图标
src/locale/{en,zh}.json  插件页标题与描述
```

只依赖 DSH 自带的 `connection` / `sessionQuery` / `attachments` 服务，没有第三方依赖。
