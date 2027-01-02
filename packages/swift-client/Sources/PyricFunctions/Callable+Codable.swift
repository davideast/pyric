import Foundation

private struct UncheckedCallableCallback: @unchecked Sendable {
    let invoke: (HTTPSCallableResult?, Error?) -> Void
}

/// Generic `Codable` wrapper around `HTTPSCallable`, matching `FirebaseFunctions.Callable` (`13.2.0`).
public struct Callable<Request: Encodable, Response: Decodable>: Sendable {
    private let callable: HTTPSCallable
    private let encoder: FirebaseDataEncoder
    private let decoder: FirebaseDataDecoder

    /// Request timeout in seconds when calling the function (defaults to `70.0`).
    public var timeoutInterval: TimeInterval {
        get { callable.timeoutInterval }
        nonmutating set { callable.timeoutInterval = newValue }
    }

    public init(
        callable: HTTPSCallable,
        encoder: FirebaseDataEncoder = FirebaseDataEncoder(),
        decoder: FirebaseDataDecoder = FirebaseDataDecoder()
    ) {
        self.callable = callable
        self.encoder = encoder
        self.decoder = decoder
    }

    /// Executes this typed Callable HTTPS trigger asynchronously.
    public func call(_ data: Request) async throws -> Response {
        let encoded = try encoder.encode(data)
        let decoderRef = decoder.snapshot()
        let result = try await callable.call(encoded)
        return try decoderRef.decode(Response.self, from: result.data)
    }

    /// Directly invokes this `Callable` like a Swift function (`try await greeter(request)`).
    public func callAsFunction(_ data: Request) async throws -> Response {
        try await call(data)
    }

    /// Completion-handler overload executing this typed Callable HTTPS trigger.
    /// Encodes and snapshots decoder options synchronously, and always invokes `completion`
    /// asynchronously (including on encoding failure).
    public func call(
        _ data: Request,
        completion: @escaping @Sendable (Result<Response, Error>) -> Void
    ) {
        let encoded: Any
        do {
            encoded = try encoder.encode(data)
        } catch {
            let failure = UncheckedCallableCallback { _, err in
                if let err {
                    completion(.failure(err))
                }
            }
            Task {
                failure.invoke(nil, error)
            }
            return
        }
        invokeCompletion(with: encoded, decoder: decoder.snapshot(), completion: completion)
    }

    /// Completion-handler `callAsFunction` overload.
    public func callAsFunction(
        _ data: Request,
        completion: @escaping @Sendable (Result<Response, Error>) -> Void
    ) {
        call(data, completion: completion)
    }

    private func invokeCompletion(
        with encoded: Any?,
        decoder decoderRef: FirebaseDataDecoder,
        completion: @escaping @Sendable (Result<Response, Error>) -> Void
    ) {
        let callback = UncheckedCallableCallback { result, error in
            if let error {
                completion(.failure(error))
                return
            }
            guard let result else {
                completion(.failure(FunctionsError(.internal, message: "Callable completed without result or error.")))
                return
            }
            do {
                let decoded = try decoderRef.decode(Response.self, from: result.data)
                completion(.success(decoded))
            } catch {
                completion(.failure(error))
            }
        }
        callable.call(encoded) { result, error in
            callback.invoke(result, error)
        }
    }
}

@available(macOS 14.0, iOS 17.0, watchOS 10.0, tvOS 17.0, *)
public extension Callable where Request == Never {
    /// Executes a parameterless Callable HTTPS trigger when `Request == Never`.
    func call() async throws -> Response {
        let decoderRef = decoder.snapshot()
        let result = try await callable.call(nil)
        return try decoderRef.decode(Response.self, from: result.data)
    }

    /// Directly invokes a parameterless `Callable` when `Request == Never`.
    func callAsFunction() async throws -> Response {
        try await call()
    }

    /// Completion-handler overload executing a parameterless `Callable` when `Request == Never`.
    func call(completion: @escaping @Sendable (Result<Response, Error>) -> Void) {
        invokeCompletion(with: nil, decoder: decoder.snapshot(), completion: completion)
    }

    /// Completion-handler `callAsFunction` overload when `Request == Never`.
    func callAsFunction(completion: @escaping @Sendable (Result<Response, Error>) -> Void) {
        call(completion: completion)
    }
}

public extension Callable where Request: Sendable, Response: Sendable {
    /// Streams responses from a streaming callable function (`Accept: text/event-stream`).
    ///
    /// When `Response` is `StreamResponse<Message, Result>`, yields both `.message(Message)`
    /// chunks and the terminal `.result(Result)`. Otherwise yields decoded `Response` chunks
    /// for each streamed message frame.
    func stream(_ data: Request? = nil) throws -> AsyncThrowingStream<Response, Error> {
        let encoded: Any?
        do {
            if let data {
                encoded = try encoder.encode(data)
            } else {
                encoded = nil
            }
        } catch {
            throw FunctionsError(
                .invalidArgument,
                message: FunctionsErrorCode.invalidArgument.defaultDescription,
                underlyingError: error
            )
        }

        let rawStream = callable.stream(encoded)
        let decoderRef = decoder.snapshot()
        let expectsStreamResponseEnum = Response.self is any _FunctionsStreamResponseMarker.Type

        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await event in rawStream {
                        if expectsStreamResponseEnum {
                            let envelope: [String: Any]
                            switch event {
                            case .message(let chunk):
                                envelope = ["message": chunk]
                            case .result(let finalResult):
                                envelope = ["result": finalResult.data]
                            }
                            do {
                                let decoded = try decoderRef.decode(Response.self, from: envelope)
                                continuation.yield(decoded)
                            } catch let fnError as FunctionsError {
                                throw fnError
                            } catch {
                                throw FunctionsError(
                                    .dataLoss,
                                    message: FunctionsErrorCode.dataLoss.defaultDescription,
                                    underlyingError: error
                                )
                            }
                        } else {
                            guard case .message(let chunk) = event else {
                                continue
                            }
                            do {
                                let decoded = try decoderRef.decode(Response.self, from: chunk)
                                continuation.yield(decoded)
                            } catch let fnError as FunctionsError {
                                throw fnError
                            } catch {
                                throw FunctionsError(
                                    .dataLoss,
                                    message: FunctionsErrorCode.dataLoss.defaultDescription,
                                    underlyingError: error
                                )
                            }
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { @Sendable _ in
                task.cancel()
            }
        }
    }
}
