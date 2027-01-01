import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_functions.dart';

class _RecordingTransport implements FunctionsHttpTransport {
  final List<({Uri uri, Map<String, String> headers})> calls =
      <({Uri uri, Map<String, String> headers})>[];

  @override
  Future<FunctionsHttpResponse> postJson({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) async {
    calls.add((uri: uri, headers: Map<String, String>.from(headers)));
    return const FunctionsHttpResponse(statusCode: 200, body: '{"result":{"ok":true}}');
  }

  @override
  Future<FunctionsSseStreamResponse> postSse({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) async {
    calls.add((uri: uri, headers: Map<String, String>.from(headers)));
    return const FunctionsSseStreamResponse(
      statusCode: 200,
      byteStream: Stream<List<int>>.empty(),
    );
  }

  @override
  void close() {}
}

Matcher _throwsFunctionsCode(String code) {
  return throwsA(
    isA<FirebaseFunctionsException>().having((e) => e.code, 'code', equals(code)),
  );
}

void main() {
  tearDown(() async {
    await FirebaseFunctions.clearInstancesForTest();
  });

  group('functions-flutter#use-functions-emulator (unit)', () {
    test('normalizes valid hosts, IPv6 literals, 10.0.2.2, HTTP(S) prefixes, and port bounds', () {
      final cases = <(String, int, String)>[
        ('127.0.0.1', 1, 'http://127.0.0.1:1'),
        ('127.0.0.1', 80, 'http://127.0.0.1:80'),
        ('127.0.0.1', 65535, 'http://127.0.0.1:65535'),
        ('  10.0.2.2  ', 5001, 'http://127.0.0.1:5001'),
        ('localhost', 5001, 'http://localhost:5001'),
        ('192.168.1.10', 5001, 'http://192.168.1.10:5001'),
        ('::1', 5001, 'http://[::1]:5001'),
        ('[::1]', 5001, 'http://[::1]:5001'),
        ('0:0:0:0:0:0:0:1', 5001, 'http://[0:0:0:0:0:0:0:1]:5001'),
        ('2001:db8::1', 5001, 'http://[2001:db8::1]:5001'),
        ('::ffff:127.0.0.1', 5001, 'http://[::ffff:127.0.0.1]:5001'),
        ('http://127.0.0.1', 80, 'http://127.0.0.1:80'),
        ('HTTP://10.0.2.2/', 5001, 'http://127.0.0.1:5001'),
        ('https://127.0.0.1', 443, 'https://127.0.0.1:443'),
        ('HTTPS://[::1]//', 5001, 'https://[::1]:5001'),
      ];
      for (final (host, port, expected) in cases) {
        expect(
          normalizeEmulatorOrigin(host, port),
          equals(expected),
          reason: '($host, $port)',
        );
      }
    });

    test('rejects empty/malformed hosts and out-of-range ports without clobbering active origin', () async {
      final invalid = <(String, int)>[
        ('', 5001),
        ('   ', 5001),
        ('[]', 5001),
        ('http://', 5001),
        ('https://', 5001),
        ('http:///', 5001),
        ('http://:9999', 5001),
        ('http://[::1', 5001),
        ('http://::1', 5001),
        ('http://127.0.0.1:80', 5001),
        ('http://127.0.0.1:9999', 5001),
        ('http://127.0.0.1:', 5001),
        ('http://[::1]:9999', 5001),
        ('http://user@127.0.0.1', 5001),
        ('http://127.0.0.1/path', 5001),
        ('http://127.0.0.1?x=1', 5001),
        ('http://127.0.0.1#frag', 5001),
        ('http://host with space', 5001),
        ('127.0.0.1:5001', 5001),
        ('localhost:8080', 5001),
        ('127.0.0.1:', 5001),
        ('[::1', 5001),
        ('::1]', 5001),
        ('[[::1]]', 5001),
        ('[127.0.0.1]', 5001),
        ('[10.0.2.2]', 5001),
        ('[localhost]', 5001),
        ('[not-ipv6]', 5001),
        (':::', 5001),
        ('1:2:3', 5001),
        ('host with space', 5001),
        ('127.0.0.1/path', 5001),
        ('127.0.0.1?x=1', 5001),
        ('127.0.0.1#frag', 5001),
        ('user@127.0.0.1', 5001),
        (r'127.0.0.1\evil', 5001),
        ('127.0.0.1%2f', 5001),
        ('a\rb', 5001),
        ('127.0.0.1\x00', 5001),
        ('ws://127.0.0.1', 5001),
        ('ftp://127.0.0.1', 5001),
        ('127.0.0.1', -1),
        ('127.0.0.1', 0),
        ('127.0.0.1', 65536),
        ('127.0.0.1', 100000),
      ];

      final transport = _RecordingTransport();
      final fn = FirebaseFunctions(
        projectId: 'demo-project',
        region: 'https://functions.example.com/api',
        transport: transport,
      )..useFunctionsEmulator('10.0.2.2', 5001);

      for (final (host, port) in invalid) {
        expect(
          () => normalizeEmulatorOrigin(host, port),
          throwsArgumentError,
          reason: 'normalize($host, $port)',
        );
        expect(
          () => fn.useFunctionsEmulator(host, port),
          throwsArgumentError,
          reason: 'useFunctionsEmulator($host, $port)',
        );
      }

      await fn.httpsCallable('itemsEcho').call<Object?>(null);
      expect(
        transport.calls.single.uri.toString(),
        equals('http://127.0.0.1:5001/demo-project/us-central1/itemsEcho'),
      );

      await fn.dispose();
      expect(
        () => fn.useFunctionsEmulator('127.0.0.1', 5001),
        _throwsFunctionsCode('cancelled'),
      );
    });
  });

  group('functions-flutter#cloud-run-and-custom-domain-routing (unit)', () {
    test('parses regionOrCustomDomain and classifies loopback hosts strictly', () {
      for (final blank in <String?>[null, '', '   ']) {
        final parsed = parseRegionOrCustomDomain(blank);
        expect(parsed.region, equals('us-central1'));
        expect(parsed.customDomain, isNull);
      }
      expect(parseRegionOrCustomDomain('  europe-west1  ').region, equals('europe-west1'));
      expect(
        parseRegionOrCustomDomain('  HTTP://user:pass@LOCALHOST:5000/api///?x=1#frag  ')
            .customDomain,
        equals('http://localhost:5000/api'),
      );
      expect(
        parseRegionOrCustomDomain('https://127.0.0.1:443/a%20b/').customDomain,
        equals('https://127.0.0.1/a%20b'),
      );
      expect(
        parseRegionOrCustomDomain('http://127.0.0.1:80/').customDomain,
        equals('http://127.0.0.1'),
      );
      expect(
        parseRegionOrCustomDomain('http://[::1]:5050/api/').customDomain,
        equals('http://[::1]:5050/api'),
      );
      expect(
        parseRegionOrCustomDomain('http://10.0.2.2:5050/api/').customDomain,
        equals('http://10.0.2.2:5050/api'),
      );
      for (final nonHttp in <String>[
        'ftp://127.0.0.1:5000',
        'ws://127.0.0.1:5000',
        'http://',
        'http://127.0.0.1:0',
        'http://127.0.0.1:99999',
      ]) {
        expect(parseRegionOrCustomDomain(nonHttp).customDomain, isNull, reason: nonHttp);
      }

      for (final ok in <String>[
        '127.0.0.1',
        'localhost',
        'LOCALHOST',
        '10.0.2.2',
        '::1',
        '[::1]',
        '0:0:0:0:0:0:0:1',
        '[0:0:0:0:0:0:0:1]',
        '0::1',
        '::0001',
      ]) {
        expect(isLoopbackHost(ok), isTrue, reason: ok);
      }
      for (final bad in <String>[
        '',
        ' 127.0.0.1 ',
        '0.0.0.0',
        '::',
        '[]',
        '[127.0.0.1]',
        '[10.0.2.2]',
        '[localhost]',
        '::ffff:127.0.0.1',
        '127.0.0.2',
        '10.0.2.3',
        '192.168.1.10',
        'localhost.example.com',
        '127.0.0.1.example.com',
      ]) {
        expect(isLoopbackHost(bad), isFalse, reason: bad);
      }
    });

    test('rewrites HTTPS root legacy and regional run.app URLs and refuses invalid forms', () async {
      final legacyPlain = resolveUrlCallableTarget(
        rawUrl: 'https://itemsechov2-abc123-uc.a.run.app',
        projectId: 'demo-project',
        emulatorOrigin: null,
        gatewayOrigin: 'http://127.0.0.1:4510',
      );
      expect(
        legacyPlain.uri.toString(),
        equals('http://127.0.0.1:4510/demo-project/us-central1/itemsechov2?__pyric_run_service=1'),
      );
      expect(legacyPlain.ambiguousRunWarning, contains('us-central1'));

      final legacyTrimmed = resolveUrlCallableTarget(
        rawUrl: '  https://Items-Echo-AbC123-UC.a.run.app/  ',
        projectId: 'demo-project',
        region: '   ',
        emulatorOrigin: null,
        gatewayOrigin: 'http://10.0.2.2:4510///',
      );
      expect(
        legacyTrimmed.uri.toString(),
        equals('http://127.0.0.1:4510/demo-project/us-central1/items-echo?__pyric_run_service=1'),
      );

      final legacyRegional = resolveUrlCallableTarget(
        rawUrl: 'https://items-echo-abc123-ew.a.run.app',
        projectId: 'demo-project',
        region: 'europe-west1',
        emulatorOrigin: null,
        gatewayOrigin: 'http://127.0.0.1:4510',
      );
      expect(
        legacyRegional.uri.toString(),
        equals('http://127.0.0.1:4510/demo-project/europe-west1/items-echo?__pyric_run_service=1'),
      );
      expect(legacyRegional.ambiguousRunWarning, contains('europe-west1'));
      expect(
        () => resolveUrlCallableTarget(
          rawUrl: 'https://items-echo-abc123-ew.a.run.app',
          projectId: 'demo-project',
          region: '../../__pyric',
          emulatorOrigin: null,
          gatewayOrigin: 'http://127.0.0.1:4510',
        ),
        throwsArgumentError,
      );
      expect(
        () => resolveUrlCallableTarget(
          rawUrl: 'https://items-echo-123456.us-central1.run.app',
          projectId: '../__pyric',
          emulatorOrigin: null,
          gatewayOrigin: 'http://127.0.0.1:4510',
        ),
        throwsArgumentError,
      );

      final regional = resolveUrlCallableTarget(
        rawUrl: 'https://ItemsEchoV2-123456.europe-west1.run.app/',
        projectId: 'demo-project',
        emulatorOrigin: 'http://10.0.2.2:5001//',
        gatewayOrigin: 'http://127.0.0.1:4510',
      );
      expect(
        regional.uri.toString(),
        equals('http://127.0.0.1:5001/demo-project/europe-west1/itemsechov2?__pyric_run_service=1'),
      );
      expect(regional.ambiguousRunWarning, isNull);

      final transport = _RecordingTransport();
      var tokenCalls = 0;
      final euFn = FirebaseFunctions(
        projectId: 'demo-project',
        region: 'europe-west1',
        gatewayOrigin: 'http://127.0.0.1:4510',
        transport: transport,
        authTokenProvider: () async {
          tokenCalls += 1;
          return 'demo-auth';
        },
        appCheckTokenProvider: ({required bool limitedUse}) async {
          tokenCalls += 1;
          return 'demo-app-check';
        },
      );
      await euFn
          .httpsCallableFromUrl('https://regionalitemsv2-abc123-ew.a.run.app')
          .call<Object?>(null);
      expect(
        transport.calls.single.uri.toString(),
        equals(
          'http://127.0.0.1:4510/demo-project/europe-west1/regionalitemsv2?__pyric_run_service=1',
        ),
      );
      tokenCalls = 0;

      for (final refused in <String>[
        'http://itemsechov2-abc123-uc.a.run.app',
        'http://itemsechov2-123456.us-central1.run.app',
        'https://itemsechov2-abc123-uc.a.run.app/extra',
        'https://itemsechov2-123456.us-central1.run.app/extra',
        'https://itemsechov2-123456.us-central1.run.app//',
        'https://itemsechov2-123.a.run.app',
        'https://itemsechov2-123.notaregion.run.app',
        'https://itemsechov2-123.-.run.app',
        'https://itemsechov2-123.us-central1.run.app.example.com',
        'https://sub.itemsechov2-123.us-central1.run.app',
      ]) {
        await expectLater(
          () => euFn
              .httpsCallableFromUrl(
                refused,
                options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
              )
              .call<Object?>(null),
          _throwsFunctionsCode('unavailable'),
          reason: refused,
        );
      }
      expect(tokenCalls, equals(0));
      expect(transport.calls, hasLength(1));

      for (final (projectId, emu, gw) in <(String, String?, String?)>[
        ('', null, 'http://127.0.0.1:4510'),
        ('demo-project', null, null),
        ('demo-project', null, '   '),
        ('demo-project', null, 'http://[::1'),
        ('demo-project', 'http://[::1', 'http://127.0.0.1:4510'),
      ]) {
        expect(
          () => resolveUrlCallableTarget(
            rawUrl: 'https://itemsechov2-123456.us-central1.run.app',
            projectId: projectId,
            emulatorOrigin: emu,
            gatewayOrigin: gw,
          ),
          _throwsFunctionsCode('unavailable'),
          reason: '($projectId, $emu, $gw)',
        );
      }
      expect(
        resolveUrlCallableTarget(
          rawUrl: 'http://[0:0:0:0:0:0:0:1]:4510/api/itemsEcho',
          projectId: 'demo-project',
          emulatorOrigin: null,
          gatewayOrigin: 'http://[::1',
        ).uri.toString(),
        equals('http://[0:0:0:0:0:0:0:1]:4510/api/itemsEcho'),
      );
    });

    test('normalizes customDomain and gateway origins and blocks bad schemes and traversal', () {
      expect(
        resolveNamedCallableTarget(
          name: 'itemsEcho',
          projectId: '',
          region: 'us-central1',
          customDomain: 'http://10.0.2.2:5050/api?x=1#frag',
          emulatorOrigin: null,
          gatewayOrigin: 'http://10.0.2.2:5050',
        ).uri.toString(),
        equals('http://127.0.0.1:5050/api/itemsEcho'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'itemsEcho',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: 'http://user:pass@127.0.0.1:5050/api//',
          emulatorOrigin: null,
          gatewayOrigin: 'http://[::1',
        ).uri.toString(),
        equals('http://127.0.0.1:5050/api/itemsEcho'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'itemsEcho',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: 'http://[0:0:0:0:0:0:0:1]:5050/api',
          emulatorOrigin: null,
          gatewayOrigin: null,
        ).uri.toString(),
        equals('http://[0:0:0:0:0:0:0:1]:5050/api/itemsEcho'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'itemsEcho',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: 'https://gateway.example.test:443/api',
          emulatorOrigin: null,
          gatewayOrigin: 'https://gateway.example.test',
        ).uri.toString(),
        equals('https://gateway.example.test/api/itemsEcho'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'itemsEcho',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: 'https://[2001:db8::1]:8443/api',
          emulatorOrigin: null,
          gatewayOrigin: 'https://[2001:0db8::1]:8443',
        ).uri.toString(),
        equals('https://[2001:db8::1]:8443/api/itemsEcho'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'itemsEcho',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: null,
          emulatorOrigin: null,
          gatewayOrigin: 'http://10.0.2.2:4400',
        ).uri.toString(),
        equals('http://127.0.0.1:4400/demo-project/us-central1/itemsEcho'),
      );

      for (final badDomain in <String>[
        '',
        '   ',
        'ftp://127.0.0.1:5000',
        'file://localhost/etc',
        'ws://127.0.0.1:5000',
        '//127.0.0.1:5000',
        'http://',
        'http://[::1',
        'http://127.0.0.1:99999',
        'http://127.0.0.1:5000@functions.example.com',
        'http://gateway.example.test/api',
        'https://gateway.example.test:8443/api',
      ]) {
        expect(
          () => resolveNamedCallableTarget(
            name: 'itemsEcho',
            projectId: 'demo-project',
            region: 'us-central1',
            customDomain: badDomain,
            emulatorOrigin: null,
            gatewayOrigin: 'https://gateway.example.test',
          ),
          _throwsFunctionsCode('unavailable'),
          reason: badDomain,
        );
      }

      for (final (projectId, emu, gw) in <(String, String?, String?)>[
        ('', null, 'http://127.0.0.1:4400'),
        ('', 'http://127.0.0.1:5001', null),
        ('demo-project', null, '   '),
        ('demo-project', 'ftp://127.0.0.1:5001', 'http://127.0.0.1:4400'),
      ]) {
        expect(
          () => resolveNamedCallableTarget(
            name: 'itemsEcho',
            projectId: projectId,
            region: 'us-central1',
            customDomain: null,
            emulatorOrigin: emu,
            gatewayOrigin: gw,
          ),
          _throwsFunctionsCode('unavailable'),
          reason: '($projectId, $emu, $gw)',
        );
      }

      for (final badSegment in <String>[
        '',
        '  ',
        '..',
        '%2e%2e',
        '../../__pyric',
        'us?x=1',
        'us#f',
        r'us\a',
      ]) {
        expect(
          () => resolveNamedCallableTarget(
            name: 'health',
            projectId: 'demo-project',
            region: badSegment,
            customDomain: null,
            emulatorOrigin: null,
            gatewayOrigin: 'http://127.0.0.1:4400',
          ),
          throwsArgumentError,
          reason: 'region=$badSegment',
        );
      }
      expect(
        () => resolveNamedCallableTarget(
          name: 'health',
          projectId: '../__pyric',
          region: 'us-central1',
          customDomain: null,
          emulatorOrigin: null,
          gatewayOrigin: 'http://127.0.0.1:4400',
        ),
        throwsArgumentError,
      );
    });
  });
}
