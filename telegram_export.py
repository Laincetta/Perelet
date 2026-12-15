"""Export the signed-in user's Telegram contacts for the contact transfer app."""

import argparse
import asyncio
import getpass
import json
import logging
from pathlib import Path
import re
import socket
import sys
import warnings


TELETHON_INSTALL = 'py -m pip install "Telethon==1.46.0"'
REQUEST_TIMEOUT = 30


class ExportError(Exception):
    pass


def read_secret(prompt):
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        return getpass.getpass(prompt)


def export_rows(result):
    if not hasattr(result, "contacts") or not hasattr(result, "users"):
        raise ExportError("Telegram не вернул список контактов. Повторите экспорт.")

    users = {user.id: user for user in result.users}
    rows = []
    for contact in result.contacts:
        user = users.get(contact.user_id)
        primary = getattr(user, "username", None) or ""
        aliases = {}
        if primary:
            aliases[primary.casefold()] = primary
        for alias in getattr(user, "usernames", None) or []:
            if alias.active and alias.username:
                aliases.setdefault(alias.username.casefold(), alias.username)

        phone = getattr(user, "phone", None) or ""
        if phone and not phone.startswith("+"):
            phone = "+" + phone
        rows.append(
            {
                "first_name": getattr(user, "first_name", None) or "",
                "last_name": getattr(user, "last_name", None) or "",
                "phone_number": phone,
                "username": primary or next(iter(aliases.values()), ""),
                "usernames": list(aliases.values()),
                "telegram_id": str(contact.user_id),
            }
        )
    return rows


def merge_saved_phones(rows, saved):
    def key(phone, first_name, last_name):
        digits = re.sub(r"[^0-9]", "", phone)
        name = tuple(" ".join(part.split()).casefold() for part in (first_name, last_name))
        return digits, name

    seen = {key(row["phone_number"], row["first_name"], row["last_name"]) for row in rows}
    known_numbers = {phone for phone, _ in seen if phone}
    for contact in saved:
        phone = contact.phone.strip()
        first_name = contact.first_name.strip()
        last_name = contact.last_name.strip()
        signature = key(phone, first_name, last_name)
        digits = signature[0]
        if not digits or signature in seen or (not first_name and not last_name and digits in known_numbers):
            continue
        if re.fullmatch(r"[1-9][0-9]{6,14}", phone):
            phone = "+" + phone
        rows.append({"first_name": first_name, "last_name": last_name, "phone_number": phone})
        seen.add(signature)
        known_numbers.add(digits)
    return rows


async def fetch_saved_phones(request, errors, functions, types):
    takeout_id = None
    saved = None
    try:
        session = await request(functions.account.InitTakeoutSessionRequest(contacts=True))
        takeout_id = session.id
        result = await request(functions.InvokeWithTakeoutRequest(takeout_id, functions.contacts.GetSavedRequest()))
        if not isinstance(result, list) or not all(isinstance(item, types.SavedPhoneContact) for item in result):
            return [], {"saved_phone_status": "partial"}
        saved = result
        return saved, {"saved_phone_status": "complete"}
    except errors.TakeoutInitDelayError as error:
        return [], {"saved_phone_status": "partial", "saved_phone_wait_seconds": error.seconds}
    except (errors.RPCError, asyncio.TimeoutError, ConnectionError, OSError):
        return [], {"saved_phone_status": "partial"}
    finally:
        if takeout_id is not None:
            try:
                await request(functions.InvokeWithTakeoutRequest(
                    takeout_id, functions.account.FinishTakeoutSessionRequest(success=saved is not None),
                ))
            except (errors.RPCError, asyncio.TimeoutError, ConnectionError, OSError):
                pass


def send_to_desktop(port, token, payload):
    with socket.create_connection(("127.0.0.1", port), timeout=15) as stream:
        stream.sendall(token.encode("ascii") + b"\n")
        stream.sendall(payload.encode("utf-8"))
        stream.shutdown(socket.SHUT_WR)
        with stream.makefile("rb") as reply:
            if reply.readline(16) != b"OK\n":
                raise ExportError("Приложение на компьютере не подтвердило получение контактов.")


async def fetch_contacts(api_id, api_hash, phone, telegram):
    client_class, memory_session, errors, functions, types, password_module = telegram
    logger = logging.getLogger("contact-transfer.telegram")
    logger.propagate = False
    logger.setLevel(logging.CRITICAL + 1)
    logger.addHandler(logging.NullHandler())
    client = client_class(
        memory_session(),
        api_id,
        api_hash,
        device_model="Перелёт",
        receive_updates=False,
        auto_reconnect=False,
        request_retries=2,
        connection_retries=2,
        flood_sleep_threshold=0,
        base_logger=logger,
    )
    signed_in = False
    try:
        await asyncio.wait_for(client.connect(), REQUEST_TIMEOUT)

        async def request(rpc):
            return await asyncio.wait_for(client(rpc), REQUEST_TIMEOUT)

        # The high-level Telethon sign_in fetches the account's update history.
        # Use the raw auth methods to keep this process restricted to contacts.
        sent = await request(functions.auth.SendCodeRequest(phone, api_id, api_hash, types.CodeSettings()))
        if isinstance(sent, types.auth.SentCodeSuccess):
            authorization = sent.authorization
        elif isinstance(sent, types.auth.SentCode):
            if isinstance(sent.type, (types.auth.SentCodeTypeSetUpEmailRequired, types.auth.SentCodeTypeFirebaseSms)):
                raise ExportError("Telegram запрашивает дополнительную настройку входа. Продолжите в официальном приложении Telegram.")
            email_code = isinstance(sent.type, types.auth.SentCodeTypeEmailCode)
            prompt = "Код с почты для входа в Telegram: " if email_code else "Код, который прислал Telegram: "
            code = read_secret(prompt).strip()
            if not code:
                raise ExportError("Код не введён. Чтобы повторить вход, запустите программу заново.")
            sign_in = functions.auth.SignInRequest(
                phone,
                sent.phone_code_hash,
                phone_code=None if email_code else code,
                email_verification=types.EmailVerificationCode(code) if email_code else None,
            )
            try:
                authorization = await request(sign_in)
            except errors.SessionPasswordNeededError:
                password = read_secret("Облачный пароль Telegram (двухэтапная проверка): ")
                if not password:
                    raise ExportError("Пароль не введён. Чтобы повторить вход, запустите программу заново.")
                settings = await request(functions.account.GetPasswordRequest())
                check = password_module.compute_check(settings, password)
                authorization = await request(functions.auth.CheckPasswordRequest(check))
        else:
            raise ExportError("Telegram не предоставил код для этого входа. Попробуйте экспорт в Telegram Desktop.")

        if not isinstance(authorization, types.auth.Authorization):
            raise ExportError("Telegram не подтвердил вход в существующий аккаунт. Проверьте номер.")
        signed_in = True

        result = await request(functions.contacts.GetContactsRequest(hash=0))
        if isinstance(result, types.contacts.ContactsNotModified):
            result = await request(functions.contacts.GetContactsRequest(hash=-1))
        rows = export_rows(result)
        saved, metadata = await fetch_saved_phones(request, errors, functions, types)
        return {"list": merge_saved_phones(rows, saved), **metadata}
    except errors.FloodWaitError as error:
        raise ExportError(f"Telegram просит подождать {error.seconds} с. Повторите запуск после паузы.") from None
    except (errors.PhoneCodeInvalidError, errors.PhoneCodeExpiredError):
        raise ExportError("Код неверный или устарел. Запустите программу заново и введите последний код.") from None
    except errors.PasswordHashInvalidError:
        raise ExportError("Облачный пароль неверный. Запустите программу заново и проверьте пароль.") from None
    except errors.ApiIdInvalidError:
        raise ExportError("Telegram не принял api_id и api_hash. Сверьте их с my.telegram.org.") from None
    except (errors.PhoneNumberInvalidError, errors.PhoneNumberUnoccupiedError):
        raise ExportError("Telegram не принял номер. Проверьте номер действующего аккаунта и код страны.") from None
    except (asyncio.TimeoutError, ConnectionError, OSError):
        raise ExportError("Связь с Telegram прервалась. Проверьте подключение и повторите запуск.") from None
    except errors.RPCError as error:
        raise ExportError(f"Telegram не завершил запрос ({type(error).__name__}). Повторите запуск.") from None
    finally:
        signed_out = False
        if client.is_connected():
            try:
                signed_out = await asyncio.wait_for(client.log_out(), timeout=10)
            except Exception:
                pass
        try:
            await asyncio.wait_for(client.disconnect(), timeout=10)
        except Exception:
            pass
        if signed_in and not signed_out:
            print(
                'Telegram не подтвердил выход. Завершите сеанс «Перелёт» в Telegram → Настройки → Устройства.',
                file=sys.stderr,
            )


def main():
    parser = argparse.ArgumentParser(description="Сохранить список контактов аккаунта Telegram в JSON.")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("telegram-contacts.json"),
        metavar="ФАЙЛ",
        help="путь к новому JSON-файлу (по умолчанию telegram-contacts.json)",
    )
    parser.add_argument("--desktop-port", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--desktop-token", help=argparse.SUPPRESS)
    args = parser.parse_args()
    desktop = args.desktop_port is not None
    if desktop or args.desktop_token is not None:
        if not desktop or not 1 <= args.desktop_port <= 65535 or not re.fullmatch(r"[0-9a-f]{48}", args.desktop_token or ""):
            parser.error("Неверные параметры подключения к настольному приложению.")
    target = args.output.expanduser().absolute()

    try:
        if not desktop and (target.exists() or target.is_symlink()):
            raise ExportError("Файл уже существует. Укажите новое имя через --output.")
        if not desktop and not target.parent.is_dir():
            raise ExportError("Папка для файла не найдена. Укажите существующую папку через --output.")

        try:
            from telethon import TelegramClient, errors, functions, password as password_module, types
            from telethon.sessions import MemorySession
        except ImportError:
            raise ExportError(f"Установите Telethon командой {TELETHON_INSTALL}") from None

        print("Возьмите api_id и api_hash в разделе API development tools на https://my.telegram.org.")
        print("Telegram может попросить подтвердить выгрузку сохранённых номеров в официальном приложении.")
        api_id = input("api_id: ").strip()
        if not re.fullmatch(r"[1-9][0-9]{0,9}", api_id) or int(api_id) >= 2**31:
            raise ExportError("Укажите числовой api_id из настроек Telegram API.")
        api_hash = read_secret("api_hash (ввод скрыт): ").strip()
        if not re.fullmatch(r"[0-9a-fA-F]{32}", api_hash):
            raise ExportError("Проверьте api_hash из настроек Telegram API.")
        phone = re.sub(r"[ ()-]", "", read_secret("Номер с кодом страны (ввод скрыт): "))
        if not re.fullmatch(r"\+?[0-9]{7,15}", phone):
            raise ExportError("Введите номер аккаунта Telegram с кодом страны.")

        telegram = (TelegramClient, MemorySession, errors, functions, types, password_module)
        contacts = asyncio.run(fetch_contacts(int(api_id), api_hash, phone, telegram))
        if desktop:
            payload = json.dumps({"contacts": contacts}, ensure_ascii=False, separators=(",", ":"))
            send_to_desktop(args.desktop_port, args.desktop_token, payload)
        else:
            payload = json.dumps({"contacts": contacts}, ensure_ascii=False, indent=2)
            with target.open("x", encoding="utf-8", newline="\n") as output:
                output.write(payload + "\n")
    except FileExistsError:
        print("Файл уже существует. Укажите новое имя через --output.", file=sys.stderr)
        return 1
    except (getpass.GetPassWarning, EOFError):
        print("Откройте программу в терминале с интерактивным вводом.", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Экспорт прерван.", file=sys.stderr)
        return 130
    except ExportError as error:
        print(error, file=sys.stderr)
        return 1
    except OSError:
        message = (
            "Не удалось передать контакты. Оставьте настольное приложение открытым и повторите выгрузку."
            if desktop else
            "Не удалось записать файл. Проверьте доступ к папке или укажите другой путь через --output."
        )
        print(message, file=sys.stderr)
        return 1
    except Exception as error:
        print(f"Экспорт не завершён ({type(error).__name__}). Повторите запуск.", file=sys.stderr)
        return 1

    print(f"Получено контактов: {len(contacts['list'])}")
    if contacts["saved_phone_status"] == "partial":
        wait = contacts.get("saved_phone_wait_seconds", 0)
        if wait > 0:
            print(f"Telegram отложил выгрузку сохранённых номеров на {wait} с.")
        print("Контакты аккаунта получены. Сохранённые номера можно добавить из JSON Telegram Desktop.")
    if not desktop:
        print(target)
        print("Выберите этот JSON-файл в программе «Перелёт».")
    return 0


if __name__ == "__main__":
    sys.exit(main())
