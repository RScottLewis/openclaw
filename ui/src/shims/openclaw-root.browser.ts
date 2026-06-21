export function resolveOpenClawPackageRootSync(): string {
  // Control UI runs in the browser; there is no local filesystem root.
  // Any code path that needs the package root should be gated to server-side.
  throw new Error("resolveOpenClawPackageRootSync is not available in the Control UI (browser).");
}

export async function resolveOpenClawPackageRoot(): Promise<string> {
  throw new Error("resolveOpenClawPackageRoot is not available in the Control UI (browser).");
}
