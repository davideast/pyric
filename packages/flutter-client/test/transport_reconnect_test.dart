import 'dart:async';
import 'dart:math' as math;

// ignore: depend_on_referenced_packages
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/src/transport/bridge_client.dart';

import 'helpers/fake_bridge.dart';

// ADR-0019 decision 7, as amended 2026-10-14: an operation issued while the
// client is not attached is held, then sent once after the whole restore, or
// fails once when the hold deadline passes.
const _notRestored =
    'The bridge connection was not restored within 10 seconds. The request was not sent.';

void main() {
  late FakeBridge bridge;
  final clients = <PyricBridgeClient>[];

  PyricBridgeClient createClient({
    bool retryInitialConnection = false,
    Duration retryDelay = Duration.zero,
    Duration attachTimeout = const Duration(seconds: 5),
    bool trackInTearDown = true,
  }) {
    final client = PyricBridgeClient(
      channelFactory: bridge.connect,
      retryInitialConnection: retryInitialConnection,
      reconnectDelay: (_) => retryDelay,
      attachTimeout: attachTimeout,
    );
    if (trackInTearDown) clients.add(client);
    return client;
  }

  Future<void> waitForState(
    PyricBridgeClient client,
    BridgeConnectionState target,
  ) {
    if (client.connectionState == target) return Future.value();
    return client.connectionStates.firstWhere((s) => s == target).then((_) {});
  }

  /// Attached, then dropped with the bridge refusing new connections: the
  /// client is `interrupted` until the test sets `refuseConnections` back.
  Future<PyricBridgeClient> attachedThenDropped() async {
    final client = createClient();
    await client.connect();
    bridge.refuseConnections = true;
    bridge.current.drop();
    await waitForState(client, BridgeConnectionState.interrupted);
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

  test('a pending operation fails once with unavailable on a drop and is never re-sent', () async {
    final client = createClient();
    await client.connect();

    final pending = client.op('setDoc', {'path': 'rooms/a'});
    final failure = expectLater(
      pending,
      throwsA(isA<PyricBridgeException>()
          .having((e) => e.code, 'code', 'unavailable')
          .having((e) => e.message, 'message', contains('connection was lost'))),
    );
    await bridge.waitForOpsNamed('setDoc', count: 1);
    final sentId = bridge.opNamed('setDoc')['id'];

    bridge.current.drop();
    await failure;
    await bridge.waitForSocketCount(2);
    await waitForState(client, BridgeConnectionState.attached);
    await flushMicrotasks();

    final resent = bridge.ofType('worker-op').where((f) => f['id'] == sentId);
    expect(resent, hasLength(1));
  });

  test('re-attaches with the session id from the first attach-ack and re-sends live listens', () async {
    final client = createClient();
    final values = <dynamic>[];
    final errors = <Object>[];
    final valueGate = CountGate();
    var closed = false;
    client.subscribe({'__ref': 'doc', 'path': 'rooms/a'}).listen(
      (v) {
        values.add(v);
        valueGate.tick();
      },
      onError: errors.add,
      onDone: () => closed = true,
    );
    await bridge.waitForSubsFor('rooms/a', count: 1);

    final firstSub = bridge.lastSubFor('rooms/a');
    bridge.current.deliver({
      'type': 'worker-snap',
      'subId': firstSub['subId'],
      'value': {'path': 'rooms/a', 'exists': true, 'data': {'n': 1}},
    });
    await valueGate.atLeast(1);

    bridge.current.drop();
    await bridge.waitForFrames((f) => f['type'] == 'attach', count: 2);
    await waitForState(client, BridgeConnectionState.attached);

    final reattach = bridge.ofType('attach').last;
    expect(reattach['clientSessionId'], 'session-1');
    final restoredSub = bridge.lastSubFor('rooms/a');
    expect(restoredSub['subId'], firstSub['subId']);
    expect(identical(restoredSub, firstSub), isFalse);

    bridge.current.deliver({
      'type': 'worker-snap',
      'subId': restoredSub['subId'],
      'value': {'path': 'rooms/a', 'exists': true, 'data': {'n': 2}},
    });
    await valueGate.atLeast(2);
    expect((values.last as Map)['data'], {'n': 2});
    expect(errors, isEmpty);
    expect(closed, isFalse);
  });

  test('a restored value equal to the last one is not raised to a listener without metadata changes', () async {
    final client = createClient();
    final values = <dynamic>[];
    final valueGate = CountGate();
    client.subscribeRaw({'target': 'authState'}).listen(
      (v) {
        values.add(v);
        valueGate.tick();
      },
      onError: (_) {},
    );
    await bridge.waitForSubTarget('authState', count: 1);
    final subId = bridge.ofType('worker-sub').last['subId'];
    bridge.current.deliver({'type': 'worker-snap', 'subId': subId, 'value': {'uid': 'u1'}});
    await valueGate.atLeast(1);

    bridge.current.drop();
    await bridge.waitForSubTarget('authState', count: 2);
    bridge.current.deliver({'type': 'worker-snap', 'subId': subId, 'value': {'uid': 'u1'}});
    await flushMicrotasks();
    expect(values, hasLength(1));

    bridge.current.deliver({'type': 'worker-snap', 'subId': subId, 'value': {'uid': 'u2'}});
    await valueGate.atLeast(2);
  });

  test('a listener with metadata changes receives a gap marker on the drop and the restored snapshot after', () async {
    final client = createClient();
    final values = <dynamic>[];
    final valueGate = CountGate();
    client
        .subscribe({'__ref': 'query', 'path': 'rooms'}, includeMetadataChanges: true)
        .listen(
      (v) {
        values.add(v);
        valueGate.tick();
      },
      onError: (_) {},
    );
    await bridge.waitForSubsFor('rooms', count: 1);
    final subId = bridge.lastSubFor('rooms')['subId'];
    final snapshot = {'docs': [{'path': 'rooms/a', 'exists': true, 'data': {'n': 1}}]};
    bridge.current.deliver({'type': 'worker-snap', 'subId': subId, 'value': snapshot});
    await valueGate.atLeast(1);

    bridge.current.drop();
    await valueGate.atLeast(2);
    expect(values[1], isA<BridgeSubscriptionGap>());

    await bridge.waitForSubsFor('rooms', count: 2);
    bridge.current.deliver({'type': 'worker-snap', 'subId': subId, 'value': snapshot});
    await valueGate.atLeast(3);
    expect(values[2], snapshot);
  });

  test('the first connection retries when asked to; an operation issued during a failed attempt is held and sent once', () async {
    bridge.refuseConnections = true;
    final client = createClient(retryInitialConnection: true);
    final values = <dynamic>[];
    final valueGate = CountGate();
    client.subscribe({'__ref': 'doc', 'path': 'rooms/a'}).listen(
      (v) {
        values.add(v);
        valueGate.tick();
      },
      onError: (_) {},
    );

    final write = client.op('setDoc', {'path': 'rooms/a'});
    await bridge.waitForConnectCalls(2);
    expect(client.isDisposed, isFalse);
    expect(bridge.ofType('worker-op'), isEmpty);

    bridge.refuseConnections = false;
    await bridge.waitForOpsNamed('setDoc', count: 1);
    reply(bridge.opNamed('setDoc'), 'done');
    expect(await write, 'done');
    expect(opsNamed('setDoc'), hasLength(1));

    final sub = bridge.lastSubFor('rooms/a');
    bridge.current.deliver({
      'type': 'worker-snap',
      'subId': sub['subId'],
      'value': {'path': 'rooms/a', 'exists': false},
    });
    await valueGate.atLeast(1);
  });

  test('without retryInitialConnection the first failed attempt closes the client', () async {
    bridge.refuseConnections = true;
    final client = createClient();
    await expectLater(
      client.connect(),
      throwsA(isA<PyricBridgeException>().having((e) => e.code, 'code', 'unavailable')),
    );
    expect(client.isDisposed, isTrue);
    expect(bridge.sockets, isEmpty);
  });

  test('a policy close (1008) closes the client instead of reconnecting', () async {
    final client = createClient();
    await client.connect();
    bridge.current.drop(code: 1008);
    await waitForState(client, BridgeConnectionState.closed);
    await flushMicrotasks();
    expect(client.isDisposed, isTrue);
    expect(bridge.ofType('attach'), hasLength(1));
  });

  test('a replaced host runs the Auth restore before any listen is re-sent', () async {
    final client = createClient();
    final restoredWith = <String>[];
    client.restoreAuth = (op) async {
      restoredWith.add('called');
      await op('auth.restorePortSession', {'uid': 'u1', 'tenantId': null});
    };
    client.subscribe({'__ref': 'doc', 'path': 'rooms/a'}).listen((_) {}, onError: (_) {});
    await bridge.waitForSubsFor('rooms/a', count: 1);

    bridge.current.drop();
    await bridge.waitForSubsFor('rooms/a', count: 2);
    expect(restoredWith, isEmpty, reason: 'same host keeps the session user');

    bridge.hostInstanceId = 'host-b';
    bridge.current.drop();
    await bridge.waitForOpsNamed('auth.restorePortSession', count: 1);
    final restoreOp = bridge.opNamed('auth.restorePortSession');
    expect((restoreOp['op'] as Map)['uid'], 'u1');
    expect(bridge.ofType('worker-sub'), hasLength(2),
        reason: 'listens wait for the Auth restore');

    bridge.current.deliver({'type': 'worker-res', 'id': restoreOp['id'], 'ok': true, 'value': {'uid': 'u1'}});
    await bridge.waitForSubsFor('rooms/a', count: 3);
    final frames = bridge.frames;
    expect(
      frames.indexOf(restoreOp) < frames.indexOf(bridge.ofType('worker-sub').last),
      isTrue,
    );
  });

  test('reconnect delays follow the bounded jittered schedule', () {
    final low = math.Random(1);
    final expectedBase = [250, 500, 1000, 2000, 4000, 5000, 5000, 5000];
    for (var attempt = 0; attempt < expectedBase.length; attempt++) {
      final base = expectedBase[attempt];
      for (var sample = 0; sample < 20; sample++) {
        final delay = bridgeReconnectDelay(attempt, low).inMilliseconds;
        expect(delay, greaterThanOrEqualTo(base));
        expect(delay, lessThanOrEqualTo(math.min(5000, base + math.min(250, base ~/ 10))));
      }
    }
    expect(bridgeReconnectDelay(60, low).inMilliseconds, lessThanOrEqualTo(5000));
  });

  test('before the first attach, an operation waits for the next scheduled attempt instead of starting one', () {
    fakeAsync((async) {
      bridge.refuseConnections = true;
      final client = createClient(
        retryInitialConnection: true,
        retryDelay: const Duration(milliseconds: 150),
        trackInTearDown: false,
      );
      try {
        Object? connectErr;
        client.connect().catchError((Object e) {
          connectErr = e;
        });
        async.flushMicrotasks();
        expect(connectErr, isA<PyricBridgeException>());
        expect(bridge.connectCalls, 1);

        Object? opResult;
        var opDone = false;
        client.op('getDoc', {'path': 'rooms/a'}).then((v) {
          opResult = v;
          opDone = true;
        });
        async.elapse(const Duration(milliseconds: 50));
        expect(bridge.connectCalls, 1, reason: 'the operation must not start an attempt early');

        bridge.refuseConnections = false;
        async.elapse(const Duration(milliseconds: 100));
        async.flushMicrotasks();
        expect(bridge.connectCalls, 2);
        expect(opsNamed('getDoc'), hasLength(1));

        final sent = bridge.opNamed('getDoc');
        bridge.current.deliver({'type': 'worker-res', 'id': sent['id'], 'ok': true, 'value': 'ok'});
        async.flushMicrotasks();
        expect(opDone, isTrue);
        expect(opResult, 'ok');
      } finally {
        client.disconnect();
        async.flushMicrotasks();
      }
    });
  });

  test('every first-connection attempt reports connecting', () async {
    bridge.refuseConnections = true;
    final client = createClient(retryInitialConnection: true);
    final states = <BridgeConnectionState>[];
    client.connectionStates.listen(states.add);
    client.connect().ignore();
    await bridge.waitForConnectCalls(2);
    bridge.refuseConnections = false;
    await waitForState(client, BridgeConnectionState.attached);
    final firstAttached = states.indexOf(BridgeConnectionState.attached);
    final beforeAttach = states.sublist(0, firstAttached);
    expect(beforeAttach.where((s) => s == BridgeConnectionState.connecting).length,
        greaterThanOrEqualTo(2));
    expect(beforeAttach.last, BridgeConnectionState.connecting);
  });

  test('an attempt that is not acknowledged within the attach timeout fails', () {
    fakeAsync((async) {
      bridge.autoAck = false;
      final client = createClient(
        attachTimeout: const Duration(milliseconds: 50),
        trackInTearDown: false,
      );
      try {
        Object? caught;
        client.connect().catchError((Object e) {
          caught = e;
        });
        async.elapse(const Duration(milliseconds: 50));
        expect(
          caught,
          isA<PyricBridgeException>()
              .having((e) => e.code, 'code', 'unavailable')
              .having((e) => e.message, 'message', contains('Timed out')),
        );
      } finally {
        client.disconnect();
        async.flushMicrotasks();
      }
    });
  });

  group('operations issued while not attached', () {
    test('an operation issued while interrupted reaches the host exactly once after re-attach', () async {
      final client = await attachedThenDropped();
      final read = client.op('getDoc', {'path': 'rooms/a'});
      await flushMicrotasks();
      expect(opsNamed('getDoc'), isEmpty);

      bridge.refuseConnections = false;
      await bridge.waitForOpsNamed('getDoc', count: 1);
      reply(bridge.opNamed('getDoc'), {'path': 'rooms/a', 'exists': false});
      expect(await read, {'path': 'rooms/a', 'exists': false});
      expect(opsNamed('getDoc'), hasLength(1));
    });

    test('on a replaced host, an operation issued during the Auth restore is sent after it and after the listener replay', () async {
      final client = createClient();
      client.restoreAuth = (op) async {
        await op('auth.restorePortSession', {'uid': 'u1', 'tenantId': null});
      };
      client.subscribe({'__ref': 'doc', 'path': 'rooms/a'}).listen((_) {}, onError: (_) {});
      await bridge.waitForSubsFor('rooms/a', count: 1);

      bridge.hostInstanceId = 'host-b';
      bridge.current.drop();
      await bridge.waitForOpsNamed('auth.restorePortSession', count: 1);
      final write = client.op('setDoc', {'path': 'rooms/a'});
      await flushMicrotasks();
      expect(opsNamed('setDoc'), isEmpty, reason: 'held until the restore finishes');

      reply(bridge.opNamed('auth.restorePortSession'), {'uid': 'u1'});
      await bridge.waitForOpsNamed('setDoc', count: 1);
      final frames = bridge.frames;
      final restoredAuth = frames.indexOf(bridge.opNamed('auth.restorePortSession'));
      final resubscribed = frames.indexOf(bridge.lastSubFor('rooms/a'));
      final held = frames.indexOf(bridge.opNamed('setDoc'));
      expect(resubscribed, greaterThan(restoredAuth));
      expect(held, greaterThan(resubscribed));

      reply(bridge.opNamed('setDoc'), 'done');
      expect(await write, 'done');
      expect(opsNamed('setDoc'), hasLength(1));
    });

    test('an operation held past the deadline fails once, saying it was not sent, and a later attach never sends it', () {
      fakeAsync((async) {
        final client = createClient(
          retryDelay: const Duration(milliseconds: 200),
          trackInTearDown: false,
        );
        try {
          client.connect();
          async.flushMicrotasks();
          bridge.refuseConnections = true;
          bridge.current.drop();
          async.flushMicrotasks();
          expect(client.connectionState, BridgeConnectionState.interrupted);

          client.holdDeadline = const Duration(milliseconds: 100);
          var rejections = 0;
          Object? caught;
          client.op('setDoc', {'path': 'rooms/a'}).then(
            (_) {},
            onError: (Object error) {
              rejections++;
              caught = error;
            },
          );
          async.elapse(const Duration(milliseconds: 100));
          expect(
            caught,
            isA<PyricBridgeException>()
                .having((e) => e.code, 'code', 'unavailable')
                .having((e) => e.message, 'message', _notRestored),
          );

          bridge.refuseConnections = false;
          async.elapse(const Duration(milliseconds: 100));
          async.flushMicrotasks();
          expect(client.isConnected, isTrue);

          var laterDone = false;
          client.op('getDoc', {'path': 'rooms/b'}).then((_) => laterDone = true);
          async.flushMicrotasks();
          reply(bridge.opNamed('getDoc'), null);
          async.flushMicrotasks();
          expect(laterDone, isTrue);
          expect(opsNamed('setDoc'), isEmpty);
          expect(rejections, 1);
        } finally {
          client.disconnect();
          async.flushMicrotasks();
        }
      });
    });

    test('a failed Auth restore on a replaced host fails held operations without sending them', () async {
      final client = await attachedThenDropped();
      client.restoreAuth = (op) async {
        await op('auth.restorePortSession', {'uid': 'u1', 'tenantId': null});
      };
      final write = client.op('setDoc', {'path': 'rooms/a'});
      final failure = expectLater(
        write,
        throwsA(isA<PyricBridgeException>()
            .having((e) => e.code, 'code', 'unavailable')
            .having((e) => e.message, 'message',
                'The bridge connection was restored, but the signed-in user could not be restored on the new host. The request was not sent.')),
      );

      bridge.hostInstanceId = 'host-b';
      bridge.refuseConnections = false;
      await bridge.waitForOpsNamed('auth.restorePortSession', count: 1);
      bridge.current.deliver({
        'type': 'worker-res',
        'id': bridge.opNamed('auth.restorePortSession')['id'],
        'ok': false,
        'error': {'code': 'internal', 'message': 'restore failed'},
      });
      await failure;
      await waitForState(client, BridgeConnectionState.attached);
      await flushMicrotasks();
      expect(opsNamed('setDoc'), isEmpty);
    });

    test('an operation issued while held operations are being sent goes after them', () async {
      final client = await attachedThenDropped();
      final a = client.op('setDoc', {'path': 'rooms/a'});
      final b = client.op('setDoc', {'path': 'rooms/b'});
      Future<dynamic>? c;
      bridge.onFrame = (frame) {
        final isHeldA = frame['type'] == 'worker-op' && (frame['op'] as Map)['path'] == 'rooms/a';
        if (isHeldA) c = client.op('setDoc', {'path': 'rooms/c'});
      };

      bridge.refuseConnections = false;
      await bridge.waitForOpsNamed('setDoc', count: 3);
      expect(opsNamed('setDoc').map((f) => (f['op'] as Map)['path']),
          ['rooms/a', 'rooms/b', 'rooms/c']);
      for (final frame in opsNamed('setDoc')) {
        reply(frame, 'done');
      }
      expect(await Future.wait([a, b, c!]), ['done', 'done', 'done']);
    });

    test('disconnect while holding fails held operations once and sends none', () async {
      final client = await attachedThenDropped();
      final settled = <String>[];
      final first = client.op('setDoc', {'path': 'rooms/a'});
      final second = client.op('getDoc', {'path': 'rooms/b'});
      first.then((_) {}, onError: (_) => settled.add('first')).ignore();
      second.then((_) {}, onError: (_) => settled.add('second')).ignore();
      await flushMicrotasks();
      expect(settled, isEmpty, reason: 'held, neither sent nor failed');

      await client.disconnect();
      final closed = throwsA(isA<PyricBridgeException>()
          .having((e) => e.code, 'code', 'unavailable')
          .having((e) => e.message, 'message', 'PyricBridgeClient disconnected.'));
      await expectLater(first, closed);
      await expectLater(second, closed);
      bridge.refuseConnections = false;
      await flushMicrotasks();
      expect(settled, ['first', 'second']);
      expect(bridge.ofType('worker-op'), isEmpty);
    });

    test('without retryInitialConnection, an operation issued before the first attach fails once when the attempt fails', () async {
      bridge.refuseConnections = true;
      final client = createClient();
      await expectLater(
        client.op('getDoc', {'path': 'rooms/a'}),
        throwsA(isA<PyricBridgeException>().having((e) => e.code, 'code', 'unavailable')),
      );
      expect(client.isDisposed, isTrue);
      expect(bridge.ofType('worker-op'), isEmpty);
    });
  });
}
