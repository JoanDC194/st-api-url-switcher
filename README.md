# API 地址切换（api-url-switcher）

一个 SillyTavern 第三方前端扩展：保存主聊天的多个 API 地址，**每个地址可以绑定自己的 API Key，并拉取、保存模型列表**；切换地址和 KEY 时不会改动当前预设。

## 功能

- **魔法棒菜单入口**：魔法棒菜单 →「API 地址切换」
- **保存地址**：点「保存当前地址」收藏当前主聊天接口地址；也可以手动新增、编辑、删除（删除带二次确认）
- **为每个地址绑定 KEY**：
  - 自定义 API（Custom / OpenAI 兼容）的 KEY 按酒馆原有方式存入酒馆密钥管理（`api_key_custom`，带标签），插件只记录密钥 ID，不保存明文
  - 反向代理类 API（OpenAI、Claude、Mistral、Google AI Studio、Vertex AI、DeepSeek、xAI 等）的 KEY 按酒馆原方式写入「Proxy Password」设置
  - 编辑条目时留空 KEY 会保留原有绑定；也可以勾选「清除已绑定的 KEY」
- **一键切换**：点击条目后切换接口地址和绑定的 KEY，并自动重连；不改动当前预设、模型和 API 类型（绑定的 KEY 属于另一种 API 类型时会跳过 KEY 切换并提示）
- **拉取并保存模型列表**：
  - 点击条目上的下载图标，调用酒馆同款的 `/api/backends/chat-completions/status` 接口，并使用该条目对应的地址和 KEY 拉取模型
  - 拉取到的模型 ID 会排序去重后保存在该条目中，重启/刷新后仍然保留，鼠标悬停模型标签可查看列表
  - 支持自定义 API，以及反向代理的 OpenAI、Mistral、Google AI Studio、DeepSeek、xAI；Claude / Vertex AI 在酒馆里本身不提供模型列表接口，会给出提示
- **切预设后自动恢复地址和 KEY**（默认开启，可关闭）：
  - 切换预设后，如果预设覆盖了接口地址或 Proxy Password，会自动改回你选中的地址和绑定的 KEY
  - 如果预设把 API 类型切到支持反向代理的类型，会自动把地址写入对应的反向代理地址栏
- **多端适配**：桌面端居中弹窗；移动端底部抽屉，按钮更大，底部留白适配安全区域
- **数据持久化**：地址列表、绑定的 KEY、模型列表、当前选中项、自动恢复开关保存在酒馆用户设置的 `extension_settings.apiUrlSwitcher` 中

## 安装

1. 下载本仓库（或 Release 压缩包）
2. 确认 `manifest.json`、`index.js`、`style.css` 位于同一个扩展文件夹的根目录
3. 把该文件夹放到以下任一位置：
   - `data/default-user/extensions/api-url-switcher/`（用户扩展，推荐；多用户时放到对应酒馆用户目录）
   - `public/scripts/extensions/third-party/api-url-switcher/`
4. 刷新 SillyTavern 页面
5. 点击顶部魔法棒，菜单最上方会出现「API 地址切换」

## 使用

1. 在当前主聊天里把 API 地址设置成你要保存的地址（例如某个中转地址），需要的话同时填好 API Key
2. 打开魔法棒 →「API 地址切换」→「保存当前地址」或「手动新增」，填名称、地址，可选填写该地址的 API Key，保存
3. 需要拉取模型时，点击条目右侧的下载图标；成功后条目会显示「已保存 N 个模型」
4. 之后点一下任意条目即可切换地址和绑定的 KEY 并自动重连，当前预设保持不变
5. 面板顶部可查看当前 API 类型、当前地址和当前预设；开关「切换预设后，自动恢复我选中的地址」默认开启

## 兼容性

- 目标兼容 SillyTavern **1.15.0** 与 **1.19.x**
- 仅使用酒馆公共上下文接口（`SillyTavern.getContext()`）、酒馆原有的状态检查接口和密钥管理接口，不引用酒馆内部模块路径
- 兼容 1.15.0 的 `#openai_proxy_password` 与 1.19.x 的 `#openai_proxy_access_key`
- 在 SillyTavern 1.15.0 的模拟环境下完成了 59 项离线交互测试，并检查了桌面端与 390px 宽移动端布局；尚未在真实 1.19 实例上实测

## 已知限制

- 只支持主 API 为 **Chat Completion（聊天补全）** 的情况
- 支持修改「自定义（OpenAI 兼容）」的接口地址，以及支持反向代理的 API 类型的反向代理地址
- 对于不支持修改地址的 API 类型（如 OpenRouter），面板会显示提示，不会强行修改设置
- 拉取模型只是把模型列表保存到条目中供查看，不会自动切换当前预设里的模型；模型选择仍由你在酒馆里决定
- 插件不会主动修改任何预设；但如果你在酒馆里手动更新预设时把当前地址保存进了预设，属于酒馆自身预设保存行为

## 开发说明

- 纯前端扩展，无需构建，无需修改酒馆本体
- 文件结构：
  - `manifest.json`：扩展清单
  - `index.js`：界面、KEY 绑定、模型拉取与切换逻辑
  - `style.css`：桌面端与移动端样式
- 修改后刷新页面即可生效

## 许可

MIT License，详见 [LICENSE](./LICENSE)。
