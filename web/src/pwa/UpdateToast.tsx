/** Body of the "Update available" toast shown when a new build is installed and waiting. */
export function UpdateToast({ onReload, onLater }: { onReload: () => void; onLater: () => void }) {
  return (
    <div data-testid="pwa-update-toast" className="flex items-center gap-3">
      <span className="text-sm font-semibold">Update available</span>
      <button
        type="button"
        data-testid="pwa-update-reload"
        onClick={onReload}
        className="rounded-lg border-2 border-pg-navy bg-pg-yellow px-3 py-1 text-sm font-bold text-[#1A2B4A]"
      >
        Reload
      </button>
      <button
        type="button"
        data-testid="pwa-update-later"
        onClick={onLater}
        className="rounded text-sm font-semibold text-pg-text-secondary underline underline-offset-2"
      >
        Later
      </button>
    </div>
  );
}
