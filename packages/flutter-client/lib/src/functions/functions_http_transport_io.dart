import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'functions_cancellation.dart';
import 'functions_http_transport.dart';

/// Default pure-Dart [FunctionsHttpTransport] backed by `dart:io` [HttpClient].
class DartIoFunctionsHttpTransport implements FunctionsHttpTransport {
  final HttpClient _client;
  final bool _ownsClient;
  final Set<void Function()> _activeAborts = <void Function()>{};
  bool _closed = false;

  DartIoFunctionsHttpTransport({HttpClient? httpClient})
      : _client = httpClient ?? (HttpClient()..autoUncompress = true),
        _ownsClient = httpClient == null;

  static void _configurePostRequest(
    HttpClientRequest request,
    Map<String, String> headers,
    String body,
  ) {
    // Do not follow POST -> 303 See Other as a GET; preserve 3xx status codes
    // and prevent redirects from bypassing the callable target origin guard.
    request.followRedirects = false;
    headers.forEach((name, value) {
      request.headers.set(name, value, preserveHeaderCase: true);
    });
    final payloadBytes = utf8.encode(body);
    request.contentLength = payloadBytes.length;
    request.add(payloadBytes);
  }

  static void _abortRequest(HttpClientRequest? request) {
    if (request == null) {
      return;
    }
    try {
      request.abort();
    } catch (_) {}
  }

  static void _attachAbortSignal(
    Future<void>? abortSignal,
    void Function() onAbort,
  ) {
    if (abortSignal == null) {
      return;
    }
    unawaited(
      abortSignal.then(
        (_) => onAbort(),
        onError: (Object _, StackTrace __) {},
      ),
    );
  }

  @override
  Future<FunctionsHttpResponse> postJson({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
    Future<void>? abortSignal,
  }) async {
    if (_closed) {
      return const FunctionsHttpResponse(statusCode: 0, body: '');
    }
    HttpClientRequest? activeRequest;
    void Function()? cancelBodyRead;
    var aborted = false;

    void abort() {
      aborted = true;
      // HttpClientRequest.abort() is a no-op once response headers arrive, so
      // cancel the active response subscription to close the socket mid-body.
      final cancelRead = cancelBodyRead;
      cancelBodyRead = null;
      if (cancelRead != null) {
        cancelRead();
      }
      final request = activeRequest;
      activeRequest = null;
      _abortRequest(request);
    }

    _activeAborts.add(abort);
    _attachAbortSignal(abortSignal, abort);
    try {
      final request = await _client.postUrl(uri);
      activeRequest = request;
      if (aborted || _closed) {
        activeRequest = null;
        _abortRequest(request);
        return const FunctionsHttpResponse(statusCode: 0, body: '');
      }
      _configurePostRequest(request, headers, body);
      final response = await request.close();
      activeRequest = null;
      final text = await readAbortableUtf8Body(
        response,
        isAborted: () => aborted || _closed,
        onRegisterCancel: (cancelRead) => cancelBodyRead = cancelRead,
      );
      if (text == null) {
        return const FunctionsHttpResponse(statusCode: 0, body: '');
      }
      return FunctionsHttpResponse(
        statusCode: response.statusCode,
        body: text,
      );
    } catch (_) {
      return const FunctionsHttpResponse(statusCode: 0, body: '');
    } finally {
      _activeAborts.remove(abort);
      activeRequest = null;
      cancelBodyRead = null;
    }
  }

  @override
  Future<FunctionsSseStreamResponse> postSse({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
    Future<void>? abortSignal,
  }) async {
    if (_closed) {
      return const FunctionsSseStreamResponse(
        statusCode: 0,
        byteStream: Stream<List<int>>.empty(),
      );
    }
    HttpClientRequest? activeRequest;
    var aborted = false;

    void abort() {
      aborted = true;
      final request = activeRequest;
      activeRequest = null;
      _abortRequest(request);
    }

    _activeAborts.add(abort);
    _attachAbortSignal(abortSignal, abort);
    try {
      final request = await _client.postUrl(uri);
      activeRequest = request;
      if (aborted || _closed) {
        activeRequest = null;
        _abortRequest(request);
        return const FunctionsSseStreamResponse(
          statusCode: 0,
          byteStream: Stream<List<int>>.empty(),
        );
      }
      _configurePostRequest(request, headers, body);
      final response = await request.close();
      activeRequest = null;
      if (aborted || _closed) {
        cancelByteStream(response);
        return const FunctionsSseStreamResponse(
          statusCode: 0,
          byteStream: Stream<List<int>>.empty(),
        );
      }
      return FunctionsSseStreamResponse(
        statusCode: response.statusCode,
        byteStream: response,
      );
    } catch (_) {
      return const FunctionsSseStreamResponse(
        statusCode: 0,
        byteStream: Stream<List<int>>.empty(),
      );
    } finally {
      _activeAborts.remove(abort);
      activeRequest = null;
    }
  }

  @override
  void close() {
    if (_closed) {
      return;
    }
    _closed = true;
    final pending = _activeAborts.toList(growable: false);
    _activeAborts.clear();
    for (final abort in pending) {
      abort();
    }
    if (_ownsClient) {
      _client.close(force: true);
    }
  }
}
