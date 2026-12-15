import Contacts
import SwiftUI
import UIKit

@main
struct ContactBridgeApp: App {
    var body: some Scene {
        WindowGroup {
            BridgeHome()
        }
    }
}

@MainActor
private final class BridgeModel: ObservableObject {
    @Published private(set) var permission: CNAuthorizationStatus = CNContactStore.authorizationStatus(for: .contacts)
    @Published private(set) var code: String?
    @Published private(set) var requesting = false
    @Published private(set) var error: String?
    private var server: USBServer?

    func refreshPermission() {
        permission = CNContactStore.authorizationStatus(for: .contacts)
    }

    func requestPermission() async {
        requesting = true
        error = nil
        defer { requesting = false }
        do {
            _ = try await CNContactStore().requestAccess(for: .contacts)
        } catch {
            error = "Не удалось запросить доступ к контактам. Откройте настройки приложения."
        }
        refreshPermission()
    }

    func start() {
        refreshPermission()
        guard permission == .authorized && server == nil else { return }
        error = nil
        let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
        var generator = SystemRandomNumberGenerator()
        let rawCode = String((0..<8).map { _ in alphabet[Int.random(in: alphabet.indices, using: &generator)] })
        do {
            server = try USBServer(code: rawCode)
            code = String(rawCode.prefix(4)) + "-" + String(rawCode.suffix(4))
            UIApplication.shared.isIdleTimerDisabled = true
        } catch let failure as BridgeError {
            error = failure.detail
        } catch {
            error = "Не удалось открыть USB-сеанс на iPhone."
        }
    }

    func stop() {
        guard let server else { return }
        server.stop()
        self.server = nil
        code = nil
        UIApplication.shared.isIdleTimerDisabled = false
    }
}

private struct BridgeHome: View {
    @StateObject private var model = BridgeModel()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    private let accent = Color(red: 0.53, green: 0.92, blue: 0.76)
    private let surface = Color(red: 0.09, green: 0.13, blue: 0.14)

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                Image(systemName: "person.crop.rectangle.stack")
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundStyle(accent)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 10) {
                    Text("Перелёт")
                        .font(.largeTitle.bold())
                        .accessibilityAddTraits(.isHeader)
                    Text("Подключите iPhone кабелем и откройте «Перелёт» на компьютере.")
                        .font(.body)
                        .foregroundStyle(.secondary)
                }
                VStack(alignment: .leading, spacing: 16) {
                    if let code = model.code {
                        Label("USB-сеанс активен", systemImage: "checkmark.circle.fill")
                            .font(.headline)
                            .foregroundStyle(accent)
                        Text(code)
                            .font(.system(.largeTitle, design: .monospaced).weight(.bold))
                            .monospacedDigit()
                            .textSelection(.enabled)
                            .accessibilityLabel("Код " + code.map(String.init).joined(separator: " "))
                        Text("Введите этот код в приложении Windows. Оставьте экран открытым до завершения.")
                            .foregroundStyle(.secondary)
                        Button("Остановить перенос", action: model.stop)
                            .buttonStyle(.bordered)
                    } else if model.permission == .authorized {
                        Label("Полный доступ к контактам", systemImage: "checkmark.circle")
                            .font(.headline)
                        Button("Включить перенос по USB", action: model.start)
                            .buttonStyle(.borderedProminent)
                    } else if model.permission == .notDetermined {
                        Label("Нужен доступ к контактам", systemImage: "person.crop.circle.badge.questionmark")
                            .font(.headline)
                        Text("Выберите полный доступ, чтобы компьютер сравнил весь список и добавил только выбранные контакты.")
                            .foregroundStyle(.secondary)
                        Button("Разрешить доступ") {
                            Task { await model.requestPermission() }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(model.requesting)
                    } else {
                        Label("Нужен полный доступ", systemImage: "exclamationmark.circle")
                            .font(.headline)
                        Text("Откройте настройки приложения, выберите «Контакты», затем «Полный доступ».")
                            .foregroundStyle(.secondary)
                        Button("Открыть настройки") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    if let error = model.error {
                        Label(error, systemImage: "exclamationmark.circle")
                            .font(.callout)
                            .foregroundStyle(.orange)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(22)
                .background(surface, in: RoundedRectangle(cornerRadius: 22))
            }
            .padding(26)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(Color(red: 0.04, green: 0.06, blue: 0.07).ignoresSafeArea())
        .preferredColorScheme(.dark)
        .tint(accent)
        .onAppear { model.refreshPermission() }
        .onChange(of: scenePhase) { phase in
            if phase == .active { model.refreshPermission() } else { model.stop() }
        }
    }
}
