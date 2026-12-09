export type SfxLauncherDependencies = {
  readHealth: () => Promise<unknown | null>;
  startDetachedServer: () => Promise<void>;
  openBrowser: () => void;
  waitMs: (milliseconds: number) => Promise<void>;
};

export type SfxLauncherOptions = {
  isCurrentHealth: (value: unknown) => boolean;
  maxWaitMs?: number;
  pollMs?: number;
};

export type SfxLauncherResult = { reused: boolean; started: boolean };

export async function ensureSfxService(
  dependencies: SfxLauncherDependencies,
  options: SfxLauncherOptions
): Promise<SfxLauncherResult> {
  const maxWaitMs = Math.max(1, options.maxWaitMs ?? 30_000);
  const pollMs = Math.max(1, options.pollMs ?? 250);
  const current = await dependencies.readHealth();

  if (options.isCurrentHealth(current)) {
    dependencies.openBrowser();
    return { reused: true, started: false };
  }

  await dependencies.startDetachedServer();
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() <= deadline) {
    if (options.isCurrentHealth(await dependencies.readHealth())) {
      dependencies.openBrowser();
      return { reused: false, started: true };
    }
    await dependencies.waitMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  throw new Error("本地服务在等待窗口内没有通过健康检查；后台会继续尝试恢复，请查看 .output/web-service 中的状态和日志。");
}
