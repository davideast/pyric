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
