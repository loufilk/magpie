# Antseed CLI 0.1.272 私有运行时

本次只更新 Magpie 托管的私有 CLI 依赖。Gateway / Buyer 外部连接的版本由管理员自行管理，不会被插件替换。

| 发布物 | 固定版本 |
| --- | --- |
| Antseed CLI | `0.1.272` |
| Antseed Node | `0.2.199`（传递依赖） |
| Buyer Core / API Adapter | `0.1.60` / `0.1.71`（传递依赖） |
| Router Local / Verifier | `0.1.54` / `0.1.13`（CLI 内置可信清单要求的精确版本） |

- [官方 CLI npm 发布物](https://registry.npmjs.org/@antseed/cli/-/cli-0.1.272.tgz) 的 SHA-256 为 `3f722b914e3d889d27e8089e177edc347c0ec398fde3997c471f7ed4f26c12ce`。安装使用 `runtime/package-lock.json` 中的 SHA-512 完整性值。
- 发布物内未修改的 `dist/plugins/manager.js` SHA-256 为 `b04a0da3437698f922d349b231fb796ab81e71668cc00d7d3f750601984a4ef0`。Magpie 仅在私有副本上允许通过 `MAGPIE_ANTSEED_PLUGIN_DIR` 指定路由器/验证器目录，校验不符就拒绝启动。
- 原生模块必须在目标 Node ABI 下加载成功，且实际 CLI 加载器必须在禁用自动安装的托管环境中成功预载验证器，随后才写入就绪标记。托管进程不主动检查 CLI 更新，版本随 Magpie 插件的锁文件更新。
- 旧的 `0.1.10` 虽可通过原先的原生安装检查，但会被 CLI `0.1.272` 的验证器加载器拒绝。上游 Buyer 在验证为可选时会记录警告并跳过该验证器，要求验证时则启动失败；本次不改变这些验证策略。修复后自动重装旧的私有依赖版本，再验证和更新就绪标记。

## 验证

在隔离 Linux 工作目录内，使用要部署的 Node 22 或 24 LTS 与 npm，运行：

```sh
cd plugins/antseed
npm run check
npm test
env -u NODE_OPTIONS -u NODE_PATH node scripts/verify-native-runtime.mjs
```

最后一项从空临时目录执行 `npm ci`、二进制加载、CLI 版本与隔离校验、真实验证器预载及缺失时的就绪拒绝，再以临时 profile 验证 CLI 的 Key 和管理员凭据命令、三个零价上限的持久化与有效策略回读。模拟 Buyer 只监听本机，且断言这些管理命令不向 Buyer 发请求。npm 安装需要 npm registry 和上游原生预编译发布物的网络访问。脚本不读取原 profile、不启动真实 Buyer、不调用卖家、不完成真实支付。Linux x64 实测 Node `24.22.3`（ABI 137）和 `22.23.5`（ABI 127）；未实测其他架构、宿主操作系统或真实供应商。

## 切换

升级前用旧版停止托管 profile，确认 Gateway 和 Buyer 均已退出且监听端口已释放。不要手工终止来源不明的进程。新版默认将依赖安装到独立的 `runtime-0.1.272`，不清理旧版本的程序目录。已有的 profile 和认证数据不是本次升级迁移的对象：不要删除或重建 `profiles/<name>`。

Docker 镜像应重新构建；若覆盖了 `MAGPIE_ANTSEED_RUNTIME_DIR`，在启用新版本前使用独立的安装目录，避免覆盖另一服务正在使用的程序文件。本次只在新建隔离目录验证，没有验证拿含新会话、用量或账本写入的数据库用旧二进制打开。需要回退时，避免将代码级回退误作数据库回退；不要用旧程序直接启动已由新版写过的配置或账本。
