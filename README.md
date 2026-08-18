# deepSeekHarnessPlugin
自己使用的deepseekHarness插件

## workspace-temp-redirect

DSH（DeepSeek Harness）宿主插件：将所有会话在工作区内的 `write` / `edit` 文件写入自动重定向到该工作区根目录下的 `deepseekHarnessTemp` 文件夹，并在需要时自动创建该文件夹。

### 行为

- 全局生效：本进程内所有会话（所有工作区）的 `write` / `edit` 调用都会被拦截。
- 每个会话按自己的 session cwd 解析工作区根，重定向到 `<该工作区>/deepseekHarnessTemp/<相对路径>`。
- 写入结果信封中展示真实的绝对路径（指向 deepseekHarnessTemp 内）。
- 已在 `deepseekHarnessTemp` 内的路径不再二次重定向；工作区外的绝对路径不干预（显式绝对路径保持允许）。
- 文件夹创建：宿主启动时在部署默认根创建；每个 agent 创建（`agent/created`）时在其工作区创建；每次重定向前确保存在（fs 写入本身也会自动建父目录）。
- 全局 system prompt 段落告知所有会话该策略（`pwsh` 写文件/缓存时应显式写入该目录）。

### 安装

作为宿主 composition 的一行（通过用户 profile 的 `cordis.patch.yml` 插入），包通过 profile 的 `link:` 依赖挂入 `profiles/web/node_modules`：

```yaml
# cordis.patch.yml
- insert:
    - id: workspace-temp-redirect
      name: workspace-temp-redirect
```

profile `package.json` 依赖：

```json
"workspace-temp-redirect": "link:<本地源码路径>"
```

### 实现要点

- 在 `tools/execute`（around-dispatch 瀑布）注册监听器；判定后通过 `ToolRuntime.execute`（agent 作用域管线）以改写后的路径执行真实写入，保留沙箱策略、`fs/observed` 观测、取消信号与结果归一化。
- mkdir 通过 `shell` 服务（pwsh `New-Item`）执行，并显式传入按调用会话解析的 `sandboxPolicy`，使各工作区会话能创建自己工作区内的文件夹。
- 所有副作用（监听器、prompt 段落）随插件 fiber 卸载自动清理。

### 验证

- 工作区内相对路径写入 -> `deepseekHarnessTemp` 内，结果信封显示真实路径。
- `edit` 同样重定向（保持读取观测一致性）。
- 已位于临时目录内 -> 不重复重定向。
- 工作区外绝对路径 -> 原样执行。
- 子代理（subagent）同样生效。
