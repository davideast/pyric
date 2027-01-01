import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseApp;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../functions/functions_live_host_helpers.dart';

const String _appId = '1:424242424242:android:flfnserval';

const List<String> _invalidWrapperCases = <String>[
  'unknown-type',
  'timestamp-type',
  'empty-type',
  'int-type',
  'zero-type',
  'bool-true-type',
  'bool-false-type',
  'list-type',
  'map-type',
  'nested-unknown-in-list',
  'nested-unknown-in-map',
  'int64-missing-value',
  'int64-num-value',
  'int64-null-value',
  'int64-bool-value',
  'int64-empty',
  'int64-decimal',
  'int64-exp',
  'int64-hex',
  'int64-plus',
  'int64-lead-space',
  'int64-trail-space',
  'int64-nan',
  'int64-inf',
  'int64-neg-inf',
  'int64-overflow',
  'int64-underflow',
  'uint64-neg-zero',
  'uint64-neg-one',
  'uint64-plus',
  'uint64-overflow',
];

Future<String> _postRawCallableJson(
  Uri gatewayUri,
  String projectId,
  String name,
  Object? data,
) async {
  final client = HttpClient();
  try {
    final uri = Uri.parse('${gatewayUri.toString()}/$projectId/us-central1/$name');
    final request = await client.postUrl(uri);
    final bytes = utf8.encode(jsonEncode(<String, Object?>{'data': data}));
    request.headers.set('Content-Type', 'application/json', preserveHeaderCase: true);
    request.contentLength = bytes.length;
    request.add(bytes);
    final response = await request.close();
    expect(response.statusCode, equals(200));
    return await utf8.decoder.bind(response).join();
  } finally {
    client.close(force: true);
  }
}

Future<({List<Object?> chunks, FirebaseFunctionsException error})> _expectStreamInternal(
  Stream<StreamResponse<Object?, Object?>> stream,
  String reason,
) async {
  final chunks = <Object?>[];
  try {
    await for (final event in stream) {
      if (event is Chunk<Object?, Object?>) {
        chunks.add(event.partialData);
      }
    }
  } on FirebaseFunctionsException catch (error) {
    expect(error.code, equals('internal'), reason: reason);
    return (chunks: chunks, error: error);
  }
  fail('Expected FirebaseFunctionsException(internal) for $reason, but stream completed.');
}

void main() {
  final bigMinInt64 = BigInt.parse('-9223372036854775808');
  final bigMaxUint64 = BigInt.parse('18446744073709551615');

  HttpOverrides? previousHttpOverrides;
  Uri? gatewayUri;
  Uri? bridgeUri;
  String projectId = 'demo-flutter-functions-ser';
  FirebaseApp? app;
  PyricBridgeClient? bridgeClient;
  PyricFirebaseAppCheckPlatform? appCheck;
  FirebaseFunctions? functions;

  setUpAll(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();

    gatewayUri = resolveSerializationFunctionsGatewayUri();
    if (gatewayUri == null) {
      return;
    }
    bridgeUri = resolveLiveFunctionsBridgeUri();
    if (bridgeUri == null) {
      fail('PYRIC_LIVE_BRIDGE_URL is required for serialization live-host run.');
    }
    projectId = resolveLiveFunctionsProjectId();
    FirebasePlatform.instance = LiveFunctionsFirebasePlatform();
    app = await Firebase.initializeApp(
      options: FirebaseOptions(
        apiKey: 'demo-flutter-functions-api-key',
        appId: _appId,
        messagingSenderId: '424242424242',
        projectId: projectId,
      ),
    );
    bridgeClient = PyricBridgeClient(
      uri: bridgeUri,
      headers: <String, dynamic>{'Host': '${bridgeUri!.host}:${bridgeUri!.port}'},
    );
    await bridgeClient!.connect();
    appCheck = PyricFirebaseAppCheckPlatform.registerWith(
      bridgeClient: bridgeClient,
    ).delegateFor(app: app!) as PyricFirebaseAppCheckPlatform;
    await appCheck!.activate(providerAndroid: const AndroidDebugProvider());

    FirebaseFunctions.registerWith(
      bridgeClient: bridgeClient,
      appCheckPlatform: appCheck,
      gatewayOrigin: gatewayUri.toString(),
    );
    functions = FirebaseFunctions.instanceFor(app: app);
  });

  tearDownAll(() async {
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    await bridgeClient?.disconnect();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Functions payload and @type validation live-host conformance', () {
    test(
      'functions-flutter#payload-and-type-wrapper-validation: '
      'rejects invalid request payloads before minting or sending and surfaces server-side rejections',
      () async {
        final cyclicList = <Object?>[];
        cyclicList.add(cyclicList);
        final cyclicMap = <String, Object?>{};
        cyclicMap['self'] = cyclicMap;
        final mutualMap = <String, Object?>{};
        mutualMap['items'] = <Object?>[mutualMap];

        final invalidPayloads = <String, Object?>{
          'nan': double.nan,
          'inf': double.infinity,
          'neg-inf': double.negativeInfinity,
          'nested-list-nan': <Object?>['items/item-1', <Object?>[double.nan]],
          'nested-map-inf': <String, Object?>{'doc': <String, Object?>{'score': double.infinity}},
          'nested-map-neg-inf': <String, Object?>{'score': double.negativeInfinity},
          'f32-inf': Float32List.fromList(<double>[1.0, double.infinity]),
          'f64-nan': Float64List.fromList(<double>[double.nan]),
          'f64-neg-inf': Float64List.fromList(<double>[double.negativeInfinity]),
          'int-key': <Object?, Object?>{123: 'bad'},
          'null-key': <Object?, Object?>{null: 'bad'},
          'bool-key': <Object?, Object?>{false: 'bad'},
          'double-key': <Object?, Object?>{2.5: 'bad'},
          'object-key': <Object?, Object?>{Object(): 'bad'},
          'nested-int-key': <String, Object?>{'items': <Object?>[<Object?, Object?>{9: 'bad'}]},
          'bigint-underflow': bigMinInt64 - BigInt.one,
          'bigint-overflow': bigMaxUint64 + BigInt.one,
          'datetime': DateTime.utc(2026),
          'set': <String>{'items/item-1'},
          'object': Object(),
          'duration': const Duration(seconds: 2),
          'cyclic-list': cyclicList,
          'cyclic-map': cyclicMap,
          'mutual-cycle': mutualMap,
        };

        if (gatewayUri == null) {
          for (final entry in invalidPayloads.entries) {
            expect(
              () => encodeCallableData(entry.value),
              throwsArgumentError,
              reason: entry.key,
            );
          }
          return;
        }

        final fn = functions!;
        final sentinel = fn.httpsCallable(
          'neverCalledSentinel',
          options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
        );
        for (final entry in invalidPayloads.entries) {
          await expectLater(
            sentinel.call<Object?>(entry.value),
            throwsArgumentError,
            reason: 'call:${entry.key}',
          );
          await expectLater(
            sentinel(entry.value),
            throwsArgumentError,
            reason: 'direct:${entry.key}',
          );
          await expectLater(
            sentinel.stream<Object?, Object?>(entry.value),
            emitsError(isArgumentError),
            reason: 'stream:${entry.key}',
          );
        }

        for (final name in <String>['itemsEchoV2', 'itemsEchoV1']) {
          final callable = fn.httpsCallable(name);
          for (final key in <String>['nan', 'infinity', 'neg-infinity']) {
            final err = await expectFunctionsExceptionCode(
              () => callable.call<Object?>(<String, Object?>{'mode': 'return-value', 'key': key}),
              'internal',
            );
            expect(err.message, equals('INTERNAL'), reason: '$name:$key');
          }

          for (final inbound in <Map<String, Object?>>[
            <String, Object?>{'@type': 'type.googleapis.com/unknown.Item', 'value': '1'},
            <String, Object?>{'@type': 123, 'value': '1'},
            <String, Object?>{'@type': true, 'value': '1'},
            <String, Object?>{'@type': <Object?>[int64TypeUrl], 'value': '1'},
            <String, Object?>{'@type': <String, Object?>{'name': int64TypeUrl}, 'value': '1'},
            <String, Object?>{'@type': int64TypeUrl, 'value': 'abc'},
          ]) {
            final err = await expectFunctionsExceptionCode(
              () => callable.call<Object?>(inbound),
              'internal',
            );
            expect(err.message, equals('INTERNAL'), reason: '$name:$inbound');
          }

          final nullType = await callable.call<Map<String, dynamic>>(
            <String, Object?>{'@type': null, 'value': 'plain'},
          );
          expect(
            nullType.data['data'],
            equals(<String, dynamic>{'@type': null, 'value': 'plain'}),
          );
        }

        print('PYRIC_FLUTTER_FUNCTIONS_PAYLOAD_VALIDATION_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#payload-and-type-wrapper-validation: '
      'rejects unknown/non-String @type, malformed 64-bit wrappers, and overflowing JSON numbers',
      () async {
        if (gatewayUri == null) {
          expect(() => decodeCallableData(jsonDecode('1e309')), throwsArgumentError);
          expect(
            () => decodeCallableData(<String, Object?>{'@type': 123, 'value': '1'}),
            throwsFormatException,
          );
          expect(
            () => decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '-0'}),
            throwsFormatException,
          );
          return;
        }

        final fn = functions!;
        for (final name in <String>['itemsEchoV2', 'itemsEchoV1']) {
          final callable = fn.httpsCallable(name);
          for (final caseName in _invalidWrapperCases) {
            final err = await expectFunctionsExceptionCode(
              () => callable.call<Object?>(<String, Object?>{
                'mode': 'return-single-wrapper',
                'caseName': caseName,
              }),
              'internal',
            );
            expect(
              err.message,
              startsWith('Response payload could not be decoded:'),
              reason: '$name:$caseName',
            );
          }

          for (final caseName in <String>[
            'unknown-type',
            'int-type',
            'bool-false-type',
            'list-type',
            'uint64-neg-zero',
            'int64-overflow',
          ]) {
            final err = await expectFunctionsExceptionCode(
              () => callable.call<Object?>(<String, Object?>{
                'mode': 'throw-wrapper-details',
                'caseName': caseName,
              }),
              'internal',
            );
            expect(
              err.message,
              startsWith('Response error details could not be decoded:'),
              reason: '$name:details:$caseName',
            );
          }
        }

        final raw = fn.httpsCallable('itemsRawEnvelope');
        for (final caseName in <String>[
          'data-unknown-type',
          'overflow-pos-inf',
          'overflow-neg-inf',
          'overflow-nested',
        ]) {
          final err = await expectFunctionsExceptionCode(
            () => raw.call<Object?>(<String, Object?>{'caseName': caseName}),
            'internal',
          );
          expect(
            err.message,
            startsWith('Response payload could not be decoded:'),
            reason: caseName,
          );
        }

        final overflowDetails = await expectFunctionsExceptionCode(
          () => raw.call<Object?>(<String, Object?>{'caseName': 'overflow-error-details'}),
          'internal',
        );
        expect(
          overflowDetails.message,
          startsWith('Response error details could not be decoded:'),
        );

        final streamFn = fn.httpsCallable('itemsStreamV2');
        for (final caseName in <String>['unknown-type', 'int-type', 'uint64-neg-zero']) {
          final badChunk = await _expectStreamInternal(
            streamFn.stream<Object?, Object?>(<String, Object?>{
              'kind': 'bad-chunk',
              'caseName': caseName,
            }),
            'chunk:$caseName',
          );
          expect(badChunk.chunks, isEmpty);

          final badResult = await _expectStreamInternal(
            streamFn.stream<Object?, Object?>(<String, Object?>{
              'kind': 'bad-result',
              'caseName': caseName,
            }),
            'result:$caseName',
          );
          expect(badResult.chunks, equals(<Object?>['before-bad']));
        }

        final sseOverflowChunk = await _expectStreamInternal(
          raw.stream<Object?, Object?>(<String, Object?>{'caseName': 'sse-overflow-chunk'}),
          'sse-overflow-chunk',
        );
        expect(sseOverflowChunk.chunks, isEmpty);

        final sseOverflowResult = await _expectStreamInternal(
          raw.stream<Object?, Object?>(<String, Object?>{'caseName': 'sse-overflow-result'}),
          'sse-overflow-result',
        );
        expect(sseOverflowResult.chunks, isEmpty);

        final rawOverflowBody = await _postRawCallableJson(
          gatewayUri!,
          projectId,
          'itemsRawEnvelope',
          <String, Object?>{'caseName': 'overflow-pos-inf'},
        );
        final rawOverflowMap = jsonDecode(rawOverflowBody) as Map<String, dynamic>;
        expect(() => decodeCallableData(rawOverflowMap['result']), throwsArgumentError);

        for (final caseName in <String>['unknown-type', 'int-type', 'uint64-neg-zero']) {
          final rawBody = await _postRawCallableJson(
            gatewayUri!,
            projectId,
            'itemsEchoV2',
            <String, Object?>{'mode': 'return-single-wrapper', 'caseName': caseName},
          );
          final rawMap = jsonDecode(rawBody) as Map<String, dynamic>;
          expect(
            () => decodeCallableData(rawMap['result']),
            throwsFormatException,
            reason: 'direct:$caseName',
          );
        }

        print('PYRIC_FLUTTER_FUNCTIONS_TYPE_WRAPPER_VERIFIED=1');
      },
    );
  });
}
