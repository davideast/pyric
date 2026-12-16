/**
 * Mutation and export action handlers for the Pyric Studio Crashlytics surface
 * (clear, collection toggle, unsent send/delete, retention cap, and JSON export).
 */
import { useCallback, useRef, useState, type RefObject } from 'react';
import { useToast } from '@pyric/ui/primitives';
import type { ClientDb } from '@pyric/cli/serve/worker';
import {
  clearCrashlyticsApp,
  crashlyticsExportFilename,
  deleteCrashlyticsUnsentReports,
  downloadCrashlyticsJson,
  exportCrashlyticsPayload,
  exportLiveCrashlyticsPayload,
  sendCrashlyticsUnsentReports,
  setCrashlyticsCollectionEnabled,
  setCrashlyticsRetention,
  type CrashlyticsClearScope,
  type CrashlyticsExportPayload,
  type CrashlyticsInspectData,
} from './crashlytics-client.js';
import { formatClearSummary, pluralCount } from './crashlytics-model.js';
import type { CrashlyticsSeverityFilter, CrashlyticsSubView } from './CrashlyticsChrome.js';

export function useCrashlyticsActions(options: {
  readonly db: ClientDb | null;
  readonly readOnly?: boolean;
  readonly activeAppId: string | undefined;
  readonly detail: CrashlyticsInspectData | null;
  readonly severity: CrashlyticsSeverityFilter;
  readonly searchQuery: string;
  readonly mountedRef: RefObject<boolean>;
  readonly refresh: () => Promise<void>;
  readonly setSubView: (view: CrashlyticsSubView) => void;
  readonly clearExpanded: () => void;
}) {
  const {
    db,
    readOnly = false,
    activeAppId,
    detail,
    severity,
    searchQuery,
    mountedRef,
    refresh,
    setSubView,
    clearExpanded,
  } = options;
  const { toast } = useToast();

  const [clearOpen, setClearOpen] = useState(false);
  const [clearScope, setClearScope] = useState<CrashlyticsClearScope>('all');
  const [clearing, setClearing] = useState(false);
  const [togglingCollection, setTogglingCollection] = useState(false);
  const [sendingUnsent, setSendingUnsent] = useState(false);
  const [deleteUnsentOpen, setDeleteUnsentOpen] = useState(false);
  const [deletingUnsent, setDeletingUnsent] = useState(false);
  const [updatingRetention, setUpdatingRetention] = useState(false);
  const [exporting, setExporting] = useState(false);
  const lastExportRef = useRef(0);

  const resetDialogs = useCallback(() => {
    setClearOpen(false);
    setDeleteUnsentOpen(false);
  }, []);

  const handleConfirmClear = useCallback(async () => {
    if (readOnly || db === null || !activeAppId || clearing) return;
    setClearing(true);
    try {
      const result = await clearCrashlyticsApp(db, {
        appId: activeAppId,
        scope: clearScope,
      });
      setClearOpen(false);
      clearExpanded();
      toast({
        title: 'Crashlytics state cleared',
        body: formatClearSummary(result, clearScope),
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not clear Crashlytics state', body: msg, kind: 'error' });
    } finally {
      if (mountedRef.current) setClearing(false);
    }
  }, [activeAppId, clearExpanded, clearScope, clearing, db, mountedRef, refresh, toast]);

  const handleToggleCollection = useCallback(async () => {
    if (readOnly || db === null || !activeAppId || !detail || togglingCollection) return;
    const nextEnabled = detail.collectionEnabled === false;
    setTogglingCollection(true);
    try {
      const result = await setCrashlyticsCollectionEnabled(db, {
        appId: activeAppId,
        enabled: nextEnabled,
      });
      toast({
        title: result.enabled ? 'Collection enabled' : 'Collection disabled',
        body: result.enabled
          ? `New errors for ${activeAppId} will record directly into Reports.`
          : `New errors for ${activeAppId} will queue in Unsent until sent or deleted.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not update collection setting', body: msg, kind: 'error' });
    } finally {
      if (mountedRef.current) setTogglingCollection(false);
    }
  }, [activeAppId, db, detail, mountedRef, refresh, toast, togglingCollection]);

  const handleSendUnsent = useCallback(async () => {
    if (readOnly || db === null || !activeAppId || sendingUnsent || deletingUnsent) return;
    setSendingUnsent(true);
    try {
      const result = await sendCrashlyticsUnsentReports(db, { appId: activeAppId });
      setSubView('reports');
      toast({
        title: 'Unsent reports sent',
        body:
          result.sentCount === 0
            ? 'No unsent reports were queued.'
            : `Moved ${pluralCount(result.sentCount, 'unsent report', 'unsent reports')} into Reports.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not send unsent reports', body: msg, kind: 'error' });
    } finally {
      if (mountedRef.current) setSendingUnsent(false);
    }
  }, [activeAppId, db, deletingUnsent, mountedRef, refresh, sendingUnsent, setSubView, toast]);

  const handleConfirmDeleteUnsent = useCallback(async () => {
    if (readOnly || db === null || !activeAppId || deletingUnsent || sendingUnsent) return;
    setDeletingUnsent(true);
    try {
      const result = await deleteCrashlyticsUnsentReports(db, { appId: activeAppId });
      setDeleteUnsentOpen(false);
      toast({
        title: 'Unsent reports deleted',
        body:
          result.deletedCount === 0
            ? 'No unsent reports were queued.'
            : `Dropped ${pluralCount(result.deletedCount, 'unsent report', 'unsent reports')}.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not delete unsent reports', body: msg, kind: 'error' });
    } finally {
      if (mountedRef.current) setDeletingUnsent(false);
    }
  }, [activeAppId, db, deletingUnsent, mountedRef, refresh, sendingUnsent, toast]);

  const handleSetRetention = useCallback(
    async (cap: number) => {
      if (readOnly || db === null || updatingRetention) return;
      setUpdatingRetention(true);
      try {
        const result = await setCrashlyticsRetention(db, {
          reportsCap: cap,
          logsCap: cap,
        });
        toast({
          title: 'Retention cap updated',
          body: `Retaining up to ${result.reportsCap} reports and ${result.logsCap} logs per app.`,
          kind: 'success',
        });
        await refresh();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast({ title: 'Could not update retention cap', body: msg, kind: 'error' });
      } finally {
        if (mountedRef.current) setUpdatingRetention(false);
      }
    },
    [db, mountedRef, refresh, toast, updatingRetention],
  );

  const handleExportApp = useCallback(async () => {
    if (!activeAppId || exporting) return;
    lastExportRef.current += 1;
    setExporting(true);
    try {
      const exportParams = {
        appId: activeAppId,
        fatalOnly: severity === 'fatal' ? true : undefined,
        query: searchQuery.trim().length > 0 ? searchQuery.trim() : undefined,
      };
      const payload: CrashlyticsExportPayload =
        db === null
          ? await exportLiveCrashlyticsPayload(exportParams)
          : await exportCrashlyticsPayload(db, exportParams);
      const filename = crashlyticsExportFilename(activeAppId);
      downloadCrashlyticsJson(filename, payload);
      toast({
        title: 'Exported Crashlytics JSON',
        body: `Downloaded ${filename}.`,
        kind: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not export Crashlytics JSON', body: msg, kind: 'error' });
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  }, [activeAppId, db, exporting, mountedRef, searchQuery, severity, toast]);

  const handleExportReport = useCallback(
    async (reportId: string) => {
      if (!activeAppId || exporting) return;
      setExporting(true);
      try {
        const exportParams = { appId: activeAppId, reportId };
        const payload: CrashlyticsExportPayload =
          db === null
            ? await exportLiveCrashlyticsPayload(exportParams)
            : await exportCrashlyticsPayload(db, exportParams);
        const filename = crashlyticsExportFilename(reportId);
        downloadCrashlyticsJson(filename, payload);
        toast({
          title: 'Exported crash report',
          body: `Downloaded ${filename}.`,
          kind: 'success',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast({ title: 'Could not export crash report', body: msg, kind: 'error' });
      } finally {
        if (mountedRef.current) setExporting(false);
      }
    },
    [activeAppId, db, exporting, mountedRef, toast],
  );

  return {
    resetDialogs,
    clearOpen,
    setClearOpen,
    clearScope,
    setClearScope,
    clearing,
    handleConfirmClear,
    togglingCollection,
    handleToggleCollection,
    sendingUnsent,
    handleSendUnsent,
    deleteUnsentOpen,
    setDeleteUnsentOpen,
    deletingUnsent,
    handleConfirmDeleteUnsent,
    updatingRetention,
    handleSetRetention,
    exporting,
    handleExportApp,
    handleExportReport,
  };
}
