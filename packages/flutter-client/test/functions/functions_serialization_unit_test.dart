import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_functions.dart';

class _RecordingTransport implements FunctionsHttpTransport {
  final Future<FunctionsHttpResponse> Function(
    Uri uri,
    Map<String, String> headers,
    String body,
  ) onPostJson;
  int postJsonCalls = 0;
  int postSseCalls = 0;
  final List<String> bodies = <String>[];
  final List<Uri> uris = <Uri>[];
  final List<Map<String, String>> headersList = <Map<String, String>>[];

  _RecordingTransport(this.onPostJson);

  @override
  Future<FunctionsHttpResponse> postJson({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) {
    postJsonCalls += 1;
    uris.add(uri);
    headersList.add(Map<String, String>.from(headers));
    bodies.add(body);
    return onPostJson(uri, headers, body);
  }

  @override
  Future<FunctionsSseStreamResponse> postSse({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) async {
    postSseCalls += 1;
    return const FunctionsSseStreamResponse(
      statusCode: 200,
      byteStream: Stream<List<int>>.empty(),
    );
  }

  @override
  void close() {}
}

Matcher _isFunctionsCode(String code) {
  return isA<FirebaseFunctionsException>().having(
    (e) => e.code,
    'code',
    equals(code),
  );
}

void main() {
  const minInt64 = -9223372036854775808;
  const maxInt64 = 9223372036854775807;
  final bigMinInt64 = BigInt.parse('-9223372036854775808');
  final bigMaxInt64 = BigInt.parse('9223372036854775807');
  final bigAboveInt64 = BigInt.parse('9223372036854775808');
  final bigMaxUint64 = BigInt.parse('18446744073709551615');

  group('functions-flutter#int64-and-bigint-serialization (unit)', () {
    test('encodes exact 53-bit/64-bit boundaries, BigInt, doubles, typed lists, and DAGs', () {
      expect(encodeCallableData(9007199254740991), equals(9007199254740991));
      expect(encodeCallableData(-9007199254740991), equals(-9007199254740991));
      expect(
        encodeCallableData(9007199254740992),
        equals(<String, Object?>{'@type': int64TypeUrl, 'value': '9007199254740992'}),
      );
      expect(
        encodeCallableData(-9007199254740992),
        equals(<String, Object?>{'@type': int64TypeUrl, 'value': '-9007199254740992'}),
      );
      expect(
        encodeCallableData(maxInt64),
        equals(<String, Object?>{'@type': int64TypeUrl, 'value': '9223372036854775807'}),
      );
      expect(
        encodeCallableData(minInt64),
        equals(<String, Object?>{'@type': int64TypeUrl, 'value': '-9223372036854775808'}),
      );

      for (final (value, expectedType) in <(BigInt, String)>[
        (BigInt.zero, int64TypeUrl),
        (BigInt.from(42), int64TypeUrl),
        (BigInt.from(-42), int64TypeUrl),
        (bigMinInt64, int64TypeUrl),
        (bigMaxInt64, int64TypeUrl),
        (bigAboveInt64, uint64TypeUrl),
        (bigMaxUint64, uint64TypeUrl),
      ]) {
        expect(
          encodeCallableData(value),
          equals(<String, Object?>{'@type': expectedType, 'value': value.toString()}),
        );
      }

      final negZero = encodeCallableData(-0.0) as double;
      expect(negZero.isNegative, isTrue);
      expect(encodeCallableData(double.minPositive), equals(double.minPositive));
      expect(encodeCallableData(double.maxFinite), equals(double.maxFinite));
      expect(encodeCallableData(-double.maxFinite), equals(-double.maxFinite));
      expect(encodeCallableData(9007199254740992.0), equals(9007199254740992.0));
      expect(encodeCallableData(1e20), equals(1e20));
      expect(encodeCallableData(1e25), equals(1e25));

      expect(
        encodeCallableData(<String, Object?>{
          'u8': Uint8List.fromList(<int>[0, 127, 255]),
          'i32': Int32List.fromList(<int>[-2147483648, 2147483647]),
          'i64': Int64List.fromList(<int>[9007199254740991, 9007199254740993, minInt64]),
          'f32': Float32List.fromList(<double>[1.5, -2.25]),
          'f64': Float64List.fromList(<double>[0.5, double.maxFinite]),
        }),
        equals(<String, Object?>{
          'u8': <Object?>[0, 127, 255],
          'i32': <Object?>[-2147483648, 2147483647],
          'i64': <Object?>[
            9007199254740991,
            <String, Object?>{'@type': int64TypeUrl, 'value': '9007199254740993'},
            <String, Object?>{'@type': int64TypeUrl, 'value': '-9223372036854775808'},
          ],
          'f32': <Object?>[1.5, -2.25],
          'f64': <Object?>[0.5, double.maxFinite],
        }),
      );

      final shared = <String, Object?>{'id': 'items/item-1'};
      final encodedDag = encodeCallableData(<Object?>[shared, shared]) as List<Object?>;
      shared['id'] = 'mutated';
      expect(
        encodedDag,
        equals(<Object?>[
          <String, Object?>{'id': 'items/item-1'},
          <String, Object?>{'id': 'items/item-1'},
        ]),
      );
      expect(identical(encodedDag[0], encodedDag[1]), isFalse);
    });

    test('decodes Int64Value and UInt64Value boundaries, extra keys, null @type, and DAGs', () {
      expect(decodeCallableData(<String, Object?>{'@type': int64TypeUrl, 'value': '0'}), equals(0));
      expect(decodeCallableData(<String, Object?>{'@type': int64TypeUrl, 'value': '-0'}), equals(0));
      expect(
        decodeCallableData(<String, Object?>{'@type': int64TypeUrl, 'value': '-9223372036854775808'}),
        allOf(isA<int>(), equals(minInt64)),
      );
      expect(
        decodeCallableData(<String, Object?>{'@type': int64TypeUrl, 'value': '9223372036854775807'}),
        allOf(isA<int>(), equals(maxInt64)),
      );
      expect(
        decodeCallableData(<String, Object?>{
          '@type': int64TypeUrl,
          'value': '9007199254740995',
          'extra': 'ignored',
        }),
        equals(9007199254740995),
      );
      expect(decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '0'}), equals(0));
      expect(
        decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '9223372036854775807'}),
        allOf(isA<int>(), equals(maxInt64)),
      );
      expect(
        decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '9223372036854775808'}),
        allOf(isA<BigInt>(), equals(bigAboveInt64)),
      );
      expect(
        decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '18446744073709551615'}),
        allOf(isA<BigInt>(), equals(bigMaxUint64)),
      );
      expect(
        decodeCallableData(<String, Object?>{'@type': null, 'value': 'plain'}),
        equals(<String, dynamic>{'@type': null, 'value': 'plain'}),
      );

      final shared = <String, Object?>{'@type': int64TypeUrl, 'value': '7'};
      final decodedList = decodeCallableData(<Object?>[shared, shared]);
      expect(decodedList, isA<List<dynamic>>());
      expect(decodedList, equals(<dynamic>[7, 7]));
    });
  });

  group('functions-flutter#payload-and-type-wrapper-validation (unit)', () {
    test('encodeCallableData rejects non-finite, non-String keys, unsupported, and cyclic inputs', () {
      final cyclicList = <Object?>[];
      cyclicList.add(cyclicList);
      final cyclicMap = <String, Object?>{};
      cyclicMap['self'] = cyclicMap;
      final mutualMap = <String, Object?>{};
      final mutualList = <Object?>[mutualMap];
      mutualMap['items'] = mutualList;

      final invalid = <String, Object?>{
        'nan': double.nan,
        'inf': double.infinity,
        'neg-inf': double.negativeInfinity,
        'list-nan': <Object?>[1, double.nan],
        'map-inf': <String, Object?>{'a': <String, Object?>{'b': double.infinity}},
        'f32-inf': Float32List.fromList(<double>[double.infinity]),
        'f64-nan': Float64List.fromList(<double>[1.5, double.nan]),
        'f64-neg-inf': Float64List.fromList(<double>[double.negativeInfinity]),
        'int-key': <Object?, Object?>{1: 'a'},
        'null-key': <Object?, Object?>{null: 'a'},
        'bool-key': <Object?, Object?>{true: 'a'},
        'double-key': <Object?, Object?>{1.5: 'a'},
        'object-key': <Object?, Object?>{Object(): 'a'},
        'nested-key': <String, Object?>{'items': <Object?>[<Object?, Object?>{2: 'b'}]},
        'bigint-under': bigMinInt64 - BigInt.one,
        'bigint-over': bigMaxUint64 + BigInt.one,
        'datetime': DateTime.utc(2026),
        'set': <String>{'a'},
        'object': Object(),
        'duration': const Duration(seconds: 1),
        'regexp': RegExp('a'),
        'lazy-iterable': <int>[1, 2].where((n) => n > 0),
        'cyclic-list': cyclicList,
        'cyclic-map': cyclicMap,
        'mutual-cycle': mutualMap,
      };
      for (final entry in invalid.entries) {
        expect(
          () => encodeCallableData(entry.value),
          throwsArgumentError,
          reason: entry.key,
        );
      }
    });

    test('decodeCallableData rejects non-finite, non-String keys, unsupported, and cyclic inputs', () {
      final cyclicList = <Object?>[];
      cyclicList.add(cyclicList);
      final cyclicMap = <String, Object?>{};
      cyclicMap['self'] = cyclicMap;
      final mutualMap = <String, Object?>{};
      mutualMap['items'] = <Object?>[mutualMap];

      final invalid = <String, Object?>{
        'nan': double.nan,
        'inf': double.infinity,
        'neg-inf': double.negativeInfinity,
        'json-pos-overflow': jsonDecode('1e309'),
        'json-neg-overflow': jsonDecode('-1e309'),
        'nested-overflow': jsonDecode('{"items":[1,1e309]}'),
        'colliding-int-key': <Object?, Object?>{1: 'a', '1': 'b'},
        'null-key': <Object?, Object?>{null: 'x'},
        'bool-key': <Object?, Object?>{true: 'y'},
        'nested-int-key': <String, Object?>{'doc': <Object?, Object?>{7: 'z'}},
        'wrapper-with-int-key': <Object?, Object?>{
          '@type': int64TypeUrl,
          'value': '42',
          123: 'bad',
        },
        'datetime': DateTime.utc(2026),
        'set': <int>{1},
        'bigint': BigInt.one,
        'object': Object(),
        'cyclic-list': cyclicList,
        'cyclic-map': cyclicMap,
        'mutual-cycle': mutualMap,
      };
      for (final entry in invalid.entries) {
        expect(
          () => decodeCallableData(entry.value),
          throwsArgumentError,
          reason: entry.key,
        );
      }
    });

    test('decodeCallableData rejects unknown/non-String @type and malformed 64-bit wrappers', () {
      final malformed = <String, Object?>{
        'unknown': <String, Object?>{'@type': 'type.googleapis.com/unknown.Item', 'value': '1'},
        'empty-type': <String, Object?>{'@type': '', 'value': '1'},
        'int-type': <String, Object?>{'@type': 123, 'value': '1'},
        'zero-type': <String, Object?>{'@type': 0, 'value': '1'},
        'bool-true-type': <String, Object?>{'@type': true, 'value': '1'},
        'bool-false-type': <String, Object?>{'@type': false, 'value': '1'},
        'list-type': <String, Object?>{'@type': <Object?>[int64TypeUrl], 'value': '1'},
        'map-type': <String, Object?>{'@type': <String, Object?>{'k': 'v'}, 'value': '1'},
        'int64-missing': <String, Object?>{'@type': int64TypeUrl},
        'int64-null': <String, Object?>{'@type': int64TypeUrl, 'value': null},
        'int64-int': <String, Object?>{'@type': int64TypeUrl, 'value': 42},
        'int64-bool': <String, Object?>{'@type': int64TypeUrl, 'value': true},
        'int64-empty': <String, Object?>{'@type': int64TypeUrl, 'value': ''},
        'int64-decimal': <String, Object?>{'@type': int64TypeUrl, 'value': '1.5'},
        'int64-exp': <String, Object?>{'@type': int64TypeUrl, 'value': '1e5'},
        'int64-hex': <String, Object?>{'@type': int64TypeUrl, 'value': '0x10'},
        'int64-plus': <String, Object?>{'@type': int64TypeUrl, 'value': '+42'},
        'int64-lead-space': <String, Object?>{'@type': int64TypeUrl, 'value': ' 42'},
        'int64-trail-space': <String, Object?>{'@type': int64TypeUrl, 'value': '42 '},
        'int64-nan': <String, Object?>{'@type': int64TypeUrl, 'value': 'NaN'},
        'int64-inf': <String, Object?>{'@type': int64TypeUrl, 'value': 'Infinity'},
        'int64-neg-inf': <String, Object?>{'@type': int64TypeUrl, 'value': '-Infinity'},
        'int64-over': <String, Object?>{'@type': int64TypeUrl, 'value': '9223372036854775808'},
        'int64-under': <String, Object?>{'@type': int64TypeUrl, 'value': '-9223372036854775809'},
        'uint64-neg-zero': <String, Object?>{'@type': uint64TypeUrl, 'value': '-0'},
        'uint64-neg-one': <String, Object?>{'@type': uint64TypeUrl, 'value': '-1'},
        'uint64-plus': <String, Object?>{'@type': uint64TypeUrl, 'value': '+1'},
        'uint64-over': <String, Object?>{'@type': uint64TypeUrl, 'value': '18446744073709551616'},
      };
      for (final entry in malformed.entries) {
        expect(
          () => decodeCallableData(entry.value),
          throwsFormatException,
          reason: entry.key,
        );
      }
    });

    test('errorForCallableResponse decodes 64-bit details and maps invalid details to internal', () {
      final valid = errorForCallableResponse(400, <String, Object?>{
        'error': <String, Object?>{
          'status': 'FAILED_PRECONDITION',
          'message': 'limit',
          'details': <String, Object?>{
            'min': <String, Object?>{'@type': int64TypeUrl, 'value': '-9223372036854775808'},
            'umax': <String, Object?>{'@type': uint64TypeUrl, 'value': '18446744073709551615'},
          },
        },
      });
      expect(valid?.code, equals('failed-precondition'));
      expect(valid?.details, equals(<String, Object?>{'min': minInt64, 'umax': bigMaxUint64}));

      final cyclic = <String, Object?>{};
      cyclic['self'] = cyclic;
      final badDetails = <String, Object?>{
        'unknown-type': <String, Object?>{'@type': 'type.googleapis.com/unknown.Err', 'value': '1'},
        'int-type': <String, Object?>{'@type': 123, 'value': '1'},
        'uint-neg-zero': <String, Object?>{'@type': uint64TypeUrl, 'value': '-0'},
        'nan': double.nan,
        'overflow': jsonDecode('1e309'),
        'non-str-key': <Object?, Object?>{1: 'a'},
        'cyclic': cyclic,
        'unsupported': DateTime.utc(2026),
      };
      for (final entry in badDetails.entries) {
        final mapped = errorForCallableResponse(400, <String, Object?>{
          'error': <String, Object?>{
            'status': 'INVALID_ARGUMENT',
            'message': 'bad',
            'details': entry.value,
          },
        });
        expect(mapped, isNotNull, reason: entry.key);
        expect(mapped!.code, equals('internal'), reason: entry.key);
      }
    });
  });

  group('functions-flutter#named-callable-v2-and-v1 (unit)', () {
    test('resolveNamedCallableTarget strips trailing slashes and blocks traversal and query/fragment', () {
      expect(
        resolveNamedCallableTarget(
          name: '/items-echo',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: null,
          emulatorOrigin: null,
          gatewayOrigin: 'http://127.0.0.1:4400///',
        ).uri.toString(),
        equals('http://127.0.0.1:4400/demo-project/us-central1/items-echo'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'items_underscore_v2',
          projectId: 'demo-project',
          region: 'europe-west1',
          customDomain: null,
          emulatorOrigin: 'http://127.0.0.1:5001//',
          gatewayOrigin: null,
        ).uri.toString(),
        equals('http://127.0.0.1:5001/demo-project/europe-west1/items_underscore_v2'),
      );
      expect(
        resolveNamedCallableTarget(
          name: 'api/itemsEcho',
          projectId: 'demo-project',
          region: 'us-central1',
          customDomain: 'http://127.0.0.1:5000//',
          emulatorOrigin: null,
          gatewayOrigin: null,
        ).uri.toString(),
        equals('http://127.0.0.1:5000/api/itemsEcho'),
      );

      for (final badName in <String>[
        '',
        '   ',
        '///',
        '.',
        '..',
        '../europe-west1/regionalItemsV2',
        '../../../__pyric/health',
        'api/../itemsEcho',
        '%2e',
        '%2e%2e/europe-west1/regionalItemsV2',
        '.%2E/itemsEcho',
        '%2E./itemsEcho',
        'items-underscore-v2?__pyric_run_service=1',
        'itemsEcho#frag',
        r'..\itemsEcho',
      ]) {
        expect(
          () => resolveNamedCallableTarget(
            name: badName,
            projectId: 'demo-project',
            region: 'us-central1',
            customDomain: null,
            emulatorOrigin: null,
            gatewayOrigin: 'http://127.0.0.1:4400',
          ),
          throwsArgumentError,
          reason: 'name=$badName',
        );
      }
    });

    test('rejects invalid payloads and names before token lookup or transport, and handles envelopes', () async {
      var authCalls = 0;
      var appCheckCalls = 0;
      var nextResponse = const FunctionsHttpResponse(statusCode: 200, body: '{"result":null}');
      final transport = _RecordingTransport((_, __, ___) async => nextResponse);
      final fn = FirebaseFunctions(
        projectId: 'demo-project',
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: transport,
        authTokenProvider: () async {
          authCalls += 1;
          return 'demo-auth-token';
        },
        appCheckTokenProvider: ({required bool limitedUse}) async {
          appCheckCalls += 1;
          return limitedUse ? 'demo-limited' : 'demo-std';
        },
      );
      const limitedOpts = HttpsCallableOptions(limitedUseAppCheckToken: true);

      await expectLater(
        fn.httpsCallable('itemsEcho', options: limitedOpts).call(double.nan),
        throwsArgumentError,
      );
      await expectLater(
        fn.httpsCallable('itemsEcho', options: limitedOpts)(<Object?, Object?>{1: 'a'}),
        throwsArgumentError,
      );
      await expectLater(
        fn.httpsCallable('../europe-west1/other', options: limitedOpts).call(null),
        throwsArgumentError,
      );

      final streamErrors = <Object>[];
      final sub = fn
          .httpsCallable('itemsEcho', options: limitedOpts)
          .stream<Object?, Object?>(double.nan)
          .listen((_) {});
      sub.onError(streamErrors.add);
      await pumpEventQueue();
      await sub.cancel();
      expect(streamErrors, hasLength(1));
      expect(streamErrors.single, isArgumentError);

      expect(authCalls, equals(0));
      expect(appCheckCalls, equals(0));
      expect(transport.postJsonCalls, equals(0));
      expect(transport.postSseCalls, equals(0));

      final callable = fn.httpsCallable('itemsEcho');
      nextResponse = const FunctionsHttpResponse(
        statusCode: 200,
        body: '{"data":null,"result":"ignored"}',
      );
      expect((await callable.call<String?>()).data, isNull);
      expect(transport.bodies.last, equals('{"data":null}'));

      nextResponse = const FunctionsHttpResponse(
        statusCode: 200,
        body: '{"data":42,"result":99}',
      );
      final direct = await callable<int>(<String, Object?>{'id': 'items/item-1'});
      expect(direct, isA<HttpsCallableResult<int>>());
      expect(direct.data, equals(42));

      nextResponse = const FunctionsHttpResponse(statusCode: 200, body: '{"result":null}');
      await callable.call<void>();
      await expectLater(callable.call<String>(), throwsA(isA<TypeError>()));

      nextResponse = const FunctionsHttpResponse(statusCode: 200, body: '{"result":"text"}');
      await expectLater(callable.call<int>(), throwsA(isA<TypeError>()));

      nextResponse = const FunctionsHttpResponse(statusCode: 200, body: '{"result":1e309}');
      await expectLater(callable.call<Object?>(), throwsA(_isFunctionsCode('internal')));

      nextResponse = const FunctionsHttpResponse(
        statusCode: 200,
        body: '{"result":{"@type":123,"value":"1"}}',
      );
      await expectLater(callable.call<Object?>(), throwsA(_isFunctionsCode('internal')));

      await fn.dispose();
    });
  });
}
