import Darwin
import Foundation

final class USBServer {
    static let port: UInt16 = 41920
    private let queue = DispatchQueue(label: "app.contact-transfer.iphone.listener")
    private let worker = DispatchQueue(label: "app.contact-transfer.iphone.contacts", qos: .userInitiated)
    private let life = NSLock()
    private let book = ContactBook()
    private let descriptor: Int32
    private let source: DispatchSourceRead
    private let code: Data
    private var running = true
    private var client: Int32?
    private var waitingClient: Int32?
    private var badCodeCount = 0

    init(code: String) throws {
        self.code = Data(code.utf8)
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { throw Self.socketError() }
        var reuse: Int32 = 1
        guard Darwin.setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size)) == 0 else {
            Darwin.close(fd)
            throw Self.socketError()
        }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = Self.port.bigEndian
        inet_pton(AF_INET, "127.0.0.1", &address.sin_addr)
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, Darwin.listen(fd, 2) == 0,
              Darwin.fcntl(fd, F_SETFL, O_NONBLOCK) == 0 else {
            Darwin.close(fd)
            throw Self.socketError()
        }
        descriptor = fd
        source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.accept() }
        source.setCancelHandler { _ = Darwin.close(fd) }
        source.activate()
    }

    private static func socketError() -> BridgeError {
        BridgeError(status: 500, detail: "Не удалось открыть USB-сеанс на iPhone. Попробуйте снова.")
    }

    private func isRunning() -> Bool {
        life.lock()
        defer { life.unlock() }
        return running
    }

    func stop() {
        life.lock()
        running = false
        life.unlock()
        source.cancel()
        queue.async {
            if let client = self.client { Darwin.shutdown(client, SHUT_RDWR) }
            if let waitingClient = self.waitingClient { Darwin.close(waitingClient) }
            self.waitingClient = nil
        }
    }

    private func accept() {
        let connection = Darwin.accept(descriptor, nil, nil)
        guard connection >= 0 else { return }
        guard isRunning() else {
            Darwin.close(connection)
            return
        }
        if client != nil {
            if waitingClient == nil { waitingClient = connection } else { Darwin.close(connection) }
            return
        }
        serve(connection)
    }

    private func serve(_ connection: Int32) {
        client = connection
        worker.async { [self] in
            defer {
                self.queue.async {
                    Darwin.close(connection)
                    self.client = nil
                    if let waiting = self.waitingClient {
                        self.waitingClient = nil
                        if self.isRunning() { self.serve(waiting) } else { Darwin.close(waiting) }
                    }
                }
            }
            Exchange(
                descriptor: connection,
                authenticate: checkCode,
                route: route
            ).serve()
        }
    }

    private func checkCode(_ authorization: String?) throws {
        guard isRunning() else {
            throw BridgeError(status: 503, detail: "Сеанс переноса завершён.")
        }
        if badCodeCount >= 12 {
            throw BridgeError(status: 429, detail: "Слишком много неверных кодов. Остановите сеанс на iPhone и получите новый код.")
        }
        let parts = authorization?.split(separator: " ", omittingEmptySubsequences: true) ?? []
        let token = parts.count == 2 && parts[0].lowercased() == "bearer" ? Data(parts[1].utf8) : Data()
        var mismatch = token.count ^ code.count
        for (index, expected) in code.enumerated() {
            let actual: UInt8 = index < token.count ? token[token.startIndex + index] : 0
            mismatch |= Int(expected ^ actual)
        }
        guard mismatch == 0 else {
            badCodeCount += 1
            throw BridgeError(status: 401, detail: "Проверьте код, показанный в помощнике iPhone.")
        }
        badCodeCount = 0
    }

    private func route(_ header: RequestHeader, _ body: Data) throws -> Response {
        guard isRunning() else {
            throw BridgeError(status: 503, detail: "Сеанс переноса завершён.")
        }
        guard ContactBook.hasFullAccess else {
            throw BridgeError(status: 403, detail: "Предоставьте полный доступ к контактам iPhone.")
        }
        switch (header.method, header.path) {
        case ("GET", "/status"):
            return Response.json(["ready": true, "version": 1])
        case ("GET", "/contacts"):
            let snapshot = try book.snapshot()
            return Response(
                status: 200,
                contentType: "text/vcard; charset=utf-8",
                body: snapshot.vCard,
                eTag: snapshot.eTag
            )
        case ("POST", "/contacts"):
            let type = header.contentType?.components(separatedBy: ";").first ?? ""
            guard type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "text/vcard" else {
                throw BridgeError(status: 415, detail: "Укажите формат text/vcard.")
            }
            return Response.json(["added": try book.add(body, ifMatch: header.ifMatch, isActive: isRunning)])
        default:
            throw BridgeError(status: 404, detail: "Команда переноса неизвестна.")
        }
    }
}

private struct RequestHeader {
    let method: String
    let path: String
    let authorization: String?
    let contentType: String?
    let ifMatch: String?
    let length: Int

    init(_ data: Data) throws {
        let invalid = BridgeError(status: 400, detail: "Запрос переноса повреждён.")
        guard let text = String(data: data, encoding: .ascii) else { throw invalid }
        let lines = text.components(separatedBy: "\r\n")
        guard let first = lines.first else { throw invalid }
        let parts = first.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[2] == "HTTP/1.1",
              parts[0] == "GET" || parts[0] == "POST", parts[1].hasPrefix("/") else { throw invalid }
        method = String(parts[0])
        path = String(parts[1])
        var fields: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { throw invalid }
            let key = line[..<colon].lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            guard !key.isEmpty, fields[key] == nil else { throw invalid }
            fields[key] = value
        }
        guard fields["transfer-encoding"] == nil else { throw invalid }
        if fields["expect"] != nil {
            throw BridgeError(status: 417, detail: "Пакет должен включать длину и тело запроса.")
        }
        if let size = fields["content-length"] {
            guard !size.isEmpty, size.utf8.allSatisfy({ (48...57).contains($0) }), let count = Int(size) else { throw invalid }
            length = count
        } else {
            if method == "POST" { throw invalid }
            length = 0
        }
        guard length <= ContactBook.maxBytes else {
            throw BridgeError(status: 413, detail: "Пакет контактов превышает 48 МБ. Разделите его на части.")
        }
        guard method != "GET" || length == 0 else { throw invalid }
        authorization = fields["authorization"]
        contentType = fields["content-type"]
        ifMatch = fields["if-match"]
    }
}

private struct Response {
    let status: Int
    let contentType: String
    let body: Data
    var eTag: String? = nil

    static func json(_ data: [String: Any], status: Int = 200) -> Response {
        let body = (try? JSONSerialization.data(withJSONObject: data)) ?? Data()
        return Response(status: status, contentType: "application/json; charset=utf-8", body: body)
    }

    var header: Data {
        let phrases: [Int: String] = [
            200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
            404: "Not Found", 409: "Conflict", 413: "Content Too Large",
            415: "Unsupported Media Type", 417: "Expectation Failed", 422: "Unprocessable Content",
            428: "Precondition Required", 429: "Too Many Requests", 500: "Internal Server Error",
            503: "Service Unavailable"
        ]
        let tag = eTag.map { "ETag: " + $0 + "\r\n" } ?? ""
        return Data(("HTTP/1.1 \(status) \(phrases[status] ?? "Error")\r\n"
            + "Content-Type: \(contentType)\r\nContent-Length: \(body.count)\r\n"
            + "Connection: close\r\nCache-Control: no-store\r\n" + tag + "\r\n").utf8)
    }
}

private struct Exchange {
    private static let delimiter = Data([13, 10, 13, 10])
    private static let maxHeader = 8 * 1024
    let descriptor: Int32
    let authenticate: (String?) throws -> Void
    let route: (RequestHeader, Data) throws -> Response

    func serve() {
        // Passing 0 clears nonblocking mode if accept inherited the listener flags.
        guard Darwin.fcntl(descriptor, F_SETFL, 0) == 0 else { return }
        var timeout = timeval(tv_sec: 15, tv_usec: 0)
        var noSignal: Int32 = 1
        guard Darwin.setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
              Darwin.setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
              Darwin.setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size)) == 0 else { return }
        let response: Response
        do {
            guard let request = try readRequest() else { return }
            response = try route(request.header, request.body)
        } catch let failure as BridgeError {
            response = .json(["error": failure.detail], status: failure.status)
        } catch {
            response = .json(["error": "iPhone не смог выполнить команду переноса."], status: 500)
        }
        if send(response.header) { _ = send(response.body) }
    }

    private func readRequest() throws -> (header: RequestHeader, body: Data)? {
        let invalid = BridgeError(status: 400, detail: "Запрос переноса повреждён.")
        let deadline = DispatchTime.now() + 60
        var buffer = Data()
        var parsed: RequestHeader?
        var chunk = [UInt8](repeating: 0, count: 64 * 1024)

        while DispatchTime.now() < deadline {
            let count = chunk.withUnsafeMutableBytes { region in
                Darwin.recv(descriptor, region.baseAddress, region.count, 0)
            }
            if count <= 0 { return nil }
            buffer.append(contentsOf: chunk.prefix(count))
            if parsed == nil {
                guard let boundary = buffer.range(of: Self.delimiter) else {
                    if buffer.count > Self.maxHeader { throw invalid }
                    continue
                }
                guard boundary.lowerBound <= Self.maxHeader else { throw invalid }
                let header = try RequestHeader(buffer.subdata(in: buffer.startIndex..<boundary.lowerBound))
                try authenticate(header.authorization)
                parsed = header
                buffer.removeSubrange(buffer.startIndex..<boundary.upperBound)
            }
            guard let header = parsed else { throw invalid }
            guard buffer.count <= header.length else { throw invalid }
            if buffer.count == header.length { return (header, buffer) }
        }
        return nil
    }

    private func send(_ data: Data) -> Bool {
        let deadline = DispatchTime.now() + 60
        return data.withUnsafeBytes { region in
            guard let start = region.baseAddress else { return data.isEmpty }
            var sent = 0
            while sent < region.count && DispatchTime.now() < deadline {
                let count = Darwin.send(descriptor, start.advanced(by: sent), region.count - sent, 0)
                guard count > 0 else { return false }
                sent += count
            }
            return sent == region.count
        }
    }
}
