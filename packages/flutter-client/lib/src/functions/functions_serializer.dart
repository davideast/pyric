/// Protobuf type URL used by the Firebase callable wire protocol for signed 64-bit integers.
const String int64TypeUrl = 'type.googleapis.com/google.protobuf.Int64Value';

/// Protobuf type URL used by the Firebase callable wire protocol for unsigned 64-bit integers.
const String uint64TypeUrl = 'type.googleapis.com/google.protobuf.UInt64Value';

/// True on JS-number targets (dart2js), where `int` and `double` share IEEE-754
/// doubles (`double.infinity is int` and `1e25 is int` are both true).
const bool _hasJsNumbers = identical(0, 0.0);

const int _maxJsSafeInteger = 9007199254740991;
const int _minJsSafeInteger = -9007199254740991;
// Both -2^63 and 2^63 are exact powers of two in IEEE-754 binary64.
const double _minInt64AsDouble = -9223372036854775808.0;
const double _twoTo63AsDouble = 9223372036854775808.0;

final BigInt _minJsSafeBigInt = BigInt.from(_minJsSafeInteger);
final BigInt _maxJsSafeBigInt = BigInt.from(_maxJsSafeInteger);
final BigInt _minInt64 = BigInt.parse('-9223372036854775808');
final BigInt _maxInt64 = BigInt.parse('9223372036854775807');
final BigInt _maxUint64 = BigInt.parse('18446744073709551615');

final RegExp _signedDecimalIntegerPattern = RegExp(r'^-?[0-9]+$');
final RegExp _unsignedDecimalIntegerPattern = RegExp(r'^[0-9]+$');

/// Encodes a Dart value into a JSON-encodable callable wire representation.
///
/// Signed 64-bit [int] values outside IEEE-754 53-bit safe integer bounds
/// (`[-9007199254740991, 9007199254740991]`) and signed 64-bit [BigInt] values
/// are wrapped as `Int64Value` objects; unsigned [BigInt] values in
/// `[2^63, 2^64 - 1]` are wrapped as `UInt64Value` objects. On JS-number
/// targets (dart2js), finite numbers outside `[-2^63, 2^63 - 1]` stay plain
/// JSON doubles, while in-range values outside 53-bit safe bounds are formatted
/// with `BigInt.from` so decimal digits are exact.
///
/// Throws [ArgumentError] on non-finite numbers (`NaN`, `Infinity`,
/// `-Infinity`), [BigInt] values outside `[-2^63, 2^64 - 1]`, maps with
/// non-[String] keys, cyclic [List]/[Map] containers, or unsupported types.
Object? encodeCallableData(Object? data) {
  return _encodeValue(data, null);
}

Object? _encodeNumber(num data) {
  // Check finiteness before `is int`: on dart2js `double.infinity is int` is true.
  if (!data.isFinite) {
    throw ArgumentError('Cannot encode non-finite number: $data');
  }
  if (data is int && (data < _minJsSafeInteger || data > _maxJsSafeInteger)) {
    if (_hasJsNumbers) {
      if (data < _minInt64AsDouble || data >= _twoTo63AsDouble) {
        return data;
      }
      return <String, Object?>{
        '@type': int64TypeUrl,
        'value': BigInt.from(data).toString(),
      };
    }
    return <String, Object?>{
      '@type': int64TypeUrl,
      'value': data.toString(),
    };
  }
  return data;
}

Object? _encodeValue(Object? data, Set<Object>? ancestors) {
  if (data == null || data is bool || data is String) {
    return data;
  }
  if (data is num) {
    return _encodeNumber(data);
  }
  if (data is BigInt) {
    if (data < _minInt64 || data > _maxUint64) {
      throw ArgumentError('BigInt value out of 64-bit integer range: $data');
    }
    return <String, Object?>{
      '@type': data > _maxInt64 ? uint64TypeUrl : int64TypeUrl,
      'value': data.toString(),
    };
  }
  if (data is List) {
    final active = ancestors ?? Set<Object>.identity();
    if (!active.add(data)) {
      throw ArgumentError('Cannot encode cyclic callable payload.');
    }
    try {
      return data
          .map<Object?>((item) => _encodeValue(item, active))
          .toList(growable: false);
    } finally {
      active.remove(data);
    }
  }
  if (data is Map) {
    final active = ancestors ?? Set<Object>.identity();
    if (!active.add(data)) {
      throw ArgumentError('Cannot encode cyclic callable payload.');
    }
    try {
      final encoded = <String, Object?>{};
      for (final entry in data.entries) {
        final key = entry.key;
        if (key is! String) {
          throw ArgumentError(
            'Callable map keys must be strings, got ${key.runtimeType}',
          );
        }
        encoded[key] = _encodeValue(entry.value, active);
      }
      return encoded;
    } finally {
      active.remove(data);
    }
  }
  throw ArgumentError(
    'Unsupported type in callable request payload: ${data.runtimeType}',
  );
}

/// Decodes a parsed JSON value from a callable wire response into Dart values.
///
/// Unwraps `Int64Value` and `UInt64Value` protobuf wrappers into Dart [int]
/// values when exact (signed 64-bit on VM/Wasm, 53-bit safe integer bounds on
/// JS-number targets) and returns [BigInt] otherwise so full 64-bit precision
/// is preserved. Maps whose `@type` is `null` are decoded as plain maps.
///
/// Throws [ArgumentError] on non-finite numbers (`NaN`, `Infinity`,
/// `-Infinity`, including JSON numbers such as `1e309` that overflow to
/// infinity), non-[String] map keys, cyclic containers, or unsupported
/// non-JSON types. Throws [FormatException] on unrecognized or non-[String]
/// non-null `@type` wrappers and malformed or out-of-range integer strings.
Object? decodeCallableData(Object? json) {
  return _decodeValue(json, null);
}

Object _toExactDartInteger(BigInt value) {
  if (_hasJsNumbers) {
    if (value >= _minJsSafeBigInt && value <= _maxJsSafeBigInt) {
      return value.toInt();
    }
    return value;
  }
  if (value <= _maxInt64) {
    return value.toInt();
  }
  return value;
}

Object _decodeWrappedInt64(String typeUrl, Object? rawValue) {
  if (rawValue is! String) {
    throw FormatException(
      'Expected string value for $typeUrl, got ${rawValue.runtimeType}',
    );
  }
  final isSigned = typeUrl == int64TypeUrl;
  final pattern =
      isSigned ? _signedDecimalIntegerPattern : _unsignedDecimalIntegerPattern;
  if (!pattern.hasMatch(rawValue)) {
    throw FormatException('Invalid integer value for $typeUrl: $rawValue');
  }
  final asBigInt = BigInt.tryParse(rawValue);
  if (asBigInt == null) {
    throw FormatException('Invalid integer value for $typeUrl: $rawValue');
  }
  if (isSigned) {
    if (asBigInt < _minInt64 || asBigInt > _maxInt64) {
      throw FormatException(
        'Int64Value out of signed 64-bit range: $rawValue',
      );
    }
    return _toExactDartInteger(asBigInt);
  }
  if (asBigInt < BigInt.zero || asBigInt > _maxUint64) {
    throw FormatException(
      'UInt64Value out of unsigned 64-bit range: $rawValue',
    );
  }
  return _toExactDartInteger(asBigInt);
}

Object? _decodeValue(Object? json, Set<Object>? ancestors) {
  if (json == null || json is bool || json is String) {
    return json;
  }
  if (json is num) {
    if (!json.isFinite) {
      throw ArgumentError('Cannot decode non-finite number: $json');
    }
    return json;
  }
  if (json is List) {
    final active = ancestors ?? Set<Object>.identity();
    if (!active.add(json)) {
      throw ArgumentError('Cannot decode cyclic callable payload.');
    }
    try {
      return json.map<dynamic>((item) => _decodeValue(item, active)).toList();
    } finally {
      active.remove(json);
    }
  }
  if (json is Map) {
    final active = ancestors ?? Set<Object>.identity();
    if (!active.add(json)) {
      throw ArgumentError('Cannot decode cyclic callable payload.');
    }
    try {
      for (final key in json.keys) {
        if (key is! String) {
          throw ArgumentError(
            'Callable map keys must be strings, got ${key.runtimeType}',
          );
        }
      }

      final rawType = json['@type'];
      if (rawType != null) {
        if (rawType is! String) {
          throw FormatException(
            'Unsupported @type in callable payload: '
            'expected String, got ${rawType.runtimeType}',
          );
        }
        if (rawType == int64TypeUrl || rawType == uint64TypeUrl) {
          return _decodeWrappedInt64(rawType, json['value']);
        }
        throw FormatException('Unsupported @type in callable payload: $rawType');
      }

      final decoded = <String, dynamic>{};
      for (final entry in json.entries) {
        decoded[entry.key as String] = _decodeValue(entry.value, active);
      }
      return decoded;
    } finally {
      active.remove(json);
    }
  }
  throw ArgumentError(
    'Unsupported type in callable response payload: ${json.runtimeType}',
  );
}
