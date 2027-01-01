# DSH 0.4.1-alpha.1 写接口迁移：`writeText` 第三个参数改为 `FsWriteOptions`

> 取证笔记（2027-01-01）。范围只回答一件事：DSH 0.4.1-alpha.1 下 hashline 插件写文件报
> `set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected`
> 的原因、影响面与迁移要求。不设计业务代码修改。
>
> 取证手段：本机装机包
> `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar`（`Info.plist` 显示
> **0.4.1-alpha.1**）；仓内 `node_modules/@deepseek-ai/dsh-fs`（**0.2.0-rc.2**）与
> `src/infra/fs-bridge.ts`；主会话在 DSH 0.4.1-alpha.1 下对 `write` 工具做了一次临时文件实测。
> 既有笔记 `docs/research/dsh-removal-seam.md` / `dsh-rename-seam.md` 讲的是 0.2.x 的删除、改名接缝，
> 不覆盖 0.4.x 写接口变化，无法回答本次问题。

## 结论（先给）

1. **DSH 0.4.1-alpha.1 把 `FileSystem.writeText` 的第三个参数从可选 `FsWriteIntent` 改成必填 `FsWriteOptions` 对象。** 新签名是 `writeText(target, content, options: FsWriteOptions, signal?, sandboxPolicy?)`，`FsWriteOptions = { createMode: FsCreateMode; expected?: FsWriteIntent }`。
2. **本插件仍按旧契约把裸 `FsWriteIntent`（或 `undefined`）作为第三参数传入。** `src/infra/fs-bridge.ts` 的 `writeWithIntent` 调 `fs.writeText(target, content, intent, signal, sandboxPolicy)`；新宿主校验器 `requireWriteOptions` 看不到整数 `createMode`，抛 `FS_INVALID_ARGUMENT`，错误文案与本票完全一致。
3. **影响所有经 `ctxFsIO.writeText` 写文件的工具。** `write` 已实测复现且未落盘；`edit`、`apply_patch`（new 段与编辑）、`ast_edit`、`undo_last_edit`、`format` 共用同一桥接，代码路径上同样会失败，但未逐一实测。
4. **官方迁移说明在安装包内。** 安装包的 upgrade-guide《writeText and writeBytes require a creation mode》要求：共享工作区文本文件用 `{ createMode: 0o644, expected }`，私有文件用 `0o600`；无条件写省略 `expected`、保留 `createMode`；省略对象或直接传裸 guard 均报 `FS_INVALID_ARGUMENT`。旧版文本写入的请求模式是 `0o644`。
5. **修复面小但不能只改一行调用。** 仓内 devDependencies 的 `@deepseek-ai/dsh-fs` 仍是 0.2.0-rc.2（旧类型声明），类型面/测试假实现需要配合更新；是否同时兼容旧 0.2.x 签名是待决取舍。

## 新宿主契约（0.4.1-alpha.1 安装包）

`FileSystem.writeText` 的类型声明（app.asar 内 `FileSystem` 声明）：

```ts
abstract writeText(
  target: FsTarget,
  content: string,
  options: FsWriteOptions,
  signal?: AbortSignal,
  sandboxPolicy?: SandboxExecutionPolicy,
): Promise<FsWriteOutcome>;
```

`FsWriteOptions` / `FsWriteIntent`（app.asar 内类型文档）：

```ts
export interface FsWriteOptions {
  readonly createMode: FsCreateMode;
  readonly expected?: FsWriteIntent | undefined;
}
export type FsWriteIntent =
  | { kind: 'createIfAbsent' }
  | { kind: 'replaceIfVersion'; version: FsVersion };
```

`util/file-operations` 的 `requireWriteOptions` 校验：`input.expected !== undefined` 直接报错；`options` 必须是对象且包含 `createMode`，只允许 `createMode` / `expected` 两个键；`createMode` 必须是 0–511 的整数；`expected` 只接受 `{ kind: 'createIfAbsent' }` 或 `{ kind: 'replaceIfVersion', version: string }`；否则抛 `FS_INVALID_ARGUMENT`，文案：`cannot write "<display>": set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected`。

内置字段说明补充：`createMode` 只作用于新文件，受 POSIX 宿主 umask 影响；替换已有文件时保留目标原有的读/写/执行位。

安装包内的 upgrade-guide《writeText and writeBytes require a creation mode》原文要点：
1. 第三参数由可选 guard 改为必填 `FsWriteOptions`；插件要为新建文件独立选择权限，传裸 guard 或省略对象都会失败 `FS_INVALID_ARGUMENT`。
2. 迁移写法：共享工作区文件 `{ createMode: 0o644, expected }`，私有文件 `0o600`；无条件写省略 `expected`、保留 `createMode`。
3. 旧版文本写入请求模式为 `0o644`，bytes 为 `0o600`；替换文件保留原有权限位；重新编译并验证陈旧替换仍报 `FS_STALE_VERSION`。

## 本插件旧契约与断链点（0.2.0-rc.2 仓内）

`node_modules/@deepseek-ai/dsh-fs/lib/types/index.d.ts:221`：

```ts
abstract writeText(
  target: FsTarget,
  content: string,
  expected?: FsWriteIntent,
  signal?: AbortSignal,
  sandboxPolicy?: SandboxExecutionPolicy,
): Promise<FsWriteOutcome>;
```

`src/infra/fs-bridge.ts`：
- `writeWithIntent`（约 248–288 行）：先 `fs.resolve`，再 `ctx.waterfall("fs/write-intent", target, exec, () => undefined)` 得到 `intent`，然后在 273–279 行调用 `fs.writeText(target, content, intent, signal, sandboxPolicy)`。
- 新宿主把第三参数当 `FsWriteOptions` 读取。`intent` 无论是 `undefined` 还是 `{ kind: 'createIfAbsent' }` / `{ kind: 'replaceIfVersion', version }`，都没有整数 `createMode`，所以每次写入都在 `requireWriteOptions` 处被拒，错误文案正是本票报错。
- `ctxFsIO`（约 351 行起）在 `src/index.ts:204` 与 `src/index.ts:394` 装配为工具层的 `io`。

## 影响面

所有经 `FileIO.writeText` 的调用最终都进 `writeWithIntent`：
- `write`：`src/tools/tool-write-shadow.ts` → `src/domain/write/create-file.ts`（`io.writeText` 在 60 行，自动格式化二次写也在 75 行）。
- `edit`：`src/domain/edit/edit-engine.ts:1898` 及多文件回滚 1909/1970 行附近。
- `apply_patch`：`src/domain/patch/commit.ts` 的 new 段经 `createFile`；编辑段共用 edit 引擎。
- `ast_edit`：`src/tools/tool-ast-edit.ts` 明确走 `runFileEdits` / edit 引擎，不单独持有文件 I/O。
- `format`：`src/domain/format/manual-format.ts:359`。
- `undo_last_edit`：`src/tools/tool-undo.ts:233`。

实测（主会话，DSH 0.4.1-alpha.1）：调用 `write` 写 `/tmp/dsh-hashline-triage-461.txt`，报 `cannot write "/private/tmp/dsh-hashline-triage-461.txt": set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected`，随后确认文件不存在。其余工具未逐一实测，但它们共用同一 `io.writeText` 路径，预计同样失败。

其他接口核对（仅本单相关）：安装包的新声明中 `resolve` / `processPath` / `stat` / `lstat` / `readText` / `listDir` 与旧版形态一致，`fs/write-intent`、`fs/observed` 事件及 `FsWriteIntent` 类型仍在；本单未做全量 DSH API 兼容审计，只确认 `writeText` 第三参数这一处断链。

## 测试与依赖面

- `package.json` 的 `devDependencies` 仍锁 `@deepseek-ai/dsh-fs: 0.2.0-rc.2`；类型检查按旧签名编译，直接改调用需要同步类型面（升 SDK 线或加本地适配类型），不能只改一行。
- `test/core/fs-bridge.policy.test.ts` 明确断言旧契约（`passes the returned intent to writeText`），`test/support/local-io.ts`、`test/core/issue-273-nul-text-policy.test.ts` 等也有 `writeText` 旧形态引用；grep 约 157 处匹配 / 6 个文件。
- 迁移后旧 0.2.x 宿主是否仍需支持是兼容性取舍：新校验器拒绝多余键，简单拼混合对象不可行；若双支持需能力/版本探测或按 host 版本分支。

## 迁移取舍

- 最小修复路径：`writeWithIntent` 把第三参数改为 `{ createMode: 0o644, expected: intent }`（无 guard 时省略 `expected`），与官方升级指南的共享工作区文本建议及旧版文本请求模式一致；替换已有文件仍保留原权限位。
- 类型面与测试需一起更新（见上）。
- 版本支持取舍：只按 0.4.x 新契约迁移，或同时兼容 0.2.x 旧签名，需维护者决定；本笔记只记录证据，未改任何业务代码。

