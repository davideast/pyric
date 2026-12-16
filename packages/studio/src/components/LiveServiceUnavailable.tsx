/**
 * Status notice rendered when a sandbox-only Studio surface (such as Auth user
 * listing or Crashlytics local telemetry capture) is opened against a live
 * Firebase host.
 */
import type { ReactNode } from 'react';

export type LiveUnavailableServiceView =
  | 'auth'
  | 'crashlytics'
  | 'app-check'
  | 'messaging'
  | 'ai';

export interface LiveServiceUnavailableProps {
  view: LiveUnavailableServiceView;
  /** Connected live Firebase project ID, when known. */
  projectId?: string;
  /** True when the service is explicitly passed through to production. */
  passThrough?: boolean;
}

function resolveCopy({
  view,
  projectId,
  passThrough,
}: LiveServiceUnavailableProps): { badge: string; title: string; copy: ReactNode } {
  if (view === 'crashlytics') {
    const target = projectId ? (
      <>
        {' '}
        for <code className="mono text-ink">{projectId}</code>
      </>
    ) : null;
    if (passThrough) {
      return {
        badge: 'Live mode · Pass-through',
        title: 'Crashlytics is forwarded directly to Firebase',
        copy: (
          <>
            Explicit <code className="mono text-ink">passThrough</code> is active{target}, so{' '}
            <code className="mono text-ink">firebase/crashlytics</code> uses the real Firebase SDK
            and reports are not held in the local sandbox broker. Switch to sandbox mode to capture
            and inspect reports locally.
          </>
        ),
      };
    }
    return {
      badge: 'Live mode · Zero egress',
      title: 'Crashlytics telemetry is silenced locally in Live mode',
      copy: (
        <>
          While observing live traffic{target},{' '}
          <code className="mono text-ink">firebase/crashlytics</code> runs as a zero-egress local
          no-op so development errors are never sent to Google unless you opt in via{' '}
          <code className="mono text-ink">passThrough</code>. Opt into local capture with{' '}
          <code className="mono text-ink">telemetry: &apos;capture&apos;</code> (or{' '}
          <code className="mono text-ink">--telemetry=capture</code>), or run in sandbox mode to
          capture and inspect reports here.
        </>
      ),
    };
  }
  if (view === 'app-check') {
    const target = projectId ? (
      <>
        {' '}
        for <code className="mono text-ink">{projectId}</code>
      </>
    ) : null;
    return {
      badge: 'Live mode · Pass-through',
      title: 'App Check uses the real Firebase SDK in Live mode',
      copy: (
        <>
          Under Live mode{target}, <code className="mono text-ink">firebase/app-check</code> runs
          against your installed Firebase SDK so real attestation tokens reach Firebase instead of
          being minted by the local sandbox. Inspect observed App Check activity in Traffic, or
          switch to sandbox mode to inspect local tokens and consumed limited-use IDs here.
        </>
      ),
    };
  }
  if (view === 'messaging') {
    const target = projectId ? (
      <>
        {' '}
        for <code className="mono text-ink">{projectId}</code>
      </>
    ) : null;
    return {
      badge: 'Live mode · Pass-through',
      title: 'Cloud Messaging uses the real Firebase SDK in Live mode',
      copy: (
        <>
          Under Live mode{target}, <code className="mono text-ink">firebase/messaging</code> runs
          against your installed Firebase SDK so registrations and pushes go through Firebase Cloud
          Messaging instead of the local sandbox broker. Inspect observed Messaging calls in
          Traffic, or switch to sandbox mode to browse local tokens and deliveries here.
        </>
      ),
    };
  }
  if (view === 'ai') {
    const target = projectId ? (
      <>
        {' '}
        for <code className="mono text-ink">{projectId}</code>
      </>
    ) : null;
    return {
      badge: 'Live mode · Read-only',
      title: 'AI Logic local engine controls are unavailable in Live mode',
      copy: (
        <>
          While observing live traffic{target},{' '}
          <code className="mono text-ink">firebase/ai</code> calls Firebase AI Logic directly using
          the Firebase SDK, so no local sandbox broker or scripted queue is active. Inspect observed
          AI requests in Traffic or switch to sandbox mode to view engine status and scripted
          responses here.
        </>
      ),
    };
  }
  return {
    badge: 'Live mode · Read-only',
    title: 'Auth user listing is unavailable in Live mode',
    copy: 'Live mode observes your app’s client SDK traffic without Admin credentials, so it cannot enumerate production Auth users and never mutates local sandbox users implicitly. Inspect observed Auth operations in Traffic.',
  };
}

export function LiveServiceUnavailable(props: LiveServiceUnavailableProps) {
  const { badge, title, copy } = resolveCopy(props);
  return (
    <div
      role="status"
      data-pyric-ui="live-service-unavailable"
      data-live-view={props.view}
      className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-line-2 bg-panel py-16 px-6 text-center"
    >
      <span className="studio-chip">
        <span className="studio-chip__dot" aria-hidden="true" />
        {badge}
      </span>
      <p className="mt-1 font-semibold text-sm text-ink">{title}</p>
      <p className="max-w-lg text-sm leading-relaxed text-ink/75">{copy}</p>
    </div>
  );
}
