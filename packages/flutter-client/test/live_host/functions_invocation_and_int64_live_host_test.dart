import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseApp;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../functions/functions_live_host_helpers.dart';

const String _appId = '1:424242424242:android:flfnserinv';
const int _minInt64 = -9223372036854775808;
const int _maxInt64 = 9223372036854775807;

void main() {
  final bigMinInt64 = BigInt.parse('-9223372036854775808');
  final bigMaxInt64 = BigInt.parse('9223372036854775807');
  final bigAboveInt64 = BigInt.parse('9223372036854775808');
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

  group('Pyric Flutter Functions invocation and 64-bit live-host conformance', () {
    test(
      'functions-flutter#named-callable-v2-and-v1: '
      'invokes v2, v1, grouped, and regional callables and unwraps result and data envelopes',
      () async {
        if (gatewayUri == null) {
          final target = resolveNamedCallableTarget(
            name: '/items-echo',
            projectId: 'demo-offline',
            region: 'us-central1',
            customDomain: null,
            emulatorOrigin: null,
            gatewayOrigin: 'http://127.0.0.1:4400//',
          );
          expect(
            target.uri.toString(),
            equals('http://127.0.0.1:4400/demo-offline/us-central1/items-echo'),
          );
          return;
        }

        final fn = functions!;
        for (final (name, expectedVersion, expectedStreaming) in <(String, String, bool?)>[
          ('itemsEchoV2', 'v2', false),
          ('itemsEchoV1', 'v1', null),
        ]) {
          final callable = fn.httpsCallable(name);
          final omitted = await callable.call<Map<String, dynamic>>();
          expect(omitted.data['version'], equals(expectedVersion));
          expect(omitted.data['dataType'], equals('null'));
          expect(omitted.data['data'], isNull);
          expect(omitted.data['method'], equals('POST'));
          expect(omitted.data['contentType'], equals('application/json'));
          expect(omitted.data['rawBodyText'], equals('{"data":null}'));
          expect(omitted.data['hasAcceptEventStream'], isFalse);
          expect(omitted.data['acceptsStreaming'], equals(expectedStreaming));

          final directOmitted = await callable();
          expect((directOmitted.data as Map<String, dynamic>)['rawBodyText'], equals('{"data":null}'));

          final explicitNull = await callable.call<Map<String, dynamic>>(null);
          expect(explicitNull.data['data'], isNull);

          for (final (input, expectedType, expectedData) in <(Object?, String, Object?)>[
            (true, 'boolean', true),
            (false, 'boolean', false),
            (0, 'number', 0),
            (-0.0, 'number', 0),
            (3.5, 'number', 3.5),
            (double.maxFinite, 'number', double.maxFinite),
            (double.minPositive, 'number', double.minPositive),
            ('', 'string', ''),
            ('items/item-1', 'string', 'items/item-1'),
            (<Object?>[], 'array', <Object?>[]),
            (<String, Object?>{}, 'object', <String, Object?>{}),
            (Uint8List.fromList(<int>[0, 1, 255]), 'array', <Object?>[0, 1, 255]),
            (Int32List.fromList(<int>[-7, 9]), 'array', <Object?>[-7, 9]),
            (Float32List.fromList(<double>[1.5, -2.25]), 'array', <Object?>[1.5, -2.25]),
            (Float64List.fromList(<double>[0.25, 12.5]), 'array', <Object?>[0.25, 12.5]),
          ]) {
            final res = await callable<Map<String, dynamic>>(input);
            expect(res.data['dataType'], equals(expectedType), reason: '$name:$input');
            expect(res.data['data'], equals(expectedData), reason: '$name:$input');
          }

          const utf8Text = 'caf\u00e9 \u{1F680}';
          final utf8Res = await callable.call<Map<String, dynamic>>(utf8Text);
          expect(utf8Res.data['data'], equals(utf8Text));
          final expectedBytes = utf8.encode(jsonEncode(<String, Object?>{'data': utf8Text})).length;
          expect(utf8Res.data['rawBodyByteLength'], equals(expectedBytes));
          expect(utf8Res.data['contentLength'], equals('$expectedBytes'));

          for (final key in <String>['undefined', 'null']) {
            final nullRes = await callable.call<String?>(
              <String, Object?>{'mode': 'return-value', 'key': key},
            );
            expect(nullRes.data, isNull);
          }
          await callable.call<void>(<String, Object?>{'mode': 'return-value', 'key': 'null'});
          expect(
            (await callable.call<bool>(<String, Object?>{'mode': 'return-value', 'key': 'true'})).data,
            isTrue,
          );
          expect(
            (await callable.call<bool>(<String, Object?>{'mode': 'return-value', 'key': 'false'})).data,
            isFalse,
          );
          expect(
            (await callable<int>(<String, Object?>{'mode': 'return-value', 'key': 'int'})).data,
            equals(42),
          );
          expect(
            (await callable.call<double>(<String, Object?>{'mode': 'return-value', 'key': 'double'})).data,
            equals(3.5),
          );
          expect(
            (await callable.call<String>(<String, Object?>{'mode': 'return-value', 'key': 'utf8'})).data,
            equals(utf8Text),
          );
          final listRes = await callable.call<List<dynamic>>(
            <String, Object?>{'mode': 'return-value', 'key': 'list'},
          );
          expect(
            listRes.data,
            equals(<dynamic>['items/item-1', 2, true, null, <String, dynamic>{'doc': 'docs/doc-1'}]),
          );
          final mapRes = await callable.call<Map<String, dynamic>>(
            <String, Object?>{'mode': 'return-value', 'key': 'nested'},
          );
          expect(mapRes.data['user'], equals('users/user-1'));
          await expectLater(
            callable.call<int>(<String, Object?>{'mode': 'return-value', 'key': 'string'}),
            throwsA(isA<TypeError>()),
          );
          await expectLater(
            callable.call<String>(<String, Object?>{'mode': 'return-value', 'key': 'null'}),
            throwsA(isA<TypeError>()),
          );
        }

        final grouped = await fn
            .httpsCallable('items-echo')
            .call<Map<String, dynamic>>(<String, Object?>{'id': 'items/item-1'});
        expect(grouped.data['version'], equals('v2-grouped'));

        final underscore = await fn
            .httpsCallable('items_underscore_v2')
            .call<Map<String, dynamic>>(<String, Object?>{'id': 'docs/doc-1'});
        expect(underscore.data['version'], equals('v2-underscore'));

        final trailingSlashFn = FirebaseFunctions(
          app: app,
          gatewayOrigin: '${gatewayUri.toString()}//',
          appCheckPlatform: appCheck,
        );
        final leadingSlashRes = await trailingSlashFn
            .httpsCallable('/itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'slash': 'ok'});
        expect(leadingSlashRes.data['data'], equals(<String, Object?>{'slash': 'ok'}));
        await trailingSlashFn.dispose();

        final bridgeDerivedFn = FirebaseFunctions(
          app: app,
          bridgeClient: bridgeClient,
          gatewayOrigin: '',
          appCheckPlatform: appCheck,
        );
        final derivedRes = await bridgeDerivedFn
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'derived': true});
        expect(derivedRes.data['data'], equals(<String, Object?>{'derived': true}));
        await bridgeDerivedFn.dispose();

        final regionalFn = FirebaseFunctions(
          app: app,
          region: 'europe-west1',
          gatewayOrigin: gatewayUri.toString(),
          appCheckPlatform: appCheck,
        );
        final regV2 = await regionalFn
            .httpsCallable('regionalItemsV2')
            .call<Map<String, dynamic>>(<String, Object?>{'regionCheck': 2});
        expect(regV2.data['version'], equals('v2'));
        expect(regV2.data['region'], equals('europe-west1'));
        final regV1 = await regionalFn
            .httpsCallable('regionalItemsV1')(<String, Object?>{'regionCheck': 1});
        expect((regV1.data as Map)['version'], equals('v1'));
        expect((regV1.data as Map)['region'], equals('europe-west1'));
        await regionalFn.dispose();

        final timed = await fn
            .httpsCallable(
              'itemsEchoV2',
              options: const HttpsCallableOptions(timeout: Duration(seconds: 5)),
            )
            .call<Map<String, dynamic>>(<String, Object?>{'mode': 'delay', 'ms': 25});
        expect(timed.data['ok'], isTrue);

        final consumeA = await fn
            .httpsCallable(
              'itemsConsumeV2',
              options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
            )
            .call<Map<String, dynamic>>(<String, Object?>{'seq': 1});
        expect(consumeA.data['appPresent'], isTrue);
        expect(consumeA.data['appAlreadyConsumed'], isFalse);

        final consumeB = await fn
            .httpsCallable(
              'itemsConsumeV2',
              options: const HttpsCallableOptions(limitedUseAppCheckTokens: true),
            )
            .call<Map<String, dynamic>>(<String, Object?>{'seq': 2});
        expect(consumeB.data['appPresent'], isTrue);
        expect(consumeB.data['appAlreadyConsumed'], isFalse);

        final raw = fn.httpsCallable('itemsRawEnvelope');
        final dataEnv = await raw.call<Map<String, dynamic>>(
          <String, Object?>{'caseName': 'data-envelope'},
        );
        expect(dataEnv.data['envelope'], equals('data'));
        expect(dataEnv.data['item'], equals('items/item-1'));
        expect(dataEnv.data['big'], allOf(isA<int>(), equals(9007199254740993)));
        expect(dataEnv.data['ubig'], allOf(isA<BigInt>(), equals(bigMaxUint64)));

        expect(
          (await raw.call<Object?>(<String, Object?>{'caseName': 'data-null'})).data,
          isNull,
        );
        expect(
          (await raw.call<String>(<String, Object?>{'caseName': 'data-and-result'})).data,
          equals('from-data'),
        );
        expect(
          (await raw.call<String?>(<String, Object?>{'caseName': 'data-null-and-result'})).data,
          isNull,
        );
        final gz = await raw.call<Map<String, dynamic>>(
          <String, Object?>{'caseName': 'gzip-result'},
        );
        expect(gz.data['compressed'], isTrue);
        expect(gz.data['big'], equals(_maxInt64));

        final errWithResult = await expectFunctionsExceptionCode(
          () => raw.call<Object?>(<String, Object?>{'caseName': 'error-with-result-200'}),
          'invalid-argument',
        );
        expect(errWithResult.message, equals('rejected'));
        expect(
          (await raw.call<String>(<String, Object?>{'caseName': 'error-ok-with-result-200'})).data,
          equals('accepted'),
        );

        for (final (caseName, expectedMessage) in <(String, String)>[
          ('missing-envelope', 'Response is missing data field.'),
          ('other-key', 'Response is missing data field.'),
          ('error-ok-no-result-200', 'Response is missing data field.'),
          ('json-array', 'Response is not valid JSON object.'),
          ('json-string', 'Response is not valid JSON object.'),
          ('json-null', 'Response is not valid JSON object.'),
          ('malformed-json', 'Response is not valid JSON object.'),
          ('empty-200', 'Response is not valid JSON object.'),
          ('no-content-204', 'Response is not valid JSON object.'),
        ]) {
          final err = await expectFunctionsExceptionCode(
            () => raw.call<Object?>(<String, Object?>{'caseName': caseName}),
            'internal',
          );
          expect(err.message, equals(expectedMessage), reason: caseName);
        }

        print('PYRIC_FLUTTER_FUNCTIONS_NAMED_CALLABLE_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#named-callable-v2-and-v1: '
      'rejects empty, traversal, query, fragment, and backslash names before minting or sending',
      () async {
        const badNames = <String>[
          '',
          '   ',
          '///',
          '.',
          '..',
          '../europe-west1/regionalItemsV2',
          '../../../__pyric/health',
          'items/../neverCalledSentinel',
          '%2e',
          '%2e%2e/europe-west1/regionalItemsV2',
          '.%2E/neverCalledSentinel',
          '%2E./neverCalledSentinel',
          'items-underscore-v2?__pyric_run_service=1',
          'neverCalledSentinel#frag',
          r'..\neverCalledSentinel',
        ];
        if (gatewayUri == null) {
          for (final bad in badNames) {
            expect(
              () => resolveNamedCallableTarget(
                name: bad,
                projectId: 'demo-offline',
                region: 'us-central1',
                customDomain: null,
                emulatorOrigin: null,
                gatewayOrigin: 'http://127.0.0.1:4400',
              ),
              throwsArgumentError,
              reason: bad,
            );
          }
          return;
        }

        final fn = functions!;
        const limited = HttpsCallableOptions(limitedUseAppCheckToken: true);
        for (final bad in badNames) {
          await expectLater(
            fn.httpsCallable(bad, options: limited).call<Object?>(null),
            throwsArgumentError,
            reason: 'call:$bad',
          );
          await expectLater(
            fn.httpsCallable(bad, options: limited).stream<Object?, Object?>(null),
            emitsError(isArgumentError),
            reason: 'stream:$bad',
          );
        }

        print('PYRIC_FLUTTER_FUNCTIONS_NAME_GUARD_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#int64-and-bigint-serialization: '
      'preserves 64-bit int and BigInt precision across real v2, v1, regional, error, and SSE paths',
      () async {
        if (gatewayUri == null) {
          expect(
            decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '18446744073709551615'}),
            equals(bigMaxUint64),
          );
          return;
        }

        final fn = functions!;
        final shared = <String, Object?>{'id': 9007199254740993};
        final payload = <String, Object?>{
          'safeMax': 9007199254740991,
          'safeMin': -9007199254740991,
          'aboveSafe': 9007199254740992,
          'belowSafe': -9007199254740992,
          'odd': 9007199254740993,
          'negOdd': -9007199254740993,
          'int64Max': _maxInt64,
          'int64Min': _minInt64,
          'bigZero': BigInt.zero,
          'bigPos': BigInt.from(42),
          'bigNeg': BigInt.from(-42),
          'bigMinInt64': bigMinInt64,
          'bigMaxInt64': bigMaxInt64,
          'bigAboveInt64': bigAboveInt64,
          'bigMaxUint64': bigMaxUint64,
          'i64List': Int64List.fromList(<int>[9007199254740991, 9007199254740993, _minInt64]),
          'doubleTwo53': 9007199254740992.0,
          'doubleE20': 1e20,
          'doubleE25': 1e25,
          'doubleMax': double.maxFinite,
          'dag': <Object?>[shared, shared],
        };

        final regionalFn = FirebaseFunctions(
          app: app,
          region: 'europe-west1',
          gatewayOrigin: gatewayUri.toString(),
          appCheckPlatform: appCheck,
        );
        final targets = <(HttpsCallable, String, String)>[
          (fn.httpsCallable('itemsEchoV2'), 'int64-boundary-v2', 'v2'),
          (fn.httpsCallable('itemsEchoV1'), 'int64-boundary-v1', 'v1'),
          (regionalFn.httpsCallable('regionalItemsV2'), 'int64-boundary-eu', 'v2'),
        ];

        for (final (callable, tag, expectedVersion) in targets) {
          final res = await callable.call<Map<String, dynamic>>(<String, Object?>{
            'mode': 'echo-raw-wire',
            'tag': tag,
            'payload': payload,
          });
          expect(res.data['version'], equals(expectedVersion), reason: tag);

          final rawParsed = jsonDecode(res.data['rawBodyText'] as String) as Map<String, dynamic>;
          expect(rawParsed.keys.toList(), equals(<String>['data']));
          final rawPayload = (rawParsed['data'] as Map<String, dynamic>)['payload'] as Map<String, dynamic>;
          expect(rawPayload['safeMax'], equals(9007199254740991));
          expect(rawPayload['safeMin'], equals(-9007199254740991));
          expect(rawPayload['aboveSafe'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '9007199254740992'}));
          expect(rawPayload['belowSafe'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '-9007199254740992'}));
          expect(rawPayload['int64Max'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '9223372036854775807'}));
          expect(rawPayload['int64Min'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '-9223372036854775808'}));
          expect(rawPayload['bigZero'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '0'}));
          expect(rawPayload['bigPos'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '42'}));
          expect(rawPayload['bigNeg'], equals(<String, Object?>{'@type': int64TypeUrl, 'value': '-42'}));
          expect(rawPayload['bigAboveInt64'], equals(<String, Object?>{'@type': uint64TypeUrl, 'value': '9223372036854775808'}));
          expect(rawPayload['bigMaxUint64'], equals(<String, Object?>{'@type': uint64TypeUrl, 'value': '18446744073709551615'}));
          expect(rawPayload['doubleTwo53'], isA<num>());
          expect(rawPayload['doubleE20'], isA<num>());
          expect(rawPayload['doubleE25'], equals(1e25));
          expect(rawPayload['doubleMax'], equals(double.maxFinite));

          final echoed = res.data['echoedFromRaw'] as Map<String, dynamic>;
          expect(echoed['odd'], allOf(isA<int>(), equals(9007199254740993)));
          expect(echoed['negOdd'], allOf(isA<int>(), equals(-9007199254740993)));
          expect(echoed['int64Max'], allOf(isA<int>(), equals(_maxInt64)));
          expect(echoed['int64Min'], allOf(isA<int>(), equals(_minInt64)));
          expect(echoed['bigMinInt64'], allOf(isA<int>(), equals(_minInt64)));
          expect(echoed['bigMaxInt64'], allOf(isA<int>(), equals(_maxInt64)));
          expect(echoed['bigAboveInt64'], allOf(isA<BigInt>(), equals(bigAboveInt64)));
          expect(echoed['bigMaxUint64'], allOf(isA<BigInt>(), equals(bigMaxUint64)));
          expect(echoed['i64List'], equals(<Object?>[9007199254740991, 9007199254740993, _minInt64]));
          expect(
            echoed['dag'],
            equals(<Object?>[
              <String, Object?>{'id': 9007199254740993},
              <String, Object?>{'id': 9007199254740993},
            ]),
          );

          final serverDecoded = res.data['serverDecoded'] as Map<String, dynamic>;
          expect(serverDecoded['odd'], equals(9007199254740992));
          expect(serverDecoded['bigPos'], equals(42));
        }
        await regionalFn.dispose();

        for (final name in <String>['itemsEchoV2', 'itemsEchoV1']) {
          final callable = fn.httpsCallable(name);
          final matrix = (await callable.call<Map<String, dynamic>>(
            <String, Object?>{'mode': 'return-int64-matrix'},
          )).data;
          expect(matrix['int64Zero'], equals(0));
          expect(matrix['int64NegZero'], equals(0));
          expect(matrix['int64SafeMax'], equals(9007199254740991));
          expect(matrix['int64SafeMin'], equals(-9007199254740991));
          expect(matrix['int64AboveSafe'], equals(9007199254740992));
          expect(matrix['int64BelowSafe'], equals(-9007199254740992));
          expect(matrix['int64Odd'], equals(9007199254740993));
          expect(matrix['int64NegOdd'], equals(-9007199254740993));
          expect(matrix['int64Max'], allOf(isA<int>(), equals(_maxInt64)));
          expect(matrix['int64Min'], allOf(isA<int>(), equals(_minInt64)));
          expect(matrix['int64WithExtra'], equals(9007199254740995));
          expect(matrix['uint64Zero'], equals(0));
          expect(matrix['uint64Small'], equals(77));
          expect(matrix['uint64Odd'], equals(9007199254740993));
          expect(matrix['uint64SignedMax'], allOf(isA<int>(), equals(_maxInt64)));
          expect(matrix['uint64AboveSignedMax'], allOf(isA<BigInt>(), equals(bigAboveInt64)));
          expect(matrix['uint64Max'], allOf(isA<BigInt>(), equals(bigMaxUint64)));
          expect(matrix['nestedList'], equals(<dynamic>['items/item-1', _minInt64, bigMaxUint64]));
          expect(matrix['nullTypeMap'], equals(<String, dynamic>{'@type': null, 'value': 'plain'}));

          final topMax = await callable.call<int>(
            <String, Object?>{'mode': 'return-single-wrapper', 'caseName': 'int64-max'},
          );
          expect(topMax.data, equals(_maxInt64));
          final topMin = await callable.call<int>(
            <String, Object?>{'mode': 'return-single-wrapper', 'caseName': 'int64-min'},
          );
          expect(topMin.data, equals(_minInt64));
          final topUmax = await callable.call<BigInt>(
            <String, Object?>{'mode': 'return-single-wrapper', 'caseName': 'uint64-max'},
          );
          expect(topUmax.data, equals(bigMaxUint64));

          final detailErr = await expectFunctionsExceptionCode(
            () => callable.call<Object?>(
              <String, Object?>{'mode': 'throw-wrapper-details', 'caseName': 'valid'},
            ),
            'failed-precondition',
          );
          expect(
            detailErr.details,
            equals(<String, Object?>{'min': _minInt64, 'max': _maxInt64, 'umax': bigMaxUint64}),
          );
        }

        final events = await fn
            .httpsCallable('itemsStreamV2')
            .stream<Object?, Map<String, dynamic>>(<String, Object?>{'kind': 'int64'})
            .toList();
        expect(events, hasLength(3));
        expect(
          (events[0] as Chunk<Object?, Map<String, dynamic>>).partialData,
          equals(<String, Object?>{'id': 9007199254740993, 'min': _minInt64}),
        );
        expect(
          (events[1] as Chunk<Object?, Map<String, dynamic>>).partialData,
          allOf(isA<BigInt>(), equals(bigMaxUint64)),
        );
        expect(
          (events[2] as Result<Object?, Map<String, dynamic>>).result.data,
          equals(<String, Object?>{'max': _maxInt64, 'above': bigAboveInt64}),
        );

        print('PYRIC_FLUTTER_FUNCTIONS_INT64_VERIFIED=1');
      },
    );
  });
}
