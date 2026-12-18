/**
 * FFmpeg / ffprobe 可执行文件定位（总方案 §10.5 配额与成本、§15.1 M7 视频处理）。
 *
 * 背景：视频处理有三条调用链（缩略图、预览缓存、视频合成），
 * 之前各自读取 `process.env.FFMPEG_PATH || 'ffmpeg'`，其中视频合成甚至不读环境变量，
 * 部署方无法用同一个环境变量切换 FFmpeg 位置。本模块是唯一的定位入口：
 *
 * - `resolveFfmpegExecutable()`：读 `FFMPEG_PATH`，为空回落 `ffmpeg`；
 * - `resolveFfprobeExecutable()`：读 `FFPROBE_PATH`，为空回落 `ffprobe`
 *   （与既有 `utils/mediaControl.ts` 的 `probeMedia` 保持一致）；
 * - `resolveMediaToolPaths()`：一次取全两个路径，供调用点统一使用。
 *
 * 约定：
 * - 只做路径解析，不做存在性探测：FFmpeg 是否可用由调用点的执行错误负责，
 *   在这里探测会把「没装 FFmpeg」和「路径写错」混成同一种失败；
 * - 环境变量按需读取（不在模块加载时固化），运维改环境变量后无需重启即可生效；
 * - 空字符串与纯空白视为未设置，回落到默认命令名。
 */

/** FFmpeg 可执行文件：优先 `FFMPEG_PATH`，否则回落 `ffmpeg`。 */
export function resolveFfmpegExecutable(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.FFMPEG_PATH?.trim();
    return configured ? configured : 'ffmpeg';
}

/** ffprobe 可执行文件：优先 `FFPROBE_PATH`，否则回落 `ffprobe`。 */
export function resolveFfprobeExecutable(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.FFPROBE_PATH?.trim();
    return configured ? configured : 'ffprobe';
}

/** 一次取全媒体工具路径，避免调用点各自拼装环境变量。 */
export function resolveMediaToolPaths(env: NodeJS.ProcessEnv = process.env): { ffmpeg: string; ffprobe: string } {
    return { ffmpeg: resolveFfmpegExecutable(env), ffprobe: resolveFfprobeExecutable(env) };
}
