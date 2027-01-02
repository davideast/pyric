import 'dart:async';
import 'dart:convert';

import 'functions_cancellation.dart';
import 'functions_exceptions.dart';
import 'functions_http_transport.dart';
import 'functions_serializer.dart';
import 'functions_url.dart';

/// Default callable request deadline (70 seconds), matching Firebase Functions SDKs.
const Duration defaultCallableTimeout = Duration(seconds: 70);

/// Configuration options for an [HttpsCallable] reference.
class HttpsCallableOptions {
  /// Maximum duration before a non-streaming `call()` rejects with `deadline-exceeded`.
  /// Non-positive durations fall back to [defaultCallableTimeout].
  final Duration timeout;

  /// Whether to attach a single-use App Check token via `getLimitedUseToken()`.
  final bool limitedUseAppCheckToken;

  /// Creates [HttpsCallableOptions].
  ///
  /// Accepts [limitedUseAppCheckToken] (FlutterFire convention) as well as optional
  /// [limitedUseAppCheckTokens] alias for cross-SDK parity.
  const HttpsCallableOptions({
    this.timeout = defaultCallableTimeout,
    bool limitedUseAppCheckToken = false,
    bool? limitedUseAppCheckTokens,
  }) : limitedUseAppCheckToken =
            limitedUseAppCheckTokens ?? limitedUseAppCheckToken;

  /// Cross-SDK getter alias for [limitedUseAppCheckToken].
  bool get limitedUseAppCheckTokens => limitedUseAppCheckToken;
}

/// Decoded result envelope returned by [HttpsCallable.call] and terminal [Result] frames.
class HttpsCallableResult<T> {
  final T _data;

  /// Creates an [HttpsCallableResult] wrapping decoded [data].
  const HttpsCallableResult(this._data);

  /// Decoded response payload returned by the callable function.
  T get data => _data;
}

/// Sealed event emitted by [HttpsCallable.stream].
sealed class StreamResponse<T, R> {
  const StreamResponse();
}

/// Incremental partial chunk emitted by a streaming callable (`response.sendChunk(...)`).
final class Chunk<T, R> extends StreamResponse<T, R> {
  /// Decoded chunk payload.
  final T partialData;

  /// Creates a [Chunk] event carrying [partialData].
  const Chunk(this.partialData);
}

/// Terminal result emitted when a streaming callable returns its final value.
final class Result<T, R> extends StreamResponse<T, R> {
  /// Final callable result wrapper.
  final HttpsCallableResult<R> result;

  /// Creates a [Result] event carrying [result].
  const Result(this.result);
}

/// Internal context supplied by [FirebaseFunctions] to execute callable requests.
class CallableExecutionContext {
  final ResolvedCallableTarget Function() resolveTarget;
  final Future<Map<String, String>> Function({required bool limitedUse})
      buildHeaders;
  final FunctionsHttpTransport Function() getTransport;
  final CallableCancellation cancellation;

  const CallableExecutionContext({
    required this.resolveTarget,
    required this.buildHeaders,
    required this.getTransport,
    required this.cancellation,
  });

  bool get isDisposed => cancellation.isCancelled;
}

Map<String, dynamic>? _decodeJsonObject(String text) {
  if (text.isEmpty) {
    return null;
  }
  try {
    final decoded = jsonDecode(text);
    if (decoded is Map) {
      return Map<String, dynamic>.from(decoded);
    }
  } on FormatException {
    return null;
  }
  return null;
}

/// Reference to an HTTP `onCall` Cloud Function supporting `call()` and `stream()`.
class HttpsCallable {
  final CallableExecutionContext _context;

  /// Options configured on this callable handle.
  final HttpsCallableOptions options;

  /// Creates an [HttpsCallable] bound to an execution context and [options].
  HttpsCallable.internal({
    required CallableExecutionContext context,
    HttpsCallableOptions? options,
  })  : _context = context,
        options = options ?? const HttpsCallableOptions();

  /// Configured timeout for non-streaming [call] invocations.
  Duration get timeout => options.timeout;

  /// Returns a copy of this [HttpsCallable] with an updated [timeout].
  HttpsCallable withTimeout(Duration timeout) {
    return HttpsCallable.internal(
      context: _context,
      options: HttpsCallableOptions(
        timeout: timeout,
        limitedUseAppCheckToken: options.limitedUseAppCheckToken,
      ),
    );
  }

  Future<FunctionsHttpResponse> _startPostJson({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
    required Future<void> abortSignal,
  }) {
    final transport = _context.getTransport();
    if (transport is DartIoFunctionsHttpTransport) {
      return transport.postJson(
        uri: uri,
        headers: headers,
        body: body,
        abortSignal: abortSignal,
      );
    }
    return transport.postJson(uri: uri, headers: headers, body: body);
  }

  Future<FunctionsSseStreamResponse> _startPostSse({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
    required Future<void> abortSignal,
  }) {
    final transport = _context.getTransport();
    if (transport is DartIoFunctionsHttpTransport) {
      return transport.postSse(
        uri: uri,
        headers: headers,
        body: body,
        abortSignal: abortSignal,
      );
    }
    return transport.postSse(uri: uri, headers: headers, body: body);
  }

  /// Invokes the callable function with optional [parameters] and decodes the result.
  ///
  /// Because this method is named `call`, an [HttpsCallable] instance can also be
  /// invoked directly as a function (`await callable(params)`).
  Future<HttpsCallableResult<T>> call<T>([dynamic parameters]) async {
    if (_context.isDisposed) {
      throw disposedFunctionsException();
    }
    final encodedData = encodeCallableData(parameters);
    final target = _context.resolveTarget();
    if (_context.isDisposed) {
      throw disposedFunctionsException();
    }

    final authHeaders = await _context.cancellation.race<Map<String, String>>(
      () => _context.buildHeaders(limitedUse: options.limitedUseAppCheckToken),
    );
    if (_context.isDisposed) {
      throw disposedFunctionsException();
    }

    final requestHeaders = <String, String>{
      ...authHeaders,
      'Content-Type': 'application/json',
    };
    final requestBody = jsonEncode(<String, Object?>{'data': encodedData});
    final abortCompleter = Completer<void>();
    void triggerAbort() {
      if (!abortCompleter.isCompleted) {
        abortCompleter.complete();
      }
    }

    // Invoke postJson before attaching the timer or cancel listener so a
    // synchronous UnsupportedError never leaves an unawaited completer behind.
    Future<FunctionsHttpResponse> postFuture;
    try {
      postFuture = _startPostJson(
        uri: target.uri,
        headers: requestHeaders,
        body: requestBody,
        abortSignal: abortCompleter.future,
      );
    } on UnsupportedError catch (error) {
      if (_context.isDisposed) {
        throw disposedFunctionsException();
      }
      throw FirebaseFunctionsException(
        code: 'unimplemented',
        message: error.message ?? error.toString(),
      );
    } catch (_) {
      if (_context.isDisposed) {
        throw disposedFunctionsException();
      }
      postFuture = Future<FunctionsHttpResponse>.value(
        const FunctionsHttpResponse(statusCode: 0, body: ''),
      );
    }

    if (_context.isDisposed) {
      triggerAbort();
      postFuture.ignore();
      throw disposedFunctionsException();
    }

    var effectiveTimeout = defaultCallableTimeout;
    if (options.timeout > Duration.zero) {
      effectiveTimeout = options.timeout;
    }
    final completer = Completer<FunctionsHttpResponse>();
    void completeCancelled() {
      triggerAbort();
      if (!completer.isCompleted) {
        completer.completeError(disposedFunctionsException());
      }
    }

    final timer = Timer(effectiveTimeout, () {
      if (_context.isDisposed) {
        completeCancelled();
        return;
      }
      triggerAbort();
      if (!completer.isCompleted) {
        completer.completeError(
          FirebaseFunctionsException(
            code: 'deadline-exceeded',
            message: 'deadline-exceeded',
          ),
        );
      }
    });
    final detachCancel = _context.cancellation.listen(completeCancelled);

    unawaited(
      postFuture.then(
        (res) {
          if (completer.isCompleted) return;
          if (_context.isDisposed) {
            completeCancelled();
            return;
          }
          completer.complete(res);
        },
        onError: (Object error, StackTrace stackTrace) {
          if (completer.isCompleted) return;
          if (_context.isDisposed) {
            completeCancelled();
            return;
          }
          if (error is UnsupportedError) {
            completer.completeError(
              FirebaseFunctionsException(
                code: 'unimplemented',
                message: error.message ?? error.toString(),
              ),
            );
            return;
          }
          completer.complete(const FunctionsHttpResponse(statusCode: 0, body: ''));
        },
      ),
    );

    final FunctionsHttpResponse response;
    try {
      response = await completer.future;
    } finally {
      timer.cancel();
      detachCancel();
    }
    if (_context.isDisposed) {
      throw disposedFunctionsException();
    }

    final parsedObject = _decodeJsonObject(response.body);
    final responseError = errorForCallableResponse(
      response.statusCode,
      parsedObject,
      url: target.uri.toString(),
    );
    if (responseError != null) {
      throw responseError;
    }
    if (parsedObject == null) {
      throw FirebaseFunctionsException(
        code: 'internal',
        message: 'Response is not valid JSON object.',
      );
    }

    final hasDataKey = parsedObject.containsKey('data');
    final hasResultKey = parsedObject.containsKey('result');
    if (!hasDataKey && !hasResultKey) {
      throw FirebaseFunctionsException(
        code: 'internal',
        message: 'Response is missing data field.',
      );
    }

    final Object? rawResult =
        hasDataKey ? parsedObject['data'] : parsedObject['result'];
    final Object? decodedResult;
    try {
      decodedResult = decodeCallableData(rawResult);
    } on FormatException catch (error) {
      throw FirebaseFunctionsException(
        code: 'internal',
        message: 'Response payload could not be decoded: ${error.message}',
      );
    } on ArgumentError catch (error) {
      throw FirebaseFunctionsException(
        code: 'internal',
        message: 'Response payload could not be decoded: ${error.message ?? error}',
      );
    }
    return HttpsCallableResult<T>(decodedResult as T);
  }

  /// Invokes the callable function in SSE streaming mode (`Accept: text/event-stream`),
  /// yielding [Chunk] events for incremental messages and a terminal [Result] event.
  Stream<StreamResponse<T, R>> stream<T, R>([dynamic parameters]) {
    late final StreamController<StreamResponse<T, R>> controller;
    final abortCompleter = Completer<void>();
    StreamSubscription<String>? sseSub;
    void Function()? cancelErrorBody;
    void Function()? detachCancel;
    var cancelled = false;

    void stopActiveIo() {
      if (!abortCompleter.isCompleted) {
        abortCompleter.complete();
      }
      final cancelRead = cancelErrorBody;
      cancelErrorBody = null;
      cancelRead?.call();
      final sub = sseSub;
      sseSub = null;
      if (sub != null) {
        unawaited(sub.cancel().catchError((Object _) {}));
      }
      final detach = detachCancel;
      detachCancel = null;
      detach?.call();
    }

    void emitErrorAndClose(Object error, [StackTrace? stackTrace]) {
      stopActiveIo();
      if (cancelled || controller.isClosed) return;
      controller.addError(error, stackTrace);
      unawaited(controller.close());
    }

    bool abortIfDisposedOrStopped() {
      if (cancelled || controller.isClosed) return true;
      if (_context.isDisposed) {
        emitErrorAndClose(disposedFunctionsException());
        return true;
      }
      return false;
    }

    void processSseLine(String rawLine, String url) {
      if (abortIfDisposedOrStopped()) return;
      final line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      final payload = line.substring('data:'.length).trimLeft();
      final jsonMap = _decodeJsonObject(payload);
      if (jsonMap == null) return;

      if (jsonMap.containsKey('error')) {
        final mapped = errorForCallableResponse(0, jsonMap, url: url) ??
            FirebaseFunctionsException(code: 'internal', message: 'internal');
        emitErrorAndClose(mapped);
        return;
      }
      if (jsonMap.containsKey('message')) {
        try {
          final chunkVal = decodeCallableData(jsonMap['message']);
          controller.add(Chunk<T, R>(chunkVal as T));
        } catch (error) {
          emitErrorAndClose(FirebaseFunctionsException(
            code: 'internal',
            message: 'Failed to decode stream chunk: $error',
          ));
        }
        return;
      }
      if (jsonMap.containsKey('result')) {
        try {
          final finalVal = decodeCallableData(jsonMap['result']);
          controller.add(Result<T, R>(HttpsCallableResult<R>(finalVal as R)));
          stopActiveIo();
          unawaited(controller.close());
        } catch (error) {
          emitErrorAndClose(FirebaseFunctionsException(
            code: 'internal',
            message: 'Failed to decode stream result: $error',
          ));
        }
      }
    }

    Future<void> start() async {
      if (abortIfDisposedOrStopped()) return;
      final Object? encodedData;
      try {
        encodedData = encodeCallableData(parameters);
      } catch (error, stackTrace) {
        emitErrorAndClose(error, stackTrace);
        return;
      }

      final ResolvedCallableTarget target;
      final Map<String, String> authHeaders;
      try {
        target = _context.resolveTarget();
        authHeaders = await _context.buildHeaders(
          limitedUse: options.limitedUseAppCheckToken,
        );
      } catch (error, stackTrace) {
        if (abortIfDisposedOrStopped()) return;
        emitErrorAndClose(error, stackTrace);
        return;
      }
      if (abortIfDisposedOrStopped()) return;

      final headers = <String, String>{
        ...authHeaders,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
      };
      final requestBody = jsonEncode(<String, Object?>{'data': encodedData});
      final FunctionsSseStreamResponse response;
      try {
        response = await _startPostSse(
          uri: target.uri,
          headers: headers,
          body: requestBody,
          abortSignal: abortCompleter.future,
        );
      } on UnsupportedError catch (error) {
        if (abortIfDisposedOrStopped()) return;
        emitErrorAndClose(FirebaseFunctionsException(
          code: 'unimplemented',
          message: error.message ?? error.toString(),
        ));
        return;
      } on FirebaseFunctionsException catch (error) {
        if (abortIfDisposedOrStopped()) return;
        emitErrorAndClose(error);
        return;
      } catch (error) {
        if (abortIfDisposedOrStopped()) return;
        emitErrorAndClose(FirebaseFunctionsException(
          code: 'internal',
          message: error.toString(),
        ));
        return;
      }

      if (abortIfDisposedOrStopped()) {
        cancelByteStream(response.byteStream);
        return;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        final errorText = await readAbortableUtf8Body(
          response.byteStream,
          isAborted: () => cancelled || controller.isClosed || _context.isDisposed,
          onRegisterCancel: (cancelRead) => cancelErrorBody = cancelRead,
        );
        cancelErrorBody = null;
        if (abortIfDisposedOrStopped() || errorText == null) return;
        final mapped = errorForCallableResponse(
              response.statusCode,
              _decodeJsonObject(errorText),
              url: target.uri.toString(),
            ) ??
            FirebaseFunctionsException(code: 'internal', message: 'internal');
        emitErrorAndClose(mapped);
        return;
      }

      var lineBuffer = '';
      final urlString = target.uri.toString();
      sseSub = response.byteStream.transform(utf8.decoder).listen(
        (chunk) {
          if (abortIfDisposedOrStopped()) return;
          lineBuffer += chunk;
          final parts = lineBuffer.split('\n');
          lineBuffer = parts.removeLast();
          for (final part in parts) {
            processSseLine(part, urlString);
            if (cancelled || controller.isClosed) return;
          }
        },
        onError: (Object error) {
          if (abortIfDisposedOrStopped()) return;
          if (error is FirebaseFunctionsException) {
            emitErrorAndClose(error);
          } else {
            emitErrorAndClose(
              FirebaseFunctionsException(code: 'internal', message: 'internal'),
            );
          }
        },
        onDone: () {
          if (abortIfDisposedOrStopped()) return;
          if (lineBuffer.trim().isNotEmpty) {
            processSseLine(lineBuffer, urlString);
          }
          stopActiveIo();
          if (!controller.isClosed) {
            unawaited(controller.close());
          }
        },
        cancelOnError: true,
      );
    }

    controller = StreamController<StreamResponse<T, R>>(
      sync: true,
      onListen: () {
        detachCancel = _context.cancellation.listen(() {
          if (cancelled || controller.isClosed) return;
          emitErrorAndClose(disposedFunctionsException());
        });
        unawaited(start());
      },
      onCancel: () {
        cancelled = true;
        stopActiveIo();
      },
    );

    return controller.stream;
  }
}
