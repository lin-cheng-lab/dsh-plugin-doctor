/**
 * dsh-plugin-doctor —— DSH 插件体检工具
 *
 * 注册 `plugin_doctor` 工具：安装任何插件之前先体检——
 *  1. 仓库/包可访问性（404 直接拦下）
 *  2. bundle 声明（是否是可安装的 DSH profile bundle）
 *  3. peerDependencies 与本地 DSH 版本（cordis / dsh-tools / dsh-workflow 等）兼容性
 *     —— 重点拦截 rc 版本不匹配导致的启动崩溃
 *  4. 构建产物入口（main 指向的 lib 是否已提交）
 *
 * 输入：GitHub 仓库 URL、owner/repo、或 npm 包名。
 * 输出：verdict（ok / warn / danger）+ 逐项体检明细 + 安装建议。
 *
 * 零运行时依赖：semver 匹配为内置纯函数实现；网络走 ctx.web；本机版本走 ctx.fs。
 */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "dsh-plugin-doctor";
export declare const inject: string[];
export declare function apply(ctx: Context): void;
