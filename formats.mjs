const encoder = new TextEncoder();
const binaryProperties = new Set(["PHOTO", "LOGO", "SOUND", "KEY"]);
const detailProperties = new Set([
  "ADR", "ANNIVERSARY", "BDAY", "CATEGORIES", "GENDER", "IMPP", "KEY", "LABEL", "LOGO",
  "NICKNAME", "NOTE", "ORG", "PHOTO", "RELATED", "ROLE", "SOUND", "TITLE", "URL",
  "X-ABDATE", "X-ABLABEL", "X-ABRELATEDNAMES", "X-ANDROID-CUSTOM", "X-PHONETIC-FIRST-NAME",
  "X-PHONETIC-LAST-NAME", "X-PHONETIC-MIDDLE-NAME", "X-SOCIALPROFILE",
]);

function clean(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim() : "";
}

function escapeText(value) {
  return value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/[,;]/g, "\\$&");
}

function unescapeText(value) {
  return value.replace(/\\([nN\\,;:])/g, (_, character) => /[nN]/.test(character) ? "\n" : character);
}

function splitUnescaped(value, separator) {
  const pieces = [];
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "\\") {
      index += 1;
    } else if (value[index] === separator) {
      pieces.push(value.slice(start, index));
      start = index + 1;
    }
  }
  pieces.push(value.slice(start));
  return pieces;
}

function splitHeader(line) {
  const fields = [];
  let start = 0;
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') inQuotes = !inQuotes;
    if (inQuotes || (character !== ";" && character !== ":")) continue;
    fields.push(line.slice(start, index));
    if (character === ":") return { fields, value: line.slice(index + 1) };
    start = index + 1;
  }
  return null;
}

function readProperty(line) {
  const header = splitHeader(line);
  if (!header || !/^(?:[\w-]+\.)?[\w-]+$/.test(header.fields[0])) return null;
  const parts = header.fields[0].split(".");
  const name = parts.pop().toUpperCase();
  return { group: parts[0] || "", name, params: header.fields.slice(1), value: header.value };
}

function parameter(property, name) {
  const entry = property.params.find((part) => part.toUpperCase().startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1).replace(/^"|"$/g, "") : "";
}

function unfold(text) {
  const lines = [];
  let pieces = [];
  let encoding = "";
  const flush = () => {
    if (pieces.length) lines.push(pieces.join(""));
    pieces = [];
  };

  for (const line of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const last = pieces.at(-1);
    if (last !== undefined && encoding === "QUOTED-PRINTABLE" && last.endsWith("=") && line) {
      pieces[pieces.length - 1] = last.slice(0, -1);
      pieces.push(line.replace(/^[\t ]/, ""));
      continue;
    }
    if (last !== undefined && /^[ \t]/.test(line)) {
      pieces.push(line.slice(1));
      continue;
    }
    if (last !== undefined && /^(?:BASE64|B)$/.test(encoding) && /^[A-Za-z0-9+/]+={0,2}$/.test(line)) {
      pieces.push(line);
      continue;
    }
    flush();
    if (!line.trim()) continue;
    pieces.push(line);
    const property = readProperty(line);
    encoding = property ? parameter(property, "ENCODING").toUpperCase() : "";
  }
  flush();
  return lines;
}

function rawBytes(value) {
  return Uint8Array.from(value, (character) => character.charCodeAt(0));
}

function decodeWithCharset(bytes, charset) {
  try {
    return new TextDecoder(charset || "utf-8", { fatal: true }).decode(bytes);
  } catch {
    if (!charset) return new TextDecoder("windows-1252").decode(bytes);
    throw new Error(`Кодировка контактов «${charset}» повреждена или не поддерживается.`);
  }
}

function decodeInput(input) {
  if (typeof input === "string") return { text: input, legacyBytes: false };
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), legacyBytes: false };
  } catch {
    const chunks = [];
    for (let index = 0; index < bytes.length; index += 8192) {
      chunks.push(String.fromCharCode(...bytes.subarray(index, index + 8192)));
    }
    return { text: chunks.join(""), legacyBytes: true };
  }
}

function decodeQuotedPrintable(value, charset) {
  const bytes = encoder.encode(value);
  let next = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 61 && index + 2 < bytes.length) {
      const pair = String.fromCharCode(bytes[index + 1], bytes[index + 2]);
      if (/^[\da-f]{2}$/i.test(pair)) {
        bytes[next++] = Number.parseInt(pair, 16);
        index += 2;
        continue;
      }
    }
    bytes[next++] = bytes[index];
  }
  return decodeWithCharset(bytes.subarray(0, next), charset);
}

function decodeUri(value) {
  try {
    return decodeURIComponent(value).replace(/[\r\n\u0000]/g, "");
  } catch {
    return value;
  }
}

function normalizeProperty(property, legacyBytes) {
  const charset = parameter(property, "CHARSET");
  const encoding = parameter(property, "ENCODING").toUpperCase();
  const types = [];
  let params = [];
  for (const param of property.params) {
    const key = param.split("=", 1)[0].toUpperCase();
    if (["CHARSET", "ENCODING", "PREF"].includes(key)) continue;
    if (key === "TYPE") {
      types.push(...param.slice(5).replace(/^"|"$/g, "").split(",").filter(Boolean));
    } else if (!param.includes("=")) {
      if (param) types.push(param);
    } else {
      params.push(param);
    }
  }
  if (parameter(property, "PREF") === "1" || property.params.some((param) => /^PREF$/i.test(param))) types.push("PREF");

  let value = property.value;
  if (encoding === "QUOTED-PRINTABLE") {
    value = decodeQuotedPrintable(value, charset).replace(/\r\n|\r|\n/g, "\\n");
  } else if (legacyBytes && /[^\u0000-\u007f]/.test(value)) {
    value = decodeWithCharset(rawBytes(value), charset);
  }

  const inlineMedia = binaryProperties.has(property.name) && value.match(/^data:([\w.+-]+)\/([\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (inlineMedia || /^(?:B|BASE64)$/.test(encoding)) {
    if (inlineMedia) {
      types.push(inlineMedia[2].replace(/^x-/i, "").toUpperCase());
      value = inlineMedia[3];
    }
    params = params.filter((param) => !/^(?:VALUE|MEDIATYPE)=/i.test(param));
    params.push("ENCODING=b");
    value = value.replace(/\s+/g, "");
  }
  if (property.name === "TEL" && /^tel:/i.test(value)) {
    value = decodeUri(value.slice(4));
    params = params.filter((param) => !/^VALUE=/i.test(param));
  }
  if (property.name === "EMAIL" && /^mailto:/i.test(value)) {
    value = decodeUri(value.slice(7).split("?")[0]);
    params = params.filter((param) => !/^VALUE=/i.test(param));
  }
  if (property.name === "BDAY") {
    value = value.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    if (/^--\d{2}-?\d{2}$/.test(value)) {
      value = value.replace(/^--(\d{2})-?(\d{2})$/, "1604-$1-$2");
      params = params.filter((param) => !/^VALUE=/i.test(param));
      params.push("VALUE=date", "X-APPLE-OMIT-YEAR=1604");
    } else {
      params = params.filter((param) => !/^VALUE=date-and-or-time$/i.test(param));
    }
  }
  if (types.length) {
    const typeList = [...new Set(types.map((type) => /^[\w-]+$/.test(type) ? type.toUpperCase() : type))].join(",");
    params.unshift(`TYPE=${/^[\w,-]+$/.test(typeList) ? typeList : `"${typeList}"`}`);
  }
  return { ...property, params, value };
}

function telegramUsername(value) {
  const result = clean(value).replace(/^@/, "");
  return /^[a-z][a-z0-9_]{2,31}$/i.test(result) ? result : "";
}

function telegramNameFromUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol === "tg:" && url.host === "resolve") return telegramUsername(url.searchParams.get("domain"));
  if (!/^https?:$/.test(url.protocol) || !/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)$/i.test(url.hostname)) return "";
  const match = url.pathname.match(/^\/([^/]+)\/?$/);
  const name = match ? telegramUsername(decodeUri(match[1])) : "";
  return /^(?:addemoji|addlist|addstickers|bg|boost|confirmphone|contact|giftcode|invoice|iv|joinchat|login|m|msg|nft|proxy|setlanguage|share|socks|web)$/i.test(name) ? "" : name;
}

function telegramId(value) {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : clean(value);
  return /^[1-9]\d{0,19}$/.test(id) ? id : "";
}

function telegramPhone(value) {
  const phone = clean(value);
  const digits = phone.replace(/[\s().-]/g, "");
  const full = /^\+?00([1-9]\d{6,14})$/.exec(digits);
  return full ? "+" + full[1] : phone;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function contactFromCard(properties) {
  const values = (name) => properties.filter((property) => property.name === name).map((property) => clean(unescapeText(property.value)));
  const phones = unique(values("TEL"));
  const emails = unique(values("EMAIL"));
  const nicknames = unique(properties
    .filter((property) => property.name === "NICKNAME")
    .flatMap((property) => splitUnescaped(property.value, ",").map((value) => clean(unescapeText(value)))));
  const usernames = unique(properties.map((property) => {
    if (property.name === "X-TELEGRAM-USERNAME") return telegramUsername(property.value);
    if (property.name === "X-SOCIALPROFILE" && parameter(property, "TYPE").toLowerCase().split(",").includes("telegram")) {
      return telegramUsername(parameter(property, "X-USER")) || telegramUsername(property.value) || telegramNameFromUrl(property.value);
    }
    return ["URL", "IMPP"].includes(property.name) ? telegramNameFromUrl(property.value) : "";
  }));
  const id = values("X-TELEGRAM-ID").map(telegramId).find(Boolean);
  const structured = properties.find((property) => property.name === "N");
  const parts = structured ? splitUnescaped(structured.value, ";").map(unescapeText) : [];
  const [familyName, givenName, middleName, prefix, suffix] = parts;
  const explicitName = values("FN").find(Boolean) || [prefix, givenName, middleName, familyName, suffix].filter(Boolean).join(" ") || values("ORG").find(Boolean) || "";
  const name = explicitName || phones[0] || emails[0] || (usernames[0] && `@${usernames[0]}`) || (id && `Telegram ${id}`) || "Без имени";
  const details = unique(properties.filter((property) => property.value && detailProperties.has(property.name) && !(["URL", "IMPP", "X-SOCIALPROFILE"].includes(property.name) && telegramNameFromUrl(property.value)))
    .map((property) => `${property.name}:${unescapeText(property.value).normalize("NFC").trim()}`));
  return {
    source: "vcard", name, givenName, familyName, phones, emails, nicknames, usernames,
    telegramId: id || undefined, nameIsFallback: !explicitName, details, vcardProperties: properties,
  };
}

const cardMetadata = new Set([
  "UID", "REV", "PRODID", "KIND", "SOURCE", "CLASS", "CLIENTPIDMAP", "X-ABUID", "X-ADDRESSBOOKSERVER-KIND",
]);

function hasContactData({ name, value }) {
  if (cardMetadata.has(name)) return false;
  if (["N", "ADR", "ORG", "GENDER"].includes(name)) value = value.replace(/[;,]/g, "");
  return Boolean(clean(unescapeText(value)));
}

export function parseVCard(input) {
  const { text, legacyBytes } = decodeInput(input);
  if (text.includes("\uFFFD")) throw new Error("В файле VCF есть повреждённые символы. Попробуйте заново экспортировать контакты или передать исходный файл.");
  const contacts = [];
  let current = null;
  let cardNumber = 0;
  for (const line of unfold(text)) {
    if (/^BEGIN:VCARD\s*$/i.test(line)) {
      if (current) throw new Error(`Контакт ${cardNumber} в VCF не закрыт строкой END:VCARD.`);
      cardNumber += 1;
      current = [];
      continue;
    }
    if (!current) throw new Error("Не удалось прочитать VCF. Ожидалась строка BEGIN:VCARD.");
    if (/^END:VCARD\s*$/i.test(line)) {
      const version = current.find((property) => property.name === "VERSION")?.value.trim();
      if (version && !["2.1", "3.0", "4.0"].includes(version)) throw new Error(`Версия vCard «${version}» не поддерживается.`);
      const properties = current.filter((entry) => entry.name !== "VERSION").map((entry) => normalizeProperty(entry, legacyBytes));
      if (properties.some(hasContactData)) contacts.push(contactFromCard(properties));
      current = null;
      continue;
    }
    const property = readProperty(line);
    if (!property) throw new Error(`Некорректная строка в контакте ${cardNumber} файла VCF.`);
    current.push(property);
  }
  if (current) throw new Error(`Контакт ${cardNumber} в VCF не закрыт строкой END:VCARD.`);
  if (cardNumber && !contacts.length) throw new Error("В файле VCF нет контактов. Все карточки пустые. Проверьте выгрузку.");
  if (!contacts.length) throw new Error("В файле VCF нет контактов.");
  Object.defineProperty(contacts, "omittedCount", { value: cardNumber - contacts.length });
  return contacts;
}

export function parseTelegram(text) {
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Не удалось прочитать JSON Telegram. Выберите файл result.json из экспорта контактов.");
  }
  if (!Array.isArray(data?.contacts?.list)) throw new Error("В JSON Telegram не найден список контактов. В экспорте Telegram Desktop включите «Список контактов» и выберите JSON.");
  const contacts = [];
  let omittedCount = 0;
  for (const entry of data.contacts.list) {
    const givenName = clean(entry?.first_name);
    const familyName = clean(entry?.last_name);
    const explicitName = [givenName, familyName].filter(Boolean).join(" ");
    // Keep valid 00 source values stable for saved comparisons. Older helpers could prepend an extra +.
    const rawPhone = clean(entry?.phone_number);
    const phone = rawPhone.startsWith("+00") ? telegramPhone(rawPhone) : rawPhone;
    const additionalUsernames = Array.isArray(entry?.usernames) ? entry.usernames : [];
    const usernames = unique([entry?.username, ...additionalUsernames].map(telegramUsername));
    const id = telegramId(entry?.user_id) || telegramId(entry?.telegram_id);
    const email = clean(entry?.email);
    if (!explicitName && !phone && !usernames.length && !id && !email) {
      omittedCount += 1;
      continue;
    }
    contacts.push({
      source: "telegram", name: explicitName || phone || email || (usernames[0] && `@${usernames[0]}`) || `Telegram ${id}`,
      givenName, familyName, phones: phone ? [phone] : [], emails: email ? [email] : [], nicknames: [], usernames,
      telegramId: id || undefined, nameIsFallback: !explicitName, details: [],
    });
  }
  Object.defineProperty(contacts, "omittedCount", { value: omittedCount });
  return contacts;
}

function foldLine(line) {
  const folded = [];
  let segment = "";
  let size = 0;
  for (const character of line) {
    const code = character.codePointAt(0);
    const length = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (size + length > 75) {
      folded.push(segment);
      segment = " ";
      size = 1;
    }
    segment += character;
    size += length;
  }
  folded.push(segment);
  return folded.join("\r\n");
}

function encodeContact(contact) {
  const lines = ["BEGIN:VCARD", "VERSION:3.0"];
  const properties = contact.vcardProperties || [];
  const formatPhone = contact.source === "telegram" ? telegramPhone : clean;
  const name = (contact.nameIsFallback && contact.phones?.includes(contact.name)
    ? formatPhone(contact.name) : clean(contact.name)) || "Без имени";
  if (!properties.some((property) => property.name === "FN" && property.value.trim())) lines.push(`FN:${escapeText(name)}`);
  if (!properties.some((property) => property.name === "N")) {
    const givenName = clean(contact.givenName);
    const familyName = clean(contact.familyName);
    lines.push(`N:${escapeText(familyName)};${escapeText(givenName || (!familyName ? name : ""))};;;`);
  }
  for (const { group, name: key, params, value } of properties) {
    if (key === "FN" && !value.trim()) continue;
    const header = [group ? `${group}.${key}` : key, ...params].join(";");
    lines.push(`${header}:${value.replace(/[\r\n\u0000]/g, "")}`);
  }
  if (!contact.vcardProperties) {
    for (const phone of contact.phones || []) lines.push(`TEL;TYPE=CELL:${escapeText(formatPhone(phone))}`);
    for (const email of contact.emails || []) lines.push(`EMAIL;TYPE=INTERNET:${escapeText(clean(email))}`);
    const id = telegramId(contact.telegramId);
    if (id) lines.push(`X-TELEGRAM-ID:${id}`);
    if (id && !contact.phones?.length && !contact.usernames?.length) lines.push(`NOTE:Telegram ID ${id}`);
  }
  const telegramUrls = new Set(properties.filter((property) => property.name === "URL").map((property) => telegramNameFromUrl(property.value).toLowerCase()));
  for (const username of (contact.usernames || []).map(telegramUsername).filter(Boolean)) {
    if (!telegramUrls.has(username.toLowerCase())) {
      lines.push(`URL:https://t.me/${username}`);
      telegramUrls.add(username.toLowerCase());
    }
  }
  lines.push("END:VCARD");
  return lines.map(foldLine).join("\r\n");
}

export function writeVCard(contacts) {
  return contacts.length ? `${contacts.map(encodeContact).join("\r\n")}\r\n` : "";
}
