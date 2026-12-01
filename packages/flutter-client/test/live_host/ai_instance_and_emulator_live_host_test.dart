import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_ai.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../ai/ai_live_host_fixture.dart';

void main() {
  HttpOverrides? previousHttpOverrides;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    FirebasePlatform.instance = LiveAiFirebasePlatform();
    await FirebaseAI.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  tearDown(() async {
    await FirebaseAI.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter AI Logic instance scoping, backends, and useAIEmulator', () {
    test(
      'useAIEmulator validates bounds, brackets IPv6 hosts, disconnects owned bridges, and routes live AI ops',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          final offlineApp = await Firebase.initializeApp(name: 'offline-emu-1');
          final ai = FirebaseAI.googleAI(app: offlineApp);
          await expectLater(
            ai.useAIEmulator('', 5174),
            throwsA(
              isA<FirebaseAIException>().having(
                (err) => err.code,
                'code',
                equals('invalid-argument'),
              ),
            ),
          );
          await expectLater(
            ai.useAIEmulator('127.0.0.1', 0),
            throwsA(
              isA<FirebaseAIException>().having(
                (err) => err.code,
                'code',
                equals('invalid-argument'),
              ),
            ),
          );
          await expectLater(
            ai.useAIEmulator('127.0.0.1', 65536),
            throwsA(
              isA<FirebaseAIException>().having(
                (err) => err.code,
                'code',
                equals('invalid-argument'),
              ),
            ),
          );
          return;
        }

        final app = await Firebase.initializeApp(
          name: 'live-emu-app-${DateTime.now().microsecondsSinceEpoch}',
          options: FirebaseOptions(
            apiKey: 'demo-flutter-live-api-key',
            appId: '1:424242424242:android:flutterailive',
            messagingSenderId: '424242424242',
            projectId: resolveLiveAiProjectId(),
          ),
        );

        final ai = FirebaseAI.googleAI(app: app);
        final initialOwnedBridge = ai.bridgeClient;
        final modelBeforeEmulator = ai.generativeModel(model: 'gemini-2.5-flash');

        for (final invalid in <(String, int)>[
          ('', bridgeUri.port),
          ('   ', bridgeUri.port),
          ('host with space', bridgeUri.port),
          ('127.0.0.1/extra', bridgeUri.port),
          ('[::1', bridgeUri.port),
          (bridgeUri.host, 0),
          (bridgeUri.host, -1),
          (bridgeUri.host, 65536),
        ]) {
          await expectLater(
            ai.useAIEmulator(invalid.$1, invalid.$2),
            throwsA(
              isA<FirebaseAIException>().having(
                (err) => err.code,
                'code',
                equals('invalid-argument'),
              ),
            ),
          );
        }
        expect(initialOwnedBridge.isDisposed, isFalse);

        await ai.useAIEmulator(bridgeUri.host, bridgeUri.port);
        final firstEmulatorBridge = ai.bridgeClient;
        expect(initialOwnedBridge.isDisposed, isTrue);
        expect(identical(firstEmulatorBridge, initialOwnedBridge), isFalse);
        expect(
          firstEmulatorBridge.uri.toString(),
          equals('ws://${bridgeUri.host}:${bridgeUri.port}/__pyric/sandbox'),
        );
        expect(
          firstEmulatorBridge.headers['Host'],
          equals('${bridgeUri.host}:${bridgeUri.port}'),
        );
        expect(firstEmulatorBridge.isConnected, isTrue);

        final emuRes = await modelBeforeEmulator.generateContent(
          <Content>[Content.text('Unary via useAIEmulator IPv4')],
        );
        expect(emuRes.text, contains('Unary via useAIEmulator IPv4'));

        final countRes = await modelBeforeEmulator.countTokens(
          <Content>[Content.text('Count tokens via useAIEmulator')],
        );
        expect(countRes.totalTokens, greaterThan(0));

        final streamChunks = await modelBeforeEmulator
            .generateContentStream(<Content>[Content.text('Run FLUTTER_AI_EMU_STREAM_CHUNKS')])
            .map((chunk) => chunk.text)
            .toList();
        expect(streamChunks, equals(<String?>['Emulator ', 'stream ', 'ready.']));

        await ai.useAIEmulator(' ${bridgeUri.host} ', bridgeUri.port);
        final trimmedBridge = ai.bridgeClient;
        expect(firstEmulatorBridge.isDisposed, isTrue);
        expect(
          trimmedBridge.uri.toString(),
          equals('ws://${bridgeUri.host}:${bridgeUri.port}/__pyric/sandbox'),
        );
        expect(trimmedBridge.isConnected, isTrue);

        final trimmedCount = await modelBeforeEmulator.countTokens(
          <Content>[Content.text('Count after trimmed reconnect')],
        );
        expect(trimmedCount.totalTokens, greaterThan(0));

        final ipv6Uri = resolveLiveAiIpv6BridgeUri();
        if (ipv6Uri != null) {
          await ai.useAIEmulator('::1', ipv6Uri.port);
          final bareIpv6Bridge = ai.bridgeClient;
          expect(trimmedBridge.isDisposed, isTrue);
          expect(
            bareIpv6Bridge.uri.toString(),
            equals('ws://[::1]:${ipv6Uri.port}/__pyric/sandbox'),
          );
          expect(bareIpv6Bridge.headers['Host'], equals('[::1]:${ipv6Uri.port}'));
          expect(bareIpv6Bridge.isConnected, isTrue);

          final ipv6GenRes = await modelBeforeEmulator.generateContent(
            <Content>[Content.text('Unary via useAIEmulator IPv6')],
          );
          expect(ipv6GenRes.text, contains('Unary via useAIEmulator IPv6'));

          await ai.useAIEmulator('[::1]', ipv6Uri.port);
          final bracketedIpv6Bridge = ai.bridgeClient;
          expect(bareIpv6Bridge.isDisposed, isTrue);
          expect(
            bracketedIpv6Bridge.uri.toString(),
            equals('ws://[::1]:${ipv6Uri.port}/__pyric/sandbox'),
          );
          expect(
            bracketedIpv6Bridge.headers['Host'],
            equals('[::1]:${ipv6Uri.port}'),
          );
          expect(bracketedIpv6Bridge.isConnected, isTrue);

          final ipv6Count = await modelBeforeEmulator.countTokens(
            <Content>[Content.text('Count over bracketed IPv6')],
          );
          expect(ipv6Count.totalTokens, greaterThan(0));
        }

        final activeOwnedBridge = ai.bridgeClient;
        await FirebaseAI.clearInstancesForTest();
        expect(activeOwnedBridge.isDisposed, isTrue);

        final sharedCtx = await connectLiveAiApp(bridgeUri, 'emu-shared');
        try {
          FirebaseAI.registerWith(bridgeClient: sharedCtx.client);
          final sharedAi = FirebaseAI.googleAI(app: sharedCtx.app);
          expect(identical(sharedAi.bridgeClient, sharedCtx.client), isTrue);

          await sharedAi.useAIEmulator(bridgeUri.host, bridgeUri.port);
          final replacedOwnedBridge = sharedAi.bridgeClient;
          expect(sharedCtx.client.isDisposed, isFalse);
          expect(sharedCtx.client.isConnected, isTrue);
          expect(identical(replacedOwnedBridge, sharedCtx.client), isFalse);
          expect(replacedOwnedBridge.isConnected, isTrue);

          await FirebaseAI.clearInstancesForTest();
          expect(replacedOwnedBridge.isDisposed, isTrue);
          expect(sharedCtx.client.isDisposed, isFalse);
        } finally {
          await sharedCtx.client.disconnect();
        }
      },
    );

    test(
      'normalizes Google AI and Vertex AI model resource paths on live host and rejects blank names',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          final google = FirebaseAI.googleAI();
          final vertex = FirebaseAI.vertexAI(location: 'us-central1');
          expect(
            google.generativeModel(model: 'gemini-2.5-flash').model,
            equals('models/gemini-2.5-flash'),
          );
          expect(
            vertex.generativeModel(model: 'gemini-2.5-flash').model,
            equals('publishers/google/models/gemini-2.5-flash'),
          );
          expect(
            () => google.generativeModel(model: '   '),
            throwsA(
              isA<FirebaseAIException>().having((err) => err.code, 'code', equals('no-model')),
            ),
          );
          return;
        }

        final ctx = await connectLiveAiApp(bridgeUri, 'model-norm');
        try {
          FirebaseAI.registerWith(
            bridgeClient: ctx.client,
            defaultEngine: scriptedAiEngineWire(),
          );
          final google = FirebaseAI.googleAI(app: ctx.app);
          final vertex = FirebaseAI.vertexAI(app: ctx.app, location: 'us-central1');

          final googleBare = google.generativeModel(model: 'gemini-2.5-flash');
          final googlePrefixed = google.generativeModel(model: 'models/gemini-2.5-flash');
          final vertexBare = vertex.generativeModel(model: 'gemini-2.5-flash');
          final vertexModelsPrefixed = vertex.generativeModel(model: 'models/gemini-2.5-flash');
          final vertexFull = vertex.generativeModel(
            model: 'publishers/google/models/gemini-2.5-flash',
          );
          final vertexCustom = vertex.generativeModel(
            model: 'publishers/acme/models/custom-1',
          );

          expect(googleBare.model, equals('models/gemini-2.5-flash'));
          expect(googlePrefixed.model, equals('models/gemini-2.5-flash'));
          expect(vertexBare.model, equals('publishers/google/models/gemini-2.5-flash'));
          expect(vertexModelsPrefixed.model, equals('publishers/google/models/gemini-2.5-flash'));
          expect(vertexFull.model, equals('publishers/google/models/gemini-2.5-flash'));
          expect(vertexCustom.model, equals('publishers/acme/models/custom-1'));

          var probeIndex = 0;
          for (final model in <GenerativeModel>[
            googleBare,
            googlePrefixed,
            vertexBare,
            vertexModelsPrefixed,
            vertexFull,
          ]) {
            probeIndex += 1;
            final promptText = 'Model norm probe $probeIndex';
            final res = await model.generateContent(
              <Content>[Content.text(promptText)],
            );
            expect(res.text, contains(promptText));

            final count = await model.countTokens(
              <Content>[Content.text('Normalize model token count')],
            );
            expect(count.totalTokens, greaterThan(0));
          }

          for (final invalidName in const <String>['', '   ']) {
            expect(
              () => google.generativeModel(model: invalidName),
              throwsA(
                isA<FirebaseAIException>().having((err) => err.code, 'code', equals('no-model')),
              ),
            );
            expect(
              () => vertex.generativeModel(model: invalidName),
              throwsA(
                isA<FirebaseAIException>().having((err) => err.code, 'code', equals('no-model')),
              ),
            );
          }
        } finally {
          await FirebaseAI.clearInstancesForTest();
          await ctx.client.disconnect();
        }
      },
    );

    test(
      'caches FirebaseAI per (app, backend, location, limitedUse), shares registered/AppCheck transports, and disposes owned transports',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          final app = await Firebase.initializeApp(name: 'offline-scope-1');
          final a = FirebaseAI.vertexAI(app: app, location: 'us-central1');
          final b = FirebaseAI.vertexAI(app: app, location: '   ');
          expect(identical(a, b), isTrue);
          return;
        }

        final ctx = await connectLiveAiApp(bridgeUri, 'instance-scope');
        try {
          final secondaryApp = await Firebase.initializeApp(
            name: 'flutter-ai-secondary-${DateTime.now().microsecondsSinceEpoch}',
            options: FirebaseOptions(
              apiKey: 'demo-flutter-live-api-key',
              appId: '1:424242424242:android:flutterailive',
              messagingSenderId: '424242424242',
              projectId: resolveLiveAiProjectId(),
            ),
          );

          FirebaseAI.registerWith(
            bridgeClient: ctx.client,
            defaultEngine: scriptedAiEngineWire(),
          );

          final googleA1 = FirebaseAI.googleAI(app: ctx.app);
          final googleA2 = FirebaseAI.googleAI(app: ctx.app);
          final googleB = FirebaseAI.googleAI(app: secondaryApp);
          final vertexDefault = FirebaseAI.vertexAI(app: ctx.app);
          final vertexExplicit = FirebaseAI.vertexAI(app: ctx.app, location: 'us-central1');
          final vertexBlank = FirebaseAI.vertexAI(app: ctx.app, location: '   ');
          final vertexEurope = FirebaseAI.vertexAI(app: ctx.app, location: 'europe-west4');
          final vertexLimited = FirebaseAI.vertexAI(
            app: ctx.app,
            location: 'us-central1',
            useLimitedUseAppCheckTokens: true,
          );

          expect(identical(googleA1, googleA2), isTrue);
          expect(identical(googleA1, googleB), isFalse);
          expect(identical(googleA1, vertexDefault), isFalse);
          expect(identical(vertexDefault, vertexExplicit), isTrue);
          expect(identical(vertexDefault, vertexBlank), isTrue);
          expect(identical(vertexDefault, vertexEurope), isFalse);
          expect(identical(vertexDefault, vertexLimited), isFalse);
          expect(identical(googleA1.bridgeClient, ctx.client), isTrue);
          expect(identical(vertexEurope.bridgeClient, ctx.client), isTrue);

          final googleCount = await googleA1
              .generativeModel(model: 'gemini-2.5-flash')
              .countTokens(<Content>[Content.text('Cached Google AI count')]);
          final vertexCount = await vertexEurope
              .generativeModel(model: 'gemini-2.5-flash')
              .countTokens(<Content>[Content.text('Cached Vertex AI count')]);
          expect(googleCount.totalTokens, greaterThan(0));
          expect(vertexCount.totalTokens, greaterThan(0));

          await FirebaseAI.clearInstancesForTest();
          expect(ctx.client.isDisposed, isFalse);
          expect(ctx.client.isConnected, isTrue);

          PyricFirebaseAppCheckPlatform.registerWith(
            bridgeClient: ctx.client,
            isTokenAutoRefreshEnabled: false,
          );
          final appCheck = FirebaseAppCheckPlatform.instanceFor(app: ctx.app)
              as PyricFirebaseAppCheckPlatform;
          await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());

          final appCheckSharedAi = FirebaseAI.googleAI(app: ctx.app);
          expect(identical(appCheckSharedAi.bridgeClient, ctx.client), isTrue);
          final appCheckGen = await appCheckSharedAi
              .generativeModel(model: 'gemini-2.5-flash')
              .generateContent(
                <Content>[Content.text('Shared App Check transport prompt')],
              );
          expect(appCheckGen.text, contains('Shared App Check transport prompt'));

          await FirebaseAI.clearInstancesForTest();
          expect(ctx.client.isDisposed, isFalse);
        } finally {
          await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
          await FirebaseAI.clearInstancesForTest();
          await ctx.client.disconnect();
        }
      },
    );
  });
}
