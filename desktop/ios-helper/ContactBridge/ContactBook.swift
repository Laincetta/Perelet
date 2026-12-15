import Contacts
import CryptoKit
import Foundation

struct BridgeError: Error {
    let status: Int
    let detail: String
}

struct ContactSnapshot {
    let vCard: Data
    let eTag: String
}

final class ContactBook {
    static let maxBytes = 48 * 1024 * 1024
    static let maxCards = 50_000
    private let store = CNContactStore()

    static var hasFullAccess: Bool {
        CNContactStore.authorizationStatus(for: .contacts) == .authorized
    }

    func snapshot() throws -> ContactSnapshot {
        try requireFullAccess()
        let request = CNContactFetchRequest(keysToFetch: [
            CNContactVCardSerialization.descriptorForRequiredKeys()
        ])
        request.unifyResults = true
        var buffer = Data()
        var pending: [CNContact] = []
        var hashes: [String] = []
        var issue: Error?
        var count = 0

        func appendPending() throws {
            guard !pending.isEmpty else { return }
            let batch = try CNContactVCardSerialization.data(with: pending)
            guard buffer.count + batch.count <= Self.maxBytes else {
                throw BridgeError(status: 413, detail: "Книга контактов превышает 48 МБ. Используйте перенос с файлами.")
            }
            let batchHashes = try Self.cardHashes(batch)
            guard batchHashes.count == pending.count else {
                throw BridgeError(status: 500, detail: "iPhone не смог выгрузить все контакты.")
            }
            buffer.append(batch)
            if buffer.last != 10 { buffer.append(contentsOf: [13, 10]) }
            guard buffer.count <= Self.maxBytes else {
                throw BridgeError(status: 413, detail: "Книга контактов превышает 48 МБ. Используйте перенос с файлами.")
            }
            hashes.append(contentsOf: batchHashes)
            pending.removeAll(keepingCapacity: true)
        }

        do {
            try store.enumerateContacts(with: request) { contact, stop in
                count += 1
                guard count <= Self.maxCards else {
                    issue = BridgeError(status: 413, detail: "В книге больше 50 000 контактов. Используйте перенос с файлами.")
                    stop.pointee = true
                    return
                }
                pending.append(contact)
                guard pending.count >= 32 else { return }
                do {
                    try appendPending()
                } catch {
                    issue = error
                    stop.pointee = true
                }
            }
            if let issue { throw issue }
            try appendPending()
        } catch let error as BridgeError {
            throw error
        } catch {
            throw BridgeError(status: 500, detail: "Не удалось прочитать контакты iPhone. Проверьте разрешение и повторите чтение.")
        }

        var digest = SHA256()
        for hash in hashes.sorted() { digest.update(data: Data(hash.utf8)) }
        return ContactSnapshot(vCard: buffer, eTag: "\"" + Self.hex(digest.finalize()) + "\"")
    }

    func add(_ data: Data, ifMatch: String?, isActive: () -> Bool) throws -> Int {
        try requireFullAccess()
        guard let ifMatch else {
            throw BridgeError(status: 428, detail: "Сначала прочитайте актуальную книгу контактов iPhone.")
        }
        let contacts: [CNContact]
        do {
            let cards = try Self.cardHashes(data)
            guard !cards.isEmpty, cards.count <= Self.maxCards else {
                throw BridgeError(status: 422, detail: "Файл должен содержать от 1 до 50 000 карточек контактов.")
            }
            contacts = try CNContactVCardSerialization.contacts(with: data)
            guard contacts.count == cards.count else {
                throw BridgeError(status: 422, detail: "iPhone не смог прочитать все карточки. Запись не начата.")
            }
        } catch let error as BridgeError {
            throw error
        } catch {
            throw BridgeError(status: 422, detail: "iPhone не смог прочитать карточки vCard. Запись не начата.")
        }

        let save = CNSaveRequest()
        for contact in contacts {
            save.add(try Self.newContact(from: contact), toContainerWithIdentifier: nil)
        }
        guard try snapshot().eTag == ifMatch else {
            throw BridgeError(status: 409, detail: "Книга контактов iPhone изменилась. Сравните списки заново.")
        }
        guard isActive() else {
            throw BridgeError(status: 503, detail: "Сеанс переноса завершён.")
        }
        do {
            try store.execute(save)
        } catch {
            throw BridgeError(status: 500, detail: "iPhone не подтвердил запись пакета. Прочитайте книгу контактов перед повтором.")
        }
        return contacts.count
    }

    private func requireFullAccess() throws {
        if !Self.hasFullAccess {
            throw BridgeError(status: 403, detail: "Предоставьте полный доступ к контактам iPhone.")
        }
    }

    private static func newContact(from source: CNContact) throws -> CNMutableContact {
        let target = CNMutableContact()
        guard let parsed = source.mutableCopy() as? CNMutableContact else {
            throw BridgeError(status: 422, detail: "Не удалось подготовить новую карточку. Запись не начата.")
        }
        func copy<Value>(_ key: String, _ path: ReferenceWritableKeyPath<CNMutableContact, Value>) {
            if source.isKeyAvailable(key) {
                target[keyPath: path] = parsed[keyPath: path]
            }
        }
        copy(CNContactTypeKey, \.contactType)
        copy(CNContactNamePrefixKey, \.namePrefix)
        copy(CNContactGivenNameKey, \.givenName)
        copy(CNContactMiddleNameKey, \.middleName)
        copy(CNContactFamilyNameKey, \.familyName)
        copy(CNContactPreviousFamilyNameKey, \.previousFamilyName)
        copy(CNContactNameSuffixKey, \.nameSuffix)
        copy(CNContactNicknameKey, \.nickname)
        copy(CNContactPhoneticGivenNameKey, \.phoneticGivenName)
        copy(CNContactPhoneticMiddleNameKey, \.phoneticMiddleName)
        copy(CNContactPhoneticFamilyNameKey, \.phoneticFamilyName)
        copy(CNContactOrganizationNameKey, \.organizationName)
        copy(CNContactPhoneticOrganizationNameKey, \.phoneticOrganizationName)
        copy(CNContactDepartmentNameKey, \.departmentName)
        copy(CNContactJobTitleKey, \.jobTitle)
        copy(CNContactBirthdayKey, \.birthday)
        copy(CNContactNonGregorianBirthdayKey, \.nonGregorianBirthday)
        copy(CNContactDatesKey, \.dates)
        copy(CNContactPhoneNumbersKey, \.phoneNumbers)
        copy(CNContactEmailAddressesKey, \.emailAddresses)
        copy(CNContactPostalAddressesKey, \.postalAddresses)
        copy(CNContactUrlAddressesKey, \.urlAddresses)
        copy(CNContactSocialProfilesKey, \.socialProfiles)
        copy(CNContactInstantMessageAddressesKey, \.instantMessageAddresses)
        copy(CNContactRelationsKey, \.contactRelations)
        copy(CNContactImageDataKey, \.imageData)
        return target
    }

    // Drop generated metadata and unfold each card before hashing. Contact order is immaterial.
    private static func cardHashes(_ data: Data) throws -> [String] {
        guard let text = String(data: data, encoding: .utf8) else {
            throw BridgeError(status: 422, detail: "Карточки должны быть в кодировке UTF-8.")
        }
        var hashes: [String] = []
        var hash: SHA256?
        var activeLine: String?
        var failed = false

        func flushLine() {
            guard let line = activeLine else { return }
            activeLine = nil
            let upper = line.uppercased()
            if upper == "BEGIN:VCARD" {
                if hash != nil { failed = true }
                hash = SHA256()
            } else if upper == "END:VCARD" {
                guard let card = hash else { failed = true; return }
                hashes.append(hex(card.finalize()))
                hash = nil
            } else if hash == nil {
                if !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { failed = true }
            } else if !upper.hasPrefix("REV:") && !upper.hasPrefix("REV;")
                    && !upper.hasPrefix("PRODID:") && !upper.hasPrefix("PRODID;") {
                hash?.update(data: Data(line.utf8))
                hash?.update(data: Data([10]))
            }
        }

        text.enumerateLines { line, stop in
            if line.hasPrefix(" ") || line.hasPrefix("\t") {
                guard activeLine != nil else { failed = true; stop = true; return }
                activeLine?.append(contentsOf: line.dropFirst())
            } else {
                flushLine()
                activeLine = line
            }
            if failed || hashes.count > maxCards { stop = true }
        }
        flushLine()
        guard !failed && hash == nil && hashes.count <= maxCards else {
            throw BridgeError(status: 422, detail: "Формат карточек vCard повреждён.")
        }
        return hashes
    }

    private static func hex<D: Digest>(_ digest: D) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }
}
