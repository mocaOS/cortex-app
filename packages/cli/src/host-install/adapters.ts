/** Host installer adapter descriptors (used by tooling and smoke discovery). */
import {
  installHarness,
  uninstallHarness,
  type HarnessInstallOptions,
  type HarnessInstallReport,
  type InstallTarget,
} from "../installer.ts";

export interface HostInstallerAdapter {
  harness: InstallTarget | "codex";
  prepareInstall: (options?: HarnessInstallOptions) => HarnessInstallReport[];
  prepareUninstall: (options?: HarnessInstallOptions) => HarnessInstallReport[];
}

function makeAdapter(harness: HostInstallerAdapter["harness"]): HostInstallerAdapter {
  return {
    harness,
    prepareInstall: (options: HarnessInstallOptions = {}) =>
      installHarness(harness as InstallTarget, options),
    prepareUninstall: (options: HarnessInstallOptions = {}) =>
      uninstallHarness(harness as InstallTarget, options),
  };
}

export const claudeCodeAdapter = makeAdapter("claude-code");
export const opencodeAdapter = makeAdapter("opencode");
export const openclawAdapter = makeAdapter("openclaw");
export const piAdapter = makeAdapter("pi");
export const hermesAdapter = makeAdapter("hermes");
export const codexAdapter = makeAdapter("codex");
export const HOST_INSTALLER_ADAPTERS: readonly HostInstallerAdapter[] = [
  claudeCodeAdapter,
  opencodeAdapter,
  openclawAdapter,
  piAdapter,
  hermesAdapter,
  codexAdapter,
];
