import 'dart:async';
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

  group('Pyric Flutter AI Logic streaming and ChatSession live-host conformance', () {
    test(
      'defers sendMessageStream queue reservation until listen and serializes pipelined turns in FIFO order',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          final app = await Firebase.initializeApp(name: 'offline-chat-fifo');
          final seed = <Content>[
            Content.text('Seed user turn'),
            Content.model(<Part>[const TextPart('Seed model reply')]),
          ];
          final chat = FirebaseAI.googleAI(app: app)
              .generativeModel(model: 'gemini-2.5-flash')
              .startChat(history: seed);
          seed.clear();
          expect(chat.history, hasLength(2));
          return;
        }

        final ctx = await connectLiveAiApp(bridgeUri, 'chat-fifo');
        try {
          final model = FirebaseAI.googleAI(
            app: ctx.app,
            bridgeClient: ctx.client,
            engine: scriptedAiEngineWire(),
          ).generativeModel(model: 'gemini-2.5-flash');

          final initialTurns = <Content>[
            Content.text('Seed user turn'),
            Content.model(<Part>[
              const TextPart('Seed model reply', thoughtSignature: 'sig-seed'),
            ]),
          ];
          final lazyChat = model.startChat(history: initialTurns);
          initialTurns.clear();
          expect(lazyChat.history, hasLength(2));
          expect(
            () => (lazyChat.history as List<Content>).add(Content.text('mut')),
            throwsUnsupportedError,
          );

          // Creating an unlistened stream must never reserve a turn slot or block later turns.
          final _ = lazyChat.sendMessageStream(
            Content.text('Run FLUTTER_AI_CHAT_UNLISTENED'),
          );
          final afterUnlistened = await lazyChat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_AFTER_UNLISTENED'),
          );
          expect(afterUnlistened.text, equals('Active turn after unlistened.'));
          expect(lazyChat.history, hasLength(4));

          // Lazy onListen reservation: a stream created before sendMessage but listened after
          // must execute second and see the unary turn already committed in history.
          final deferredStream = lazyChat.sendMessageStream(
            Content.text('Run FLUTTER_AI_CHAT_DEFERRED_STREAM'),
          );
          final earlierUnaryFuture = lazyChat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_EARLIER_UNARY'),
          );
          final deferredChunks = await deferredStream.map((c) => c.text).toList();
          final earlierUnary = await earlierUnaryFuture;

          expect(earlierUnary.text, equals('Unary ran before deferred stream.'));
          expect(deferredChunks, equals(<String?>['Deferred ', 'stream ', 'second.']));
          final lazyHistory = lazyChat.history.toList();
          expect(lazyHistory, hasLength(8));
          expect(
            (lazyHistory[4].parts.single as TextPart).text,
            equals('Run FLUTTER_AI_CHAT_EARLIER_UNARY'),
          );
          expect(
            (lazyHistory[6].parts.single as TextPart).text,
            equals('Run FLUTTER_AI_CHAT_DEFERRED_STREAM'),
          );
          expect(
            (lazyHistory[7].parts.single as TextPart).text,
            equals('Deferred stream second.'),
          );

          // Pipelined FIFO serialization across mixed stream/unary turns with a queued cancel.
          final pipeChat = model.startChat();
          final pipe1Chunks = <String?>[];
          final pipe3Chunks = <String?>[];
          final pipe1Done = Completer<void>();
          final pipe3Done = Completer<void>();

          final sub1 = pipeChat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_PIPE_1'))
              .listen((chunk) => pipe1Chunks.add(chunk.text), onDone: pipe1Done.complete);
          final sub2CancelledWhileQueued = pipeChat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_PIPE_CANCEL_QUEUED'))
              .listen((_) {});
          final pipe2Future = pipeChat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_PIPE_2'),
          );
          final sub3 = pipeChat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_PIPE_3'))
              .listen((chunk) => pipe3Chunks.add(chunk.text), onDone: pipe3Done.complete);

          // Cancel turn 2 immediately while turn 1 is still active; it must never hit the wire
          // and must not let turn 3 race turn 1.
          await sub2CancelledWhileQueued.cancel();

          await pipe1Done.future;
          final pipe2Res = await pipe2Future;
          await pipe3Done.future;
          await sub1.cancel();
          await sub3.cancel();

          expect(pipe1Chunks, equals(<String?>['Pipe ', 'one ', 'done.']));
          expect(pipe2Res.text, equals('Pipe two unary.'));
          expect(pipe3Chunks, equals(<String?>['Pipe ', 'three ', 'done.']));

          final pipeHistory = pipeChat.history.toList();
          expect(pipeHistory, hasLength(6));
          expect(
            (pipeHistory[0].parts.single as TextPart).text,
            equals('Run FLUTTER_AI_CHAT_PIPE_1'),
          );
          expect(
            (pipeHistory[1].parts.single as TextPart).text,
            equals('Pipe one done.'),
          );
          expect(
            (pipeHistory[2].parts.single as TextPart).text,
            equals('Run FLUTTER_AI_CHAT_PIPE_2'),
          );
          expect(
            (pipeHistory[3].parts.single as TextPart).text,
            equals('Pipe two unary.'),
          );
          expect(
            (pipeHistory[4].parts.single as TextPart).text,
            equals('Run FLUTTER_AI_CHAT_PIPE_3'),
          );
          expect(
            (pipeHistory[5].parts.single as TextPart).text,
            equals('Pipe three done.'),
          );
        } finally {
          await ctx.client.disconnect();
        }
      },
    );

    test(
      'excludes mid-stream cancelled and errored ChatSession turns without poisoning later turns',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          final app = await Firebase.initializeApp(name: 'offline-chat-cancel');
          final chat = FirebaseAI.googleAI(app: app)
              .generativeModel(model: 'gemini-2.5-flash')
              .startChat();
          await expectLater(
            chat.sendMessageStream(Content('user', const <Part>[])).toList(),
            throwsA(
              isA<FirebaseAIException>().having(
                (err) => err.code,
                'code',
                equals('invalid-argument'),
              ),
            ),
          );
          expect(chat.history, isEmpty);
          return;
        }

        final ctx = await connectLiveAiApp(bridgeUri, 'chat-cancel-rollback');
        try {
          final model = FirebaseAI.googleAI(
            app: ctx.app,
            bridgeClient: ctx.client,
            engine: scriptedAiEngineWire(),
          ).generativeModel(model: 'gemini-2.5-flash');

          final chat = model.startChat();
          final baseRes = await chat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_BASE_TURN'),
          );
          expect(baseRes.text, equals('Baseline turn committed.'));
          expect(chat.history, hasLength(2));

          // 1) Mid-stream cancel via Stream.first on multi-chunk and single-chunk live responses.
          final firstOnly = await chat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_MID_CANCEL_FIRST'))
              .first;
          expect(firstOnly.text, equals('First-A '));
          expect(chat.history, hasLength(2));

          final singleCancel = <String?>[];
          await for (final chunk in chat.sendMessageStream(
            Content.text('Run FLUTTER_AI_CHAT_MID_CANCEL_SINGLE'),
          )) {
            singleCancel.add(chunk.text);
            await Future<void>.delayed(const Duration(milliseconds: 10));
            break;
          }
          expect(singleCancel, equals(<String?>['Single-Only']));
          expect(chat.history, hasLength(2));

          // 2) Mid-stream cancel via await-for break after an async yield on a multi-chunk live response.
          final breakSeen = <String?>[];
          await for (final chunk in chat.sendMessageStream(
            Content.text('Run FLUTTER_AI_CHAT_MID_CANCEL_BREAK'),
          )) {
            breakSeen.add(chunk.text);
            await Future<void>.delayed(const Duration(milliseconds: 20));
            break;
          }
          expect(breakSeen, equals(<String?>['Break-A ']));
          expect(chat.history, hasLength(2));

          // 3) Mid-stream cancel inside listener while a recovery turn is pipelined behind it.
          final pipeCancelSeen = <String?>[];
          final cancelDone = Completer<void>();
          late final StreamSubscription<GenerateContentResponse> cancelSub;
          cancelSub = chat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_MID_CANCEL_PIPE'))
              .listen((chunk) {
            pipeCancelSeen.add(chunk.text);
            if (!cancelDone.isCompleted) {
              unawaited(cancelSub.cancel().then((_) => cancelDone.complete()));
            }
          });
          final recoveryAfterCancelFuture = chat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_RECOVERY_AFTER_CANCEL'),
          );

          await cancelDone.future;
          final recoveryAfterCancel = await recoveryAfterCancelFuture;
          expect(pipeCancelSeen, equals(<String?>['PipeCancel-1 ']));
          expect(recoveryAfterCancel.text, equals('Recovered after cancel.'));
          expect(chat.history, hasLength(4));

          // 4) Stream error (429 QuotaExceeded) and invalid empty-parts stream error
          // leave history untouched and do not poison a pipelined recovery turn.
          final quotaErrFuture = chat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_STREAM_ERR_QUOTA'))
              .toList();
          final emptyPartsErrFuture = chat
              .sendMessageStream(Content('user', const <Part>[]))
              .toList();
          final recoveryAfterErrFuture = chat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_RECOVERY_AFTER_ERR'),
          );

          await expectLater(
            quotaErrFuture,
            throwsA(
              isA<QuotaExceeded>()
                  .having((err) => err.code, 'code', equals('quota-exceeded'))
                  .having((err) => err.httpStatusCode, 'httpStatusCode', equals(429)),
            ),
          );
          await expectLater(
            emptyPartsErrFuture,
            throwsA(
              isA<FirebaseAIException>().having(
                (err) => err.code,
                'code',
                equals('invalid-argument'),
              ),
            ),
          );
          final recoveryAfterErr = await recoveryAfterErrFuture;
          expect(recoveryAfterErr.text, equals('Recovered after error.'));
          expect(chat.history, hasLength(6));
        } finally {
          await ctx.client.disconnect();
        }
      },
    );

    test(
      'aggregates streamed model parts with thoughtSignature and excludes SAFETY, RECITATION, and PromptFeedback blocks',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          expect(FinishReason.safety.isBlocked, isTrue);
          expect(FinishReason.recitation.isBlocked, isTrue);
          expect(BlockReason.fromWire('PROHIBITED_CONTENT'), equals(BlockReason.prohibitedContent));
          return;
        }

        final ctx = await connectLiveAiApp(bridgeUri, 'chat-blocks');
        try {
          final model = FirebaseAI.googleAI(
            app: ctx.app,
            bridgeClient: ctx.client,
            engine: scriptedAiEngineWire(),
          ).generativeModel(model: 'gemini-2.5-flash');

          final chat = model.startChat();
          final aggChunks = await chat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_AGGREGATE_CHUNKS'))
              .map((chunk) => chunk.text)
              .toList();
          expect(aggChunks, equals(<String?>['Agg ', 'part ', 'one.']));
          expect(chat.history, hasLength(2));
          final aggregatedPart = chat.history.last.parts.single as TextPart;
          expect(aggregatedPart.text, equals('Agg part one.'));
          expect(aggregatedPart.thoughtSignature, isNotNull);

          final unarySafety = await chat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_BLOCK_SAFETY'),
          );
          expect(unarySafety.candidates.single.finishReason, equals(FinishReason.safety));
          expect(unarySafety.text, isNull);
          expect(chat.history, hasLength(2));

          final streamSafety = await chat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_STREAM_BLOCK_SAFETY'))
              .toList();
          expect(streamSafety.single.candidates.single.finishReason, equals(FinishReason.safety));
          expect(chat.history, hasLength(2));

          final streamRecitation = await chat
              .sendMessageStream(Content.text('Run FLUTTER_AI_CHAT_STREAM_BLOCK_RECITATION'))
              .toList();
          expect(
            streamRecitation.single.candidates.single.finishReason,
            equals(FinishReason.recitation),
          );
          expect(chat.history, hasLength(2));

          final promptBlocked = await chat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_BLOCK_PROMPT_FEEDBACK'),
          );
          expect(
            promptBlocked.promptFeedback?.blockReason,
            equals(BlockReason.prohibitedContent),
          );
          expect(promptBlocked.candidates, isEmpty);
          expect(chat.history, hasLength(2));

          final cleanAfterBlocks = await chat.sendMessage(
            Content.text('Run FLUTTER_AI_CHAT_AFTER_BLOCKS'),
          );
          expect(cleanAfterBlocks.text, equals('Clean turn after blocks.'));
          expect(chat.history, hasLength(4));
        } finally {
          await ctx.client.disconnect();
        }
      },
    );

    test(
      'preserves independent pause/resume order across concurrent live streams and reuses bridge cleanly',
      () async {
        final bridgeUri = resolveLiveAiBridgeUri();
        if (bridgeUri == null) {
          final app = await Firebase.initializeApp(name: 'offline-stream-pause');
          expect(
            FirebaseAI.googleAI(app: app).generativeModel(model: 'gemini-2.5-flash').model,
            equals('models/gemini-2.5-flash'),
          );
          return;
        }

        final ctx = await connectLiveAiApp(bridgeUri, 'stream-pause-resume');
        try {
          final model = FirebaseAI.googleAI(
            app: ctx.app,
            bridgeClient: ctx.client,
            engine: scriptedAiEngineWire(),
          ).generativeModel(model: 'gemini-2.5-flash');

          final chunksA = <String?>[];
          final doneA = Completer<void>();
          final subA = model
              .generateContentStream(
                <Content>[Content.text('Run FLUTTER_AI_CONCURRENT_PAUSE_A')],
              )
              .listen((chunk) => chunksA.add(chunk.text), onDone: doneA.complete);
          subA.pause();

          final chunksB = await model
              .generateContentStream(
                <Content>[Content.text('Run FLUTTER_AI_CONCURRENT_FLOW_B')],
              )
              .map((chunk) => chunk.text)
              .toList();
          expect(chunksB, equals(<String?>['FlowB-1 ', 'FlowB-2 ', 'FlowB-3']));
          expect(chunksA, isEmpty);

          subA.resume();
          await doneA.future;
          await subA.cancel();
          expect(chunksA, equals(<String?>['PauseA-1 ', 'PauseA-2 ', 'PauseA-3']));

          final reuseChunks = await model
              .generateContentStream(
                <Content>[Content.text('Run FLUTTER_AI_CONCURRENT_REUSE_C')],
              )
              .map((chunk) => chunk.text)
              .toList();
          expect(reuseChunks, equals(<String?>['Reuse ', 'clean!']));
        } finally {
          await ctx.client.disconnect();
        }
      },
    );
  });
}
