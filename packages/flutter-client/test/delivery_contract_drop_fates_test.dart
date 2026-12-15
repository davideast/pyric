import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_auth.dart';
import 'package:pyric_firestore/pyric_database.dart';

import 'auth/mock_bridge_helper.dart' show setupMockFirebase;
import 'helpers/fake_bridge.dart';

void main() {
  late FakeBridge bridge;
  late PyricBridgeClient client;
  late PyricFirebaseAuthPlatform auth;
  late PyricDatabase db;

  setUp(() async {
    setupMockFirebase();
    bridge = FakeBridge();
    client = PyricBridgeClient(
      channelFactory: bridge.connect,
      reconnectDelay: (_) => Duration.zero,
    );
    auth = PyricFirebaseAuthPlatform(bridgeClient: client);
    db = PyricDatabase(bridgeClient: client, credentialsProvider: auth);
    await client.connect();
    await bridge.waitForSubTarget('authState');
    await bridge.waitForSubTarget('idToken');
  });

  tearDown(() async {
    await client.disconnect();
    await auth.dispose();
  });

  List<Map<String, dynamic>> opsNamed(String method) => bridge
      .ofType('worker-op')
      .where((f) => (f['op'] as Map)['method'] == method)
      .toList();

  Future<void> waitForState(BridgeConnectionState target) {
    if (client.connectionState == target) return Future.value();
    return client.connectionStates.firstWhere((s) => s == target).then((_) {});
  }

  void reply(Map<String, dynamic> frame, dynamic value) {
    bridge.current.deliver({
      'type': 'worker-res',
      'id': frame['id'],
      'ok': true,
      'value': value,
    });
  }

  group('ADR-0019 (2026-10-18) RTDB in-flight-at-drop fates', () {
    test('resend table: RTDB writes and gets re-hold in issue order, ignore stale replies, and precede newly held ops', () async {
      final resendMethods = <({String method, Future<dynamic> Function() call})>[
        (
          method: 'rtdb.set',
          call: () => db.ref('items/set').set({'v': 1}),
        ),
        (
          method: 'rtdb.setPriority',
          call: () => db.ref('items/prio').setPriority(10),
        ),
        (
          method: 'rtdb.setWithPriority',
          call: () => db.ref('items/withPrio').setWithPriority('x', 2),
        ),
        (
          method: 'rtdb.update',
          call: () => db.ref('items/update').update({'a': 1}),
        ),
        (
          method: 'rtdb.remove',
          call: () => db.ref('items/remove').remove(),
        ),
        (
          method: 'rtdb.push',
          call: () => client.op('rtdb.push', {'path': '/items/list', 'value': 'k'}),
        ),
        (
          method: 'rtdb.get',
          call: () => db.ref('items/get').get(),
        ),
      ];

      final outcomes = <String, String>{};
      final futures = <Future<void>>[];
      for (final entry in resendMethods) {
        futures.add(
          entry.call().then(
            (_) => outcomes[entry.method] = 'resolved',
            onError: (Object e) => outcomes[entry.method] = 'error:$e',
          ),
        );
      }

      for (final entry in resendMethods) {
        await bridge.waitForOpsNamed(entry.method, count: 1);
      }
      final firstIds = {
        for (final entry in resendMethods)
          entry.method: opsNamed(entry.method).single['id'] as String,
      };

      // Hold the socket closed across drop so we can queue a post-drop op.
      bridge.refuseConnections = true;
      bridge.current.drop();
      await waitForState(BridgeConnectionState.interrupted);
      await flushMicrotasks();

      expect(outcomes, isEmpty, reason: 'in-flight RTDB writes/gets must not fail at drop');

      final laterWrite = client.op('setDoc', {'path': 'rooms/later'});
      final laterGate = CountGate();
      Object? laterError;
      laterWrite.then(
        (_) => laterGate.tick(),
        onError: (Object e) {
          laterError = e;
          laterGate.tick();
        },
      );

      // Even if holdDeadline passes for laterWrite, re-held RTDB ops have no deadline.
      client.holdDeadline = const Duration(milliseconds: 20);
      final expiredOp = db.ref('items/whileDown').set('down');
      await expectLater(
        expiredOp,
        throwsA(isA<PyricBridgeException>()
            .having((e) => e.message, 'message', bridgeHoldExpiredMessage)),
      );
      expect(outcomes, isEmpty, reason: 're-held RTDB ops have no 10s hold deadline');

      client.holdDeadline = bridgeDefaultHoldDeadline;
      bridge.refuseConnections = false;

      for (final entry in resendMethods) {
        await bridge.waitForOpsNamed(entry.method, count: 2);
      }
      await bridge.waitForOpsNamed('setDoc', count: 1);

      final secondIds = {
        for (final entry in resendMethods)
          entry.method: opsNamed(entry.method).last['id'] as String,
      };
      for (final entry in resendMethods) {
        expect(secondIds[entry.method], isNot(firstIds[entry.method]));
      }

      // Issue order preserved and ahead of later ops issued while interrupted.
      final resentIndices = [
        for (final entry in resendMethods)
          bridge.frames.indexOf(opsNamed(entry.method).last),
      ];
      for (var i = 1; i < resentIndices.length; i++) {
        expect(resentIndices[i], greaterThan(resentIndices[i - 1]));
      }
      final laterIdx = bridge.frames.indexOf(opsNamed('setDoc').single);
      expect(laterIdx, greaterThan(resentIndices.last));

      // Late reply for dropped socket's request id must settle nothing.
      bridge.current.deliver({
        'type': 'worker-res',
        'id': firstIds['rtdb.set'],
        'ok': false,
        'error': {'code': 'internal', 'message': 'stale'},
      });
      await flushMicrotasks();
      expect(outcomes.containsKey('rtdb.set'), isFalse);

      // Deliver replies to the re-sent request ids.
      for (final entry in resendMethods) {
        final frame = opsNamed(entry.method).last;
        if (entry.method == 'rtdb.get') {
          reply(frame, {'key': 'get', 'exists': true, 'value': 42});
        } else {
          reply(frame, null);
        }
      }
      reply(opsNamed('setDoc').single, 'ok');

      await Future.wait(futures);
      await laterGate.atLeast(1);
      expect(laterError, isNull);
      expect(
        outcomes.values,
        everyElement('resolved'),
        reason: 'outcomes: $outcomes',
      );
    });

    test('resend table: survives consecutive drops and fails on disconnect or auth restore failure', () async {
      final write = db.ref('items/multi').set('v');
      await bridge.waitForOpsNamed('rtdb.set', count: 1);

      // First drop: re-held and re-sent on socket 2.
      bridge.current.drop();
      await bridge.waitForOpsNamed('rtdb.set', count: 2);

      // Second drop while still awaiting socket 2 reply: re-held again.
      bridge.refuseConnections = true;
      bridge.current.drop();
      await waitForState(BridgeConnectionState.interrupted);
      await flushMicrotasks();

      // Policy close (1008) / disconnect fails the re-held op once with close error.
      await expectLater(
        Future.wait([
          expectLater(
            write,
            throwsA(isA<PyricBridgeException>()
                .having((e) => e.code, 'code', 'unavailable')
                .having((e) => e.message, 'message', 'PyricBridgeClient disconnected.')),
          ),
          client.disconnect(),
        ]),
        completes,
      );
    });

    test('resend table: fails without sending if Auth restore fails on replaced host', () async {
      client.restoreAuth = (op) async {
        await op('auth.restorePortSession', {'uid': 'u1', 'tenantId': null});
      };
      final write = db.ref('items/replaced').set('v');
      await bridge.waitForOpsNamed('rtdb.set', count: 1);

      bridge.hostInstanceId = 'host-b';
      bridge.current.drop();
      await bridge.waitForOpsNamed('auth.restorePortSession', count: 1);

      final restoreOp = opsNamed('auth.restorePortSession').single;
      bridge.current.deliver({
        'type': 'worker-res',
        'id': restoreOp['id'],
        'ok': false,
        'error': {'code': 'internal', 'message': 'restore failed'},
      });

      await expectLater(
        write,
        throwsA(isA<PyricBridgeException>()
            .having((e) => e.code, 'code', 'unavailable')
            .having((e) => e.message, 'message', bridgeAuthRestoreFailedMessage)),
      );
      await flushMicrotasks();
      expect(opsNamed('rtdb.set'), hasLength(1));
    });

    test('forget table: in-flight onDisconnect ops never settle and are never re-sent', () async {
      final od = db.ref('presence/u1').onDisconnect();
      final calls = <Future<void>>[
        od.set('offline'),
        od.setWithPriority('offline', 1),
        od.update({'state': 'offline'}),
        od.remove(),
        od.cancel(),
      ];
      var settledCount = 0;
      for (final f in calls) {
        f.then((_) => settledCount++, onError: (_) => settledCount++).ignore();
      }

      await bridge.waitForOpsNamed('rtdb.onDisconnectSet', count: 2);
      await bridge.waitForOpsNamed('rtdb.onDisconnectUpdate', count: 1);
      await bridge.waitForOpsNamed('rtdb.onDisconnectRemove', count: 1);
      await bridge.waitForOpsNamed('rtdb.onDisconnectCancel', count: 1);

      final oldIds = [
        ...opsNamed('rtdb.onDisconnectSet'),
        ...opsNamed('rtdb.onDisconnectUpdate'),
        ...opsNamed('rtdb.onDisconnectRemove'),
        ...opsNamed('rtdb.onDisconnectCancel'),
      ].map((f) => f['id'] as String).toList();

      bridge.current.drop();
      await bridge.waitForSocketCount(2);
      await waitForState(BridgeConnectionState.attached);
      await flushMicrotasks();

      expect(opsNamed('rtdb.onDisconnectSet'), hasLength(2));
      expect(opsNamed('rtdb.onDisconnectUpdate'), hasLength(1));
      expect(opsNamed('rtdb.onDisconnectRemove'), hasLength(1));
      expect(opsNamed('rtdb.onDisconnectCancel'), hasLength(1));

      // Even if a late reply arrives for an old id, nothing settles.
      for (final id in oldIds) {
        bridge.current.deliver({'type': 'worker-res', 'id': id, 'ok': true, 'value': null});
      }
      await flushMicrotasks();
      expect(settledCount, 0);

      // Even after disconnect(), forgotten onDisconnect calls never settle.
      await client.disconnect();
      await flushMicrotasks();
      expect(settledCount, 0);
    });

    test('disconnect table: in-flight rtdb.transactionCommit rejects with disconnect and runTransaction does not retry', () async {
      var handlerCalls = 0;
      final txFuture = db.ref('counters/a').runTransaction((mutable) {
        handlerCalls++;
        mutable.value = ((mutable.value as int?) ?? 0) + 1;
        return Transaction.success(mutable);
      });

      await bridge.waitForOpsNamed('rtdb.get', count: 1);
      reply(opsNamed('rtdb.get').single, {'key': 'a', 'exists': true, 'value': 5});

      await bridge.waitForOpsNamed('rtdb.transactionCommit', count: 1);

      Object? caught;
      final done = Completer<void>();
      txFuture.then(
        (_) => done.complete(),
        onError: (Object e) {
          caught = e;
          done.complete();
        },
      );

      bridge.current.drop();
      await done.future;

      expect(caught, isA<Exception>());
      expect(caught, isNot(isA<PyricBridgeException>()));
      expect(caught.toString(), contains('disconnect'));
      expect(handlerCalls, 1);

      await bridge.waitForSocketCount(2);
      await waitForState(BridgeConnectionState.attached);
      await flushMicrotasks();
      expect(opsNamed('rtdb.transactionCommit'), hasLength(1));
    });

    test('rtdb.get inside runTransaction read phase is re-sent across drop and completes transaction', () async {
      final txFuture = db.ref('counters/b').runTransaction((mutable) {
        mutable.value = ((mutable.value as int?) ?? 0) + 10;
        return Transaction.success(mutable);
      });

      await bridge.waitForOpsNamed('rtdb.get', count: 1);
      bridge.current.drop();
      await bridge.waitForOpsNamed('rtdb.get', count: 2);

      reply(opsNamed('rtdb.get').last, {'key': 'b', 'exists': true, 'value': 7});
      await bridge.waitForOpsNamed('rtdb.transactionCommit', count: 1);
      reply(opsNamed('rtdb.transactionCommit').single, {
        'committed': true,
        'snapshot': {'key': 'b', 'exists': true, 'value': 17},
      });

      final result = await txFuture;
      expect(result.committed, isTrue);
      expect(result.snapshot.value, 17);
    });

    test('non-RTDB and goOffline/goOnline ops in flight still fail once with unavailable', () async {
      final offline = db.goOffline();
      final docWrite = client.op('setDoc', {'path': 'rooms/a'});
      await bridge.waitForOpsNamed('rtdb.goOffline', count: 1);
      await bridge.waitForOpsNamed('setDoc', count: 1);

      final offlineErr = expectLater(
        offline,
        throwsA(isA<PyricBridgeException>()
            .having((e) => e.code, 'code', 'unavailable')
            .having((e) => e.message, 'message', bridgeConnectionLostMessage)),
      );
      final docErr = expectLater(
        docWrite,
        throwsA(isA<PyricBridgeException>()
            .having((e) => e.code, 'code', 'unavailable')
            .having((e) => e.message, 'message', bridgeConnectionLostMessage)),
      );

      bridge.current.drop();
      await Future.wait([offlineErr, docErr]);
      await bridge.waitForSocketCount(2);
      await waitForState(BridgeConnectionState.attached);
      await flushMicrotasks();
      expect(opsNamed('rtdb.goOffline'), hasLength(1));
      expect(opsNamed('setDoc'), hasLength(1));
    });
  });
}
