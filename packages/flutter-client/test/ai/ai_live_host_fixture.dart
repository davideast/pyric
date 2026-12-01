import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseApp;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

const FirebaseOptions defaultLiveAiOptions = FirebaseOptions(
  apiKey: 'demo-flutter-live-api-key',
  appId: '1:424242424242:android:flutterailive',
  messagingSenderId: '424242424242',
  projectId: 'demo-flutter-live',
);

class LiveAiFirebasePlatform extends FirebasePlatform {
  final Map<String, FirebaseAppPlatform> _apps = <String, FirebaseAppPlatform>{};

  @override
  List<FirebaseAppPlatform> get apps => _apps.values.toList();

  @override
  Future<FirebaseAppPlatform> initializeApp({
    String? name,
    FirebaseOptions? options,
  }) async {
    final appName = name ?? defaultFirebaseAppName;
    final app = FirebaseAppPlatform(appName, options ?? defaultLiveAiOptions);
    _apps[appName] = app;
    return app;
  }

  @override
  FirebaseAppPlatform app([String name = defaultFirebaseAppName]) {
    return _apps.putIfAbsent(
      name,
      () => FirebaseAppPlatform(name, defaultLiveAiOptions),
    );
  }
}

class ForgedAppCheckPlatform extends FirebaseAppCheckPlatform {
  final String? tokenValue;

  ForgedAppCheckPlatform(this.tokenValue);

  @override
  Future<String?> getToken(bool forceRefresh) async => tokenValue;

  @override
  Future<String> getLimitedUseToken() async => tokenValue ?? '';
}

Uri? resolveLiveAiBridgeUri() {
  final liveRaw = Platform.environment['PYRIC_LIVE_BRIDGE_URL']?.trim() ?? '';
  if (liveRaw.isNotEmpty) {
    return Uri.parse(liveRaw);
  }
  final fallbackRaw = Platform.environment['PYRIC_BRIDGE_URL']?.trim() ?? '';
  if (fallbackRaw.isNotEmpty) {
    return Uri.parse(fallbackRaw);
  }
  return null;
}

Uri? resolveLiveAiIpv6BridgeUri() {
  final raw = Platform.environment['PYRIC_LIVE_IPV6_BRIDGE_URL']?.trim() ?? '';
  if (raw.isNotEmpty) {
    return Uri.parse(raw);
  }
  return null;
}

String resolveLiveAiProjectId() {
  final raw = Platform.environment['PYRIC_LIVE_PROJECT_ID']?.trim() ?? '';
  if (raw.isNotEmpty) {
    return raw;
  }
  return 'demo-flutter-live';
}

Map<String, dynamic> scriptedAiEngineWire() {
  return <String, dynamic>{
    'kind': 'scripted',
    'script': <Map<String, dynamic>>[
      <String, dynamic>{
        'match': 'FLUTTER_AI_JSON_RECIPE',
        'respond': <String, dynamic>{
          'json': <String, dynamic>{'dish': 'Matcha Pancakes', 'servings': 2},
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_THOUGHT_AND_TOOL',
        'respond': <String, dynamic>{
          'modelVersion': 'gemini-2.5-flash',
          'responseId': 'resp-live-tool-1',
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'STOP',
              'content': <String, dynamic>{
                'role': 'model',
                'parts': <Map<String, dynamic>>[
                  <String, dynamic>{
                    'text': 'Need current weather for Kyoto.',
                    'thought': true,
                    'thoughtSignature': 'sig-live-thought-1',
                  },
                  <String, dynamic>{
                    'functionCall': <String, dynamic>{
                      'name': 'getCurrentWeather',
                      'args': <String, dynamic>{'city': 'Kyoto', 'unit': 'celsius'},
                      'id': 'call-kyoto-1',
                    },
                    'thoughtSignature': 'sig-live-fn-1',
                  },
                ],
              },
            },
          ],
          'usageMetadata': <String, dynamic>{
            'promptTokenCount': 12,
            'candidatesTokenCount': 9,
            'thoughtsTokenCount': 6,
            'totalTokenCount': 27,
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_SAFETY_BLOCK',
        'respond': <String, dynamic>{
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'SAFETY',
              'finishMessage': 'Candidate blocked by safety filter.',
              'safetyRatings': <Map<String, dynamic>>[
                <String, dynamic>{
                  'category': 'HARM_CATEGORY_DANGEROUS_CONTENT',
                  'probability': 'HIGH',
                  'blocked': true,
                },
              ],
            },
          ],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_RECITATION_BLOCK',
        'respond': <String, dynamic>{
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'RECITATION',
              'finishMessage': 'Candidate blocked due to recitation.',
            },
          ],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_QUOTA_ERR',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 429,
            'message': 'Quota exhausted for model gemini-2.5-flash.',
            'status': 'RESOURCE_EXHAUSTED',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_STREAM_CHUNKS',
        'respond': <String, dynamic>{
          'chunks': <String>['Stream ', 'chunk ', 'complete!'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_STREAM_CANCEL',
        'respond': <String, dynamic>{
          'chunks': <String>['Alpha ', 'Beta ', 'Gamma'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_CHAT_TOOL_START',
        'respond': <String, dynamic>{
          'functionCall': <String, dynamic>{
            'name': 'lookupStock',
            'args': <String, dynamic>{'ticker': 'GOOG'},
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_CHAT_STREAM_TURN',
        'respond': <String, dynamic>{
          'chunks': <String>['GOOG trades ', 'at 198.25 USD.'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_CHAT_SAFETY_TURN',
        'respond': <String, dynamic>{
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'SAFETY',
              'finishMessage': 'Chat turn blocked.',
            },
          ],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_MULTIMODAL_CANDIDATES',
        'respond': <String, dynamic>{
          'modelVersion': 'gemini-2.5-flash',
          'responseId': 'resp-live-multi-1',
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'STOP',
              'content': <String, dynamic>{
                'role': 'model',
                'parts': <Map<String, dynamic>>[
                  <String, dynamic>{
                    'text': 'Analyzing 8-byte PNG header.',
                    'thought': true,
                    'thoughtSignature': 'sig-live-multi-thought',
                  },
                  <String, dynamic>{'text': 'Primary caption.'},
                  <String, dynamic>{
                    'inlineData': <String, dynamic>{
                      'mimeType': 'image/png',
                      'data': 'iVBORw0KGgo=',
                    },
                  },
                ],
              },
            },
            <String, dynamic>{
              'index': 1,
              'finishReason': 'STOP',
              'content': <String, dynamic>{
                'role': 'model',
                'parts': <Map<String, dynamic>>[
                  <String, dynamic>{'text': 'Secondary caption.'},
                ],
              },
            },
          ],
          'usageMetadata': <String, dynamic>{
            'promptTokenCount': 18,
            'candidatesTokenCount': 14,
            'thoughtsTokenCount': 5,
            'totalTokenCount': 37,
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_PERMISSION_ERR',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 403,
            'message': 'Permission denied on project demo-flutter-ai-live.',
            'status': 'PERMISSION_DENIED',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_UNAVAILABLE_ERR',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 503,
            'message': 'Model backend temporarily unavailable.',
            'status': 'UNAVAILABLE',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_CONCURRENT_CANCEL_A',
        'respond': <String, dynamic>{
          'chunks': <String>['CancelA-1 ', 'CancelA-2 ', 'CancelA-3'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_CONCURRENT_COMPLETE_B',
        'respond': <String, dynamic>{
          'chunks': <String>['Parallel ', 'stream ', 'intact!'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_INVALID_KEY_DETAIL',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 400,
            'message': 'Request credential rejected.',
            'status': 'INVALID_ARGUMENT',
            'details': <Map<String, dynamic>>[
              <String, dynamic>{
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                'reason': 'API_KEY_INVALID',
                'domain': 'googleapis.com',
              },
            ],
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_INVALID_KEY_MSG',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 400,
            'message': 'API key not valid. Please pass a valid API key.',
            'status': 'INVALID_ARGUMENT',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_DISABLED_DETAIL',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 403,
            'message': 'Project service check failed.',
            'status': 'PERMISSION_DENIED',
            'details': <Map<String, dynamic>>[
              <String, dynamic>{
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                'reason': 'SERVICE_DISABLED',
                'domain': 'googleapis.com',
              },
            ],
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_DISABLED_MSG',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 403,
            'message': 'Firebase AI Logic API has not been used in project demo.',
            'status': 'PERMISSION_DENIED',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_LOCATION_DETAIL',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 400,
            'message': 'Precondition check failed.',
            'status': 'FAILED_PRECONDITION',
            'details': <Map<String, dynamic>>[
              <String, dynamic>{
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                'reason': 'USER_LOCATION_NOT_SUPPORTED',
                'domain': 'googleapis.com',
              },
            ],
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_LOCATION_MSG',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 400,
            'message': 'User location is not supported for the API use.',
            'status': 'FAILED_PRECONDITION',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_ERR_DEADLINE_WIRE',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 504,
            'message': 'Deadline expired before operation could complete.',
            'status': 'DEADLINE_EXCEEDED',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_STREAM_ERR_LOCATION_DETAIL',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 400,
            'message': 'Precondition check failed.',
            'status': 'FAILED_PRECONDITION',
            'details': <Map<String, dynamic>>[
              <String, dynamic>{
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                'reason': 'USER_LOCATION_NOT_SUPPORTED',
                'domain': 'googleapis.com',
              },
            ],
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_STREAM_ERR_QUOTA',
        'respond': <String, dynamic>{
          'error': <String, dynamic>{
            'code': 429,
            'message': 'Stream quota exhausted for model gemini-2.5-flash.',
            'status': 'RESOURCE_EXHAUSTED',
          },
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_STREAM_SAFETY_BLOCK',
        'respond': <String, dynamic>{
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'SAFETY',
              'finishMessage': 'Stream blocked by safety filter.',
            },
          ],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_STREAM_RECITATION_BLOCK',
        'respond': <String, dynamic>{
          'candidates': <Map<String, dynamic>>[
            <String, dynamic>{
              'index': 0,
              'finishReason': 'RECITATION',
              'finishMessage': 'Stream blocked due to recitation.',
            },
          ],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_APPCHECK_STREAM_STD',
        'respond': <String, dynamic>{
          'chunks': <String>['Standard ', 'stream ', 'verified.'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_APPCHECK_STREAM_LIM',
        'respond': <String, dynamic>{
          'chunks': <String>['Limited ', 'stream ', 'verified.'],
        },
      },
      <String, dynamic>{
        'match': 'FLUTTER_AI_EMU_STREAM_CHUNKS',
        'respond': <String, dynamic>{
          'chunks': <String>['Emulator ', 'stream ', 'ready.'],
        },
      },
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_AFTER_UNLISTENED', 'respond': <String, dynamic>{'text': 'Active turn after unlistened.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_EARLIER_UNARY', 'respond': <String, dynamic>{'text': 'Unary ran before deferred stream.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_DEFERRED_STREAM', 'respond': <String, dynamic>{'chunks': <String>['Deferred ', 'stream ', 'second.']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_PIPE_1', 'respond': <String, dynamic>{'chunks': <String>['Pipe ', 'one ', 'done.']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_PIPE_2', 'respond': <String, dynamic>{'text': 'Pipe two unary.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_PIPE_3', 'respond': <String, dynamic>{'chunks': <String>['Pipe ', 'three ', 'done.']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_BASE_TURN', 'respond': <String, dynamic>{'text': 'Baseline turn committed.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_MID_CANCEL_FIRST', 'respond': <String, dynamic>{'chunks': <String>['First-A ', 'First-B ', 'First-C']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_MID_CANCEL_SINGLE', 'respond': <String, dynamic>{'chunks': <String>['Single-Only']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_MID_CANCEL_BREAK', 'respond': <String, dynamic>{'chunks': <String>['Break-A ', 'Break-B ', 'Break-C']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_MID_CANCEL_PIPE', 'respond': <String, dynamic>{'chunks': <String>['PipeCancel-1 ', 'PipeCancel-2 ', 'PipeCancel-3']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_RECOVERY_AFTER_CANCEL', 'respond': <String, dynamic>{'text': 'Recovered after cancel.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_STREAM_ERR_QUOTA', 'respond': <String, dynamic>{'error': <String, dynamic>{'code': 429, 'message': 'Chat stream quota exhausted.', 'status': 'RESOURCE_EXHAUSTED'}}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_RECOVERY_AFTER_ERR', 'respond': <String, dynamic>{'text': 'Recovered after error.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_AGGREGATE_CHUNKS', 'respond': <String, dynamic>{'chunks': <String>['Agg ', 'part ', 'one.']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_BLOCK_SAFETY', 'respond': <String, dynamic>{'candidates': <Map<String, dynamic>>[<String, dynamic>{'index': 0, 'finishReason': 'SAFETY', 'finishMessage': 'Unary chat blocked.'}]}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_STREAM_BLOCK_SAFETY', 'respond': <String, dynamic>{'candidates': <Map<String, dynamic>>[<String, dynamic>{'index': 0, 'finishReason': 'SAFETY', 'finishMessage': 'Stream chat safety block.'}]}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_STREAM_BLOCK_RECITATION', 'respond': <String, dynamic>{'candidates': <Map<String, dynamic>>[<String, dynamic>{'index': 0, 'finishReason': 'RECITATION', 'finishMessage': 'Stream chat recitation block.'}]}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_BLOCK_PROMPT_FEEDBACK', 'respond': <String, dynamic>{'promptFeedback': <String, dynamic>{'blockReason': 'PROHIBITED_CONTENT', 'safetyRatings': const <Map<String, dynamic>>[]}}},
      <String, dynamic>{'match': 'FLUTTER_AI_CHAT_AFTER_BLOCKS', 'respond': <String, dynamic>{'text': 'Clean turn after blocks.'}},
      <String, dynamic>{'match': 'FLUTTER_AI_CONCURRENT_PAUSE_A', 'respond': <String, dynamic>{'chunks': <String>['PauseA-1 ', 'PauseA-2 ', 'PauseA-3']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CONCURRENT_FLOW_B', 'respond': <String, dynamic>{'chunks': <String>['FlowB-1 ', 'FlowB-2 ', 'FlowB-3']}},
      <String, dynamic>{'match': 'FLUTTER_AI_CONCURRENT_REUSE_C', 'respond': <String, dynamic>{'chunks': <String>['Reuse ', 'clean!']}},
    ],
  };
}

Future<({FirebaseApp app, PyricBridgeClient client})> connectLiveAiApp(
  Uri bridgeUri,
  String suffix,
) async {
  final projectId = resolveLiveAiProjectId();
  final liveApp = await Firebase.initializeApp(
    name: 'flutter-ai-$suffix-${DateTime.now().microsecondsSinceEpoch}',
    options: FirebaseOptions(
      apiKey: 'demo-flutter-live-api-key',
      appId: '1:424242424242:android:flutterailive',
      messagingSenderId: '424242424242',
      projectId: projectId,
    ),
  );
  final client = PyricBridgeClient(
    uri: bridgeUri,
    headers: <String, dynamic>{'Host': '${bridgeUri.host}:${bridgeUri.port}'},
  );
  await client.connect();
  return (app: liveApp, client: client);
}
