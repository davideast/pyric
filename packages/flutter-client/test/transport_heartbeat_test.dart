// ignore: depend_on_referenced_packages
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/src/transport/bridge_client.dart';

import 'helpers/fake_bridge.dart';

class _FakeAsyncStopwatch implements Stopwatch {
  final FakeAsync _async;
  Duration _accumulated = Duration.zero;
  Duration? _startedAt;

  _FakeAsyncStopwatch(this._async);

  Duration get _currentElapsed =>
      _accumulated + (_startedAt == null ? Duration.zero : _async.elapsed - _startedAt!);

  @override
  Duration get elapsed => _currentElapsed;

  @override
  int get elapsedMicroseconds => _currentElapsed.inMicroseconds;

  @override
  int get elapsedMilliseconds => _currentElapsed.inMilliseconds;

  @override
  int get elapsedTicks => _currentElapsed.inMicroseconds;

  @override
  int get frequency => 1000000;

  @override
  bool get isRunning => _startedAt != null;

  @override
  void reset() {
    _accumulated = Duration.zero;
    if (_startedAt != null) {
      _startedAt = _async.elapsed;
    }
  }

  @override
  void start() {
    _startedAt ??= _async.elapsed;
  }

  @override
  void stop() {
    if (_startedAt != null) {
      _accumulated += _async.elapsed - _startedAt!;
      _startedAt = null;
    }
  }
}

void main() {
  late FakeBridge bridge;
  final clients = <PyricBridgeClient>[];

  PyricBridgeClient createClient(
    FakeAsync async, {
    Duration? heartbeatInterval,
    Duration? livenessTimeout,
    Duration retryDelay = const Duration(milliseconds: 20),
  }) {
    final client = PyricBridgeClient(
      channelFactory: bridge.connect,
      reconnectDelay: (_) => retryDelay,
    );
    client.heartbeatStopwatchFactory = () => _FakeAsyncStopwatch(async);
    if (heartbeatInterval != null) client.heartbeatInterval = heartbeatInterval;
    if (livenessTimeout != null) client.livenessTimeout = livenessTimeout;
    return client;
  }

  Iterable<Map<String, dynamic>> opsNamed(String method) =>
      bridge.ofType('worker-op').where((f) => (f['op'] as Map)['method'] == method);

  void reply(Map<String, dynamic> frame, dynamic value) => bridge.current
      .deliver({'type': 'worker-res', 'id': frame['id'], 'ok': true, 'value': value});

  setUp(() {
    bridge = FakeBridge();
  });

  tearDown(() async {
    for (final client in clients) {
      await client.disconnect();
    }
    clients.clear();
  });

  // ADR-0019, heartbeat amendment: a ping at attach and every interval, and a
  // socket that delivers no frame for the liveness timeout is a drop.
  group('heartbeat', () {
    const interval = Duration(milliseconds: 20);
    const timeout = Duration(milliseconds: 100);

    test('a ping is sent at attach and at each interval', () {
      fakeAsync((async) {
        final client = createClient(
          async,
          heartbeatInterval: interval,
          livenessTimeout: const Duration(seconds: 10),
        );
        try {
          client.connect();
          async.flushMicrotasks();
          expect(bridge.current.sentOfType('ping'), hasLength(1),
              reason: 'the ping at attach starts the host watch');

          async.elapse(interval * 2);
          expect(bridge.current.sentOfType('ping').length, greaterThanOrEqualTo(3));
          final ids = bridge.ofType('ping').map((frame) => frame['id']).toList();
          expect(ids.toSet(), hasLength(ids.length));
          expect(client.connectionState, BridgeConnectionState.attached);
        } finally {
          client.disconnect();
          async.flushMicrotasks();
        }
      });
    });

    test('a silent socket is a drop: the operation in flight fails once and the client re-attaches', () {
      fakeAsync((async) {
        final client = createClient(
          async,
          heartbeatInterval: interval,
          livenessTimeout: timeout,
        );
        try {
          client.connect();
          async.flushMicrotasks();
          final states = <BridgeConnectionState>[];
          client.connectionStates.listen(states.add);

          Object? opError;
          var opFailures = 0;
          client.op('setDoc', {'path': 'rooms/a'}).then(
            (_) {},
            onError: (Object e) {
              opFailures++;
              opError = e;
            },
          );
          async.flushMicrotasks();
          final sentId = bridge.opNamed('setDoc')['id'];
          final silent = bridge.current;
          silent.silence();

          async.elapse(timeout + interval);
          async.flushMicrotasks();
          expect(opFailures, 1);
          expect(
            opError,
            isA<PyricBridgeException>()
                .having((e) => e.code, 'code', 'unavailable')
                .having((e) => e.message, 'message', contains('connection was lost')),
          );
          expect(client.isConnected, isTrue);
          expect(bridge.sockets, hasLength(2));
          expect(states, containsAllInOrder([
            BridgeConnectionState.interrupted,
            BridgeConnectionState.attached,
          ]));
          expect(silent.isOpen, isFalse, reason: 'the client closes the silent socket');
          expect(bridge.ofType('attach').last['clientSessionId'], 'session-1');
          expect(bridge.ofType('worker-op').where((f) => f['id'] == sentId), hasLength(1));
          expect(bridge.current.sentOfType('ping'), isNotEmpty,
              reason: 'the heartbeat starts again on the new attach');
        } finally {
          client.disconnect();
          async.flushMicrotasks();
        }
      });
    });

    test('an operation issued after a silent drop is held and sent once after re-attach', () {
      fakeAsync((async) {
        final client = createClient(
          async,
          heartbeatInterval: interval,
          livenessTimeout: timeout,
        );
        try {
          client.connect();
          async.flushMicrotasks();
          bridge.refuseConnections = true;
          bridge.current.silence();
          async.elapse(timeout + interval);
          async.flushMicrotasks();
          expect(client.connectionState, BridgeConnectionState.interrupted);

          dynamic readResult;
          var readDone = false;
          client.op('getDoc', {'path': 'rooms/a'}).then((v) {
            readResult = v;
            readDone = true;
          });
          async.flushMicrotasks();
          expect(opsNamed('getDoc'), isEmpty);

          bridge.refuseConnections = false;
          async.elapse(const Duration(milliseconds: 20));
          async.flushMicrotasks();
          expect(opsNamed('getDoc'), hasLength(1));
          reply(bridge.opNamed('getDoc'), {'path': 'rooms/a', 'exists': false});
          async.flushMicrotasks();
          expect(readDone, isTrue);
          expect(readResult, {'path': 'rooms/a', 'exists': false});
          expect(opsNamed('getDoc'), hasLength(1));
        } finally {
          client.disconnect();
          async.flushMicrotasks();
        }
      });
    });

    test('pongs keep the client attached past the liveness timeout', () {
      fakeAsync((async) {
        final client = createClient(
          async,
          heartbeatInterval: const Duration(milliseconds: 25),
          livenessTimeout: const Duration(milliseconds: 250),
        );
        try {
          final states = <BridgeConnectionState>[];
          client.connectionStates.listen(states.add);
          client.connect();
          async.flushMicrotasks();

          async.elapse(const Duration(milliseconds: 800));
          expect(states, isNot(contains(BridgeConnectionState.interrupted)));
          expect(client.connectionState, BridgeConnectionState.attached);
          expect(bridge.connectCalls, 1);
          expect(bridge.current.sentOfType('ping').length, greaterThanOrEqualTo(4));
        } finally {
          client.disconnect();
          async.flushMicrotasks();
        }
      });
    });

    test('no ping is sent after a drop or after disconnect', () {
      fakeAsync((async) {
        final client = createClient(
          async,
          heartbeatInterval: interval,
          livenessTimeout: const Duration(seconds: 10),
        );
        try {
          client.connect();
          async.flushMicrotasks();
          final first = bridge.current;
          async.elapse(interval);
          expect(first.sentOfType('ping').length, greaterThanOrEqualTo(2));

          bridge.refuseConnections = true;
          first.drop();
          async.flushMicrotasks();
          expect(client.connectionState, BridgeConnectionState.interrupted);
          final pingsAtDrop = bridge.ofType('ping').length;
          async.elapse(interval * 5);
          expect(bridge.ofType('ping'), hasLength(pingsAtDrop),
              reason: 'nothing is pinged while interrupted');

          bridge.refuseConnections = false;
          async.elapse(const Duration(milliseconds: 20));
          async.flushMicrotasks();
          expect(client.isConnected, isTrue);
          final second = bridge.current;
          async.elapse(interval);
          expect(second.sentOfType('ping').length, greaterThanOrEqualTo(2));

          client.disconnect();
          async.flushMicrotasks();
          final pingsAtDisconnect = bridge.ofType('ping').length;
          async.elapse(interval * 5);
          expect(bridge.ofType('ping'), hasLength(pingsAtDisconnect));
          for (final socket in bridge.sockets) {
            final latePings = socket.sentAfterClose.where((f) => f['type'] == 'ping');
            expect(latePings, isEmpty, reason: 'an old socket is never pinged');
          }
        } finally {
          client.disconnect();
          async.flushMicrotasks();
        }
      });
    });
  });

  Future<void> waitForState(
    PyricBridgeClient client,
    BridgeConnectionState target,
  ) {
    if (client.connectionState == target) return Future.value();
    return client.connectionStates.firstWhere((s) => s == target).then((_) {});
  }

  group('a drop during the Auth restore on a replaced host', () {
    Future<PyricBridgeClient> replacedHostRestoring() async {
      final client = PyricBridgeClient(
        channelFactory: bridge.connect,
        reconnectDelay: (_) => Duration.zero,
      );
      clients.add(client);
      client.restoreAuth = (op) async {
        await op('auth.restorePortSession', {'uid': 'u1', 'tenantId': null});
      };
      await client.connect();
      bridge.hostInstanceId = 'host-b';
      bridge.current.drop();
      await bridge.waitForOpsNamed('auth.restorePortSession', count: 1);
      return client;
    }

    test('restores Auth on the next attach to that host', () async {
      final client = await replacedHostRestoring();
      bridge.current.drop();

      await bridge.waitForOpsNamed('auth.restorePortSession', count: 2);
      final retried = bridge.opNamed('auth.restorePortSession');
      expect((retried['op'] as Map)['uid'], 'u1');
      reply(retried, {'uid': 'u1'});
      await waitForState(client, BridgeConnectionState.attached);
    });

    test('an operation held across it is sent once, after the restore completes', () async {
      final client = await replacedHostRestoring();
      final write = client.op('setDoc', {'path': 'rooms/b'});
      await flushMicrotasks();
      bridge.current.drop();

      await bridge.waitForOpsNamed('auth.restorePortSession', count: 2);
      await flushMicrotasks();
      expect(opsNamed('setDoc'), isEmpty, reason: 'held until the restore finishes');

      final restore = bridge.opNamed('auth.restorePortSession');
      reply(restore, {'uid': 'u1'});
      await bridge.waitForOpsNamed('setDoc', count: 1);
      final frames = bridge.frames;
      expect(frames.indexOf(bridge.opNamed('setDoc')), greaterThan(frames.indexOf(restore)));
      reply(bridge.opNamed('setDoc'), 'done');
      expect(await write, 'done');
      await flushMicrotasks();
      expect(opsNamed('setDoc'), hasLength(1));
    });

    test('a resume to the same host after a completed restore does not restore Auth again', () async {
      final client = await replacedHostRestoring();
      reply(bridge.opNamed('auth.restorePortSession'), {'uid': 'u1'});
      await waitForState(client, BridgeConnectionState.attached);

      bridge.current.drop();
      await bridge.waitForFrames((f) => f['type'] == 'attach', count: 3);
      await waitForState(client, BridgeConnectionState.attached);
      await flushMicrotasks();
      expect(opsNamed('auth.restorePortSession'), hasLength(1));
    });
  });

  // ADR-0019, amended 2026-10-17: the Dart client cannot see a refused frame.
  // Its sink drops a frame on a closing socket without an error, so the
  // operation fails as in flight and is never re-sent.
  test('an operation written to a closing socket fails once on the close and is not re-sent on the re-attach', () async {
    final client = PyricBridgeClient(
      channelFactory: bridge.connect,
      reconnectDelay: (_) => Duration.zero,
    );
    clients.add(client);
    await client.connect();
    final closing = bridge.current;
    closing.beginClosing();

    var failed = false;
    final failure = expectLater(
      client.op('setDoc', {'path': 'rooms/a'}),
      throwsA(isA<PyricBridgeException>()
          .having((e) => e.code, 'code', 'unavailable')
          .having((e) => e.message, 'message', contains('connection was lost'))),
    ).then((_) => failed = true);
    await flushMicrotasks();
    expect(closing.droppedWhileClosing.where((f) => f['type'] == 'worker-op'), hasLength(1));
    expect(opsNamed('setDoc'), isEmpty, reason: 'the dropped frame never reached the bridge');
    expect(failed, isFalse, reason: 'nothing reports the drop before the close');

    closing.drop(code: 1006);
    await failure;
    await bridge.waitForSocketCount(2);
    await waitForState(client, BridgeConnectionState.attached);
    await flushMicrotasks();

    expect(bridge.connectCalls, 2);
    expect(opsNamed('setDoc'), isEmpty, reason: 'an operation in flight is never re-sent');
  });
}
