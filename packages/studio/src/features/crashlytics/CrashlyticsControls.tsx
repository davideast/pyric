/**
 * Interactive unsent-queue action bar and delete confirmation dialog for the
 * Pyric Studio Crashlytics surface.
 */
import { ConfirmDialog } from '@pyric/ui/primitives';
import { pluralCount } from './crashlytics-model.js';

export function CrashlyticsUnsentBar({
  unsentCount,
  sending,
  deleting,
  onSend,
  onRequestDelete,
}: {
  readonly unsentCount: number;
  readonly sending: boolean;
  readonly deleting: boolean;
  readonly onSend: () => void;
  readonly onRequestDelete: () => void;
}) {
  const busy = sending || deleting;
  return (
    <div
      className="crashlytics__unsent-bar"
      data-pyric-ui="crashlytics-unsent-controls"
    >
      <p className="crashlytics__unsent-copy">
        {pluralCount(unsentCount, 'unsent report', 'unsent reports')} queued locally. Send to move
        them into Reports, or delete to drop them.
      </p>
      <div className="crashlytics__unsent-actions">
        <button
          type="button"
          className="studio-button"
          data-crashlytics-control="send-unsent"
          disabled={busy}
          onClick={onSend}
        >
          {sending ? 'Sending...' : 'Send unsent'}
        </button>
        <button
          type="button"
          className="studio-button"
          data-crashlytics-control="delete-unsent"
          disabled={busy}
          onClick={onRequestDelete}
        >
          {deleting ? 'Deleting...' : 'Delete unsent...'}
        </button>
      </div>
    </div>
  );
}

export function CrashlyticsDeleteUnsentDialog({
  open,
  deleting,
  appId,
  unsentCount,
  onOpenChange,
  onConfirm,
}: {
  readonly open: boolean;
  readonly deleting: boolean;
  readonly appId: string;
  readonly unsentCount: number;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!deleting) onOpenChange(next);
      }}
      title="Delete unsent reports?"
      destructive
      confirmLabel={deleting ? 'Deleting...' : 'Delete unsent'}
      cancelLabel="Cancel"
      onConfirm={onConfirm}
      body={
        <div className="crashlytics__confirm-body">
          <p>
            Drop{' '}
            <strong>{pluralCount(unsentCount, 'unsent report', 'unsent reports')}</strong> queued
            for app <code className="mono">{appId}</code> without sending them.
          </p>
          <p className="crashlytics__confirm-impact">
            Already-sent reports, logs, custom keys, and collection settings are unaffected.
          </p>
        </div>
      }
    />
  );
}

export function CrashlyticsPaginationBar({
  loadedCount,
  totalCount,
  nounSingular,
  nounPlural,
  filtered,
  loading,
  onLoadOlder,
}: {
  readonly loadedCount: number;
  readonly totalCount: number;
  readonly nounSingular: string;
  readonly nounPlural: string;
  readonly filtered: boolean;
  readonly loading: boolean;
  readonly onLoadOlder: () => void;
}) {
  const remaining = Math.max(0, totalCount - loadedCount);
  const qualifier = filtered ? ' matching' : '';
  return (
    <div className="crashlytics__pagination" data-pyric-ui="crashlytics-pagination">
      <span className="crashlytics__pagination-copy">
        Showing <strong className="crashlytics__num">{loadedCount}</strong> of{' '}
        <strong className="crashlytics__num">{totalCount}</strong>
        {qualifier} {totalCount === 1 ? nounSingular : nounPlural}
        {remaining > 0 ? ` (${remaining} older available)` : ''}
      </span>
      <button
        type="button"
        className="studio-button"
        data-crashlytics-control="load-older"
        disabled={loading}
        onClick={onLoadOlder}
      >
        {loading ? 'Loading...' : 'Load older'}
      </button>
    </div>
  );
}
