import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'functions_exceptions.dart';

class _CancelEntry {
  final Zone zone;
  final void Function() run;

  _CancelEntry(this.zone, this.run);
}

/// Detachable, zone-preserving cancellation token for a `FirebaseFunctions`
/// instance.
///
/// Listeners are removed when individual calls finish so completed calls are not
/// retained for the lifetime of the instance. Notifications run in a microtask
/// so callers doing `await functions.dispose(); await expectLater(call, ...)`
/// attach error listeners before the cancelled `Future` rejects.
class CallableCancellation {
  bool _isCancelled = false;
  final Set<_CancelEntry> _entries = <_CancelEntry>{};

  /// Whether [cancel] has been invoked.
  bool get isCancelled => _isCancelled;

  /// Number of currently attached cancellation listeners.
  int get activeListenerCount => _entries.length;

  /// Registers [listener] to run in the caller's [Zone] on cancellation and
  /// returns a callback that detaches it.
  void Function() listen(void Function() listener) {
    final zone = Zone.current;
    final bound = zone.bindCallbackGuarded(listener);
    if (_isCancelled) {
      var active = true;
      zone.scheduleMicrotask(() {
        if (active) {
          bound();
        }
      });
      return () {
        active = false;
      };
    }
    final entry = _CancelEntry(zone, bound);
    _entries.add(entry);
    return () {
      _entries.remove(entry);
    };
  }

  /// Marks this token cancelled synchronously and schedules attached listeners.
  void cancel() {
    if (_isCancelled) {
      return;
    }
    _isCancelled = true;
    if (_entries.isEmpty) {
      return;
    }
    final snapshot = _entries.toList(growable: false);
    for (final entry in snapshot) {
      entry.zone.scheduleMicrotask(() {
        if (_entries.remove(entry)) {
          entry.run();
        }
      });
    }
  }

  /// Runs [start] and rejects with [disposedFunctionsException] if this token
  /// is cancelled before or while the returned [Future] is pending.
  Future<T> race<T>(Future<T> Function() start) async {
    if (_isCancelled) {
      throw disposedFunctionsException();
    }
    final Future<T> future;
    try {
      future = start();
    } catch (_) {
      if (_isCancelled) {
        throw disposedFunctionsException();
      }
      rethrow;
    }
    if (_isCancelled) {
      future.ignore();
      throw disposedFunctionsException();
    }

    final completer = Completer<T>();
    final detach = listen(() {
      if (!completer.isCompleted) {
        completer.completeError(disposedFunctionsException());
      }
    });

    unawaited(
      future.then(
        (value) {
          if (completer.isCompleted) {
            return;
          }
          if (_isCancelled) {
            completer.completeError(disposedFunctionsException());
            return;
          }
          completer.complete(value);
        },
        onError: (Object error, StackTrace stackTrace) {
          if (completer.isCompleted) {
            return;
          }
          if (_isCancelled) {
            completer.completeError(disposedFunctionsException());
            return;
          }
          completer.completeError(error, stackTrace);
        },
      ),
    );

    try {
      final result = await completer.future;
      if (_isCancelled) {
        throw disposedFunctionsException();
      }
      return result;
    } finally {
      detach();
    }
  }
}

/// Immediately subscribes to and cancels [byteStream] so the underlying socket
/// closes without leaking unread bytes or unhandled stream errors.
void cancelByteStream(Stream<List<int>> byteStream) {
  try {
    final sub = byteStream.listen(
      (_) {},
      onError: (Object _, StackTrace __) {},
    );
    unawaited(sub.cancel().catchError((Object _) {}));
  } catch (_) {}
}

/// Reads [byteStream] as UTF-8 (replacing malformed bytes), returning `null`
/// when aborted and `''` when the stream fails mid-body so callers preserve the
/// already-received HTTP status code.
Future<String?> readAbortableUtf8Body(
  Stream<List<int>> byteStream, {
  required bool Function() isAborted,
  required void Function(void Function() cancelRead) onRegisterCancel,
}) {
  if (isAborted()) {
    cancelByteStream(byteStream);
    return Future<String?>.value(null);
  }

  final completer = Completer<String?>();
  final builder = BytesBuilder(copy: false);
  StreamSubscription<List<int>>? activeSub;

  void cancelRead() {
    final sub = activeSub;
    activeSub = null;
    if (sub != null) {
      unawaited(sub.cancel().catchError((Object _) {}));
    }
    if (!completer.isCompleted) {
      completer.complete(null);
    }
  }

  final created = byteStream.listen(
    (chunk) {
      if (!isAborted()) {
        builder.add(chunk);
      }
    },
    onError: (Object _, StackTrace __) {
      activeSub = null;
      if (!completer.isCompleted) {
        completer.complete(isAborted() ? null : '');
      }
    },
    onDone: () {
      activeSub = null;
      if (completer.isCompleted) {
        return;
      }
      if (isAborted()) {
        completer.complete(null);
      } else {
        completer.complete(utf8.decode(builder.takeBytes(), allowMalformed: true));
      }
    },
    cancelOnError: true,
  );

  if (!completer.isCompleted) {
    activeSub = created;
    onRegisterCancel(cancelRead);
  }
  return completer.future;
}
