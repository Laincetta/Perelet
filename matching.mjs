const MAX_CANDIDATES = 12;

function strings(values) {
  return Array.isArray(values)
    ? values.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean)
    : [];
}

function normalizedText(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase();
}

function nameKey(value) {
  return (normalizedText(value).match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).sort().join(' ');
}

function compactText(value) {
  return normalizedText(value).replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

function usernameKey(value) {
  return normalizedText(value)
    .replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//, '')
    .replace(/^@/, '')
    .replace(/\/$/, '');
}

function phoneProfile(value, defaultCountry) {
  const raw = normalizedText(value).replace(/^tel:/, '');
  const extensionMatch = raw.match(/(?:;ext=|ext(?:ension)?\.?\s*|доб(?:авочный)?\.?\s*|[xх]\s*|#)(\d{1,10})$/);
  const extension = extensionMatch?.[1] ?? '';
  const number = extensionMatch ? raw.slice(0, extensionMatch.index).trim() : raw;
  const digits = number.replace(/[\s().-]/g, '');
  const explicit = /^(?:\+|00)[1-9]\d{6,14}$/.test(digits);
  if (!explicit && !/^\d{5,15}$/.test(digits)) {
    return { key: `raw:${raw}`, base: '', extension, comparable: false };
  }

  let base = digits;
  if (explicit) {
    base = digits.startsWith('+') ? digits : `+${digits.slice(2)}`;
  } else if (defaultCountry === 'RU' && /^(?:7|8)?[3489]\d{9}$/.test(digits)) {
    base = `+7${digits.slice(-10)}`;
  }

  return { key: `${base};${extension}`, base, extension, comparable: base.length >= 7 };
}

function profile(contact, defaultCountry) {
  const name = contact.nameIsFallback ? '' : nameKey(contact.name);
  const usernames = new Set(strings(contact.usernames).map(usernameKey).filter(Boolean));
  const nicknames = new Set(strings(contact.nicknames).map(normalizedText));
  const displayName = normalizedText(contact.name);
  const displayHandle = /^@[a-z0-9_]{2,64}$/.test(displayName) ? displayName : '';
  const phones = strings(contact.phones).map(value => phoneProfile(value, defaultCountry));
  return {
    contact,
    compactName: compactText(name),
    usernames,
    nicknames,
    aliasKeys: new Set([...usernames, ...nicknames, displayHandle].map(compactText).filter(Boolean)),
    phones,
    phoneKeys: new Set(phones.map(phone => phone.key)),
    emails: new Set(strings(contact.emails).map(normalizedText)),
    telegramId: String(contact.telegramId ?? '').trim().replace(/^0+(?=\d)/, ''),
    details: new Set(strings(contact.details)),
  };
}

function possiblePhoneMatch(first, second) {
  if (!first.comparable || !second.comparable) return false;
  if (first.base === second.base) return first.extension !== second.extension;
  if (first.base.startsWith('+') && second.base.startsWith('+')) return false;

  const a = first.base.replace(/^\+/, '');
  const b = second.base.replace(/^\+/, '');
  if (a.endsWith(b) || b.endsWith(a)) return true;
  if (a.startsWith('0') && b.endsWith(a.slice(1)) && a.length >= 8) return true;
  if (b.startsWith('0') && a.endsWith(b.slice(1)) && b.length >= 8) return true;

  return /^7\d{10}$/.test(a) && b === `8${a.slice(1)}`
    || /^7\d{10}$/.test(b) && a === `8${b.slice(1)}`;
}

function withoutCharacter(characters, index) {
  return characters.slice(0, index).join('') + characters.slice(index + 1).join('');
}

function fuzzyKeys(value) {
  if (!value) return [];
  const characters = [...value];
  if (characters.length < 4 || characters.length > 48) return [value];
  return [value, ...characters.map((_, index) => withoutCharacter(characters, index))];
}

function similarText(first, second) {
  if (first === second) return true;
  const a = [...first];
  const b = [...second];
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;

  let start = 0;
  while (a[start] === b[start]) start += 1;
  if (a.length > b.length) return withoutCharacter(a, start) === second;
  if (b.length > a.length) return withoutCharacter(b, start) === first;
  if (withoutCharacter(a, start) === withoutCharacter(b, start)) return true;
  if (start + 1 >= a.length) return false;

  [a[start], a[start + 1]] = [a[start + 1], a[start]];
  return a.join('') === second;
}

function collectKeys(record) {
  const keys = new Set();
  for (const phone of record.phones) {
    keys.add(`phone:${phone.key}`);
    if (phone.comparable) keys.add(`phoneSuffix:${phone.base.slice(-7)}`);
  }
  for (const email of record.emails) keys.add(`email:${email}`);
  for (const username of record.usernames) keys.add(`username:${username}`);
  if (record.telegramId) keys.add(`telegramId:${record.telegramId}`);
  for (const key of fuzzyKeys(record.compactName)) keys.add(`name:${key}`);
  for (const alias of record.aliasKeys) {
    for (const key of fuzzyKeys(alias)) keys.add(`alias:${key}`);
  }
  return keys;
}

function addToIndex(index, keys, record) {
  for (const key of keys) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(record);
  }
}

function compareCandidates(index, keys, record) {
  const seen = new Set();
  const comparisons = [];
  const indirectKeys = [];
  const consider = candidate => {
    if (seen.has(candidate)) return;
    seen.add(candidate);
    const comparison = compare(record, candidate);
    if (comparison) comparisons.push(comparison);
  };

  for (const key of keys) {
    if (key.startsWith('name:') || key.startsWith('alias:') || key.startsWith('phoneSuffix:')) {
      indirectKeys.push(key);
    } else {
      for (const candidate of index.get(key) ?? []) consider(candidate);
    }
  }
  for (const key of indirectKeys) {
    for (const candidate of index.get(key) ?? []) {
      if (seen.has(candidate)) continue;
      if (comparisons.length > MAX_CANDIDATES) return comparisons;
      consider(candidate);
    }
  }
  return comparisons;
}

function overlaps(first, second) {
  return [...first].some(value => second.has(value));
}

function hasExtraValues(first, second) {
  return [...first].some(value => !second.has(value));
}

function compare(first, second) {
  const sameTelegramId = Boolean(first.telegramId && first.telegramId === second.telegramId);
  const samePhone = first.phones.some(phone => phone.comparable && second.phoneKeys.has(phone.key));
  const sameUsername = overlaps(first.usernames, second.usernames);
  const sameEmail = overlaps(first.emails, second.emails);
  const sameName = Boolean(first.compactName && first.compactName === second.compactName);
  const weakPhone = !samePhone && (
    overlaps(first.phoneKeys, second.phoneKeys)
    || first.phones.some(a => second.phones.some(b => possiblePhoneMatch(a, b)))
  );
  const reasons = [];
  if (sameTelegramId) reasons.push('Совпадает Telegram ID');
  if (samePhone) reasons.push('Совпадает номер телефона');
  if (sameUsername) reasons.push('Совпадает @имя в Telegram');
  if (sameEmail) reasons.push('Совпадает электронная почта');
  if (weakPhone) reasons.push('Похожий номер телефона');
  if (reasons.length === 0) {
    if (sameName) reasons.push('Совпадает имя');
    else if (first.compactName && second.compactName && similarText(first.compactName, second.compactName)) {
      reasons.push('Похожее имя');
    }
    if ([...first.aliasKeys].some(a => [...second.aliasKeys].some(b => similarText(a, b)))) {
      reasons.push('Похожий ник');
    }
  }
  if (reasons.length === 0) return null;

  const strongMatch = (sameTelegramId && /^\d+$/.test(first.telegramId))
    || samePhone
    || (sameEmail && sameName)
    || (sameUsername && [...first.usernames].some(value =>
      /^[a-z0-9_]{2,64}$/.test(value) && second.usernames.has(value)
    ));
  const differentNames = Boolean(first.compactName && second.compactName && !sameName);
  const differentTelegramIds = Boolean(first.telegramId && second.telegramId && !sameTelegramId);
  const addsData = hasExtraValues(first.phoneKeys, second.phoneKeys)
    || hasExtraValues(first.emails, second.emails)
    || hasExtraValues(first.usernames, second.usernames)
    || hasExtraValues(first.nicknames, second.nicknames)
    || hasExtraValues(first.details, second.details)
    || Boolean(first.telegramId && !sameTelegramId && !samePhone);

  if ((strongMatch || sameEmail) && differentNames) reasons.push('Разные имена');
  if (differentTelegramIds) reasons.push('Разные Telegram ID');
  if ((strongMatch || sameEmail) && addsData) reasons.push('Есть дополнительные данные');
  return {
    contact: second.contact,
    reason: reasons.join(' · '),
    duplicate: Boolean(strongMatch && !differentNames && !differentTelegramIds && !addsData),
    sameName,
    sameTelegramId,
    differentNames: Boolean(strongMatch && differentNames),
    differentTelegramIds: Boolean(strongMatch && differentTelegramIds),
    score: 16 * Number(sameTelegramId) + 8 * Number(samePhone) + 8 * Number(sameUsername)
      + 4 * Number(sameEmail) + 2 * Number(weakPhone) + 2 * Number(sameName),
  };
}

export function matchContacts(sources, destination, options = {}) {
  const defaultCountry = String(options.defaultCountry ?? '').trim().toUpperCase();
  const index = new Map();
  const result = { fresh: [], review: [], duplicates: [] };
  for (const contact of destination) {
    const record = profile(contact, defaultCountry);
    addToIndex(index, collectKeys(record), record);
  }

  for (const contact of sources) {
    const record = profile(contact, defaultCountry);
    const keys = collectKeys(record);
    const comparisons = compareCandidates(index, keys, record).sort((a, b) => b.score - a.score);
    const conflictingNames = comparisons.some(comparison => comparison.differentNames);
    const conflictingTelegramIds = comparisons.some(comparison => comparison.differentTelegramIds);
    const duplicates = comparisons.filter(comparison => comparison.duplicate
      && (!conflictingNames || comparison.sameName || comparison.sameTelegramId)
      && (!conflictingTelegramIds || comparison.sameTelegramId));
    const matches = duplicates.length ? duplicates : comparisons;
    const candidates = matches.slice(0, MAX_CANDIDATES)
      .map(({ contact: candidate, reason }) => ({ contact: candidate, reason }));
    const item = {
      contact,
      candidates,
      reason: candidates[0]?.reason ?? 'Новый контакт',
      moreCandidates: matches.length > candidates.length,
    };

    if (duplicates.length) result.duplicates.push(item);
    else {
      if (comparisons.length) result.review.push(item);
      else result.fresh.push(item);
      addToIndex(index, keys, record);
    }
  }

  return result;
}
