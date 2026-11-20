import { CHARACTERS, UNUSED_NOTEBOOK_ID } from './characters.js';

export function buildAllSeats(existingPlayers) {
  return CHARACTERS.map((char, i) => {
    const prev = Array.isArray(existingPlayers) ? existingPlayers[i] : undefined;
    return {
      id: prev?.id ?? `player-${i + 1}`,
      name: prev?.name !== undefined ? prev.name : char.name,
      characterId: char.id,
      characterName: char.name,
      score: typeof prev?.score === 'number' ? prev.score : 0,
    };
  });
}

export function formatPlayerLabel(player) {
  return player.name === player.characterName
    ? player.characterName
    : `${player.name} (${player.characterName})`;
}

export function getWordKeys(word) {
  const keys = [];
  const ru = String(word.ru || '').trim().toLowerCase();
  const en = String(word.en || '').trim().toLowerCase();
  if (ru) keys.push(`ru:${ru}`);
  if (en) keys.push(`en:${en}`);
  return keys;
}

export function isWordUsed(word, usedWordKeys, languageMode) {
  const ruKey = `ru:${String(word.ru || '').trim().toLowerCase()}`;
  const enKey = `en:${String(word.en || '').trim().toLowerCase()}`;

  if (languageMode === 'RU_ONLY') {
    return usedWordKeys.has(ruKey);
  }
  if (languageMode === 'EN_ONLY') {
    return usedWordKeys.has(enKey);
  }
  return usedWordKeys.has(ruKey) || usedWordKeys.has(enKey);
}

export function pickRandomWord(
  packs,
  selectedPackIds,
  usedWordKeys,
  languageMode = 'BOTH',
  lastPassword = null
) {
  const activePacks = packs.filter((p) => selectedPackIds.includes(p.id));
  const poolPacks = activePacks.length > 0 ? activePacks : packs;

  const combined = [];
  for (const pack of poolPacks) {
    for (const word of pack.words) {
      combined.push({ word, packTitle: pack.title });
    }
  }

  if (combined.length === 0) {
    return {
      word: { ru: 'молоток', en: 'hammer' },
      packTitle: 'Базовый набор',
      poolReset: false,
    };
  }

  const unused = combined.filter((item) => !isWordUsed(item.word, usedWordKeys, languageMode));
  if (unused.length > 0) {
    const idx = Math.floor(Math.random() * unused.length);
    return { ...unused[idx], poolReset: false };
  }

  const withoutImmediateRepeat =
    lastPassword && combined.length > 1
      ? combined.filter(
          (item) =>
            item.word.ru.trim().toLowerCase() !== lastPassword.ru.trim().toLowerCase() &&
            item.word.en.trim().toLowerCase() !== lastPassword.en.trim().toLowerCase()
        )
      : combined;

  const candidates = withoutImmediateRepeat.length > 0 ? withoutImmediateRepeat : combined;
  const idx = Math.floor(Math.random() * candidates.length);
  return { ...candidates[idx], poolReset: true };
}

function buildRandomDerangement(items) {
  const n = items.length;
  if (n <= 1) return [...items];

  const candidate = [...items];
  for (let attempt = 0; attempt < 24; attempt++) {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidate[i], candidate[j]] = [candidate[j], candidate[i]];
    }
    if (candidate.every((p, idx) => p.id !== items[idx].id)) {
      return candidate;
    }
  }

  const shift = 1 + Math.floor(Math.random() * (n - 1));
  return items.map((_, idx) => items[(idx + shift) % n]);
}

export function pluralizePoints(count) {
  const mod100 = Math.abs(count) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 19) return 'очков';
  if (mod10 === 1) return 'очко';
  if (mod10 >= 2 && mod10 <= 4) return 'очка';
  return 'очков';
}

export function generateRoundState({
  roundNumber,
  firstPlayerIndex,
  players,
  packs,
  config,
  usedWordKeys,
  lastPassword,
}) {
  const { word, packTitle, poolReset } = pickRandomWord(
    packs,
    config.selectedPackIds,
    usedWordKeys,
    config.languageMode,
    lastPassword
  );

  // Official 3-player rule: 4 notebooks in play (3 players + 1 unused 4th notebook on table).
  const slotIds =
    players.length === 3
      ? [...players.map((p) => p.id), UNUSED_NOTEBOOK_ID]
      : players.map((p) => p.id);

  const shuffledSlots = [...slotIds];
  for (let i = shuffledSlots.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledSlots[i], shuffledSlots[j]] = [shuffledSlots[j], shuffledSlots[i]];
  }
  const spyPlayerIds = shuffledSlots.slice(0, 2);

  // Official 7-8 player citizen hints
  const citizenHints = {};
  let citizenHintAnchorId = null;

  if (players.length >= 7 && config.enableCitizenHints) {
    const citizens = players.filter((p) => !spyPlayerIds.includes(p.id));
    if (citizens.length > 1) {
      if (config.citizenHintMode === 'CLASSIC_SINGLE') {
        const anchor = citizens[Math.floor(Math.random() * citizens.length)];
        citizenHintAnchorId = anchor.id;
        const anchorLabel = formatPlayerLabel(anchor);
        for (const citizen of citizens) {
          citizenHints[citizen.id] = anchorLabel;
        }
      } else {
        const assignedTargets = buildRandomDerangement(citizens);
        citizens.forEach((citizen, idx) => {
          citizenHints[citizen.id] = formatPlayerLabel(assignedTargets[idx]);
        });
      }
    }
  }

  const safeFirstIdx = firstPlayerIndex % players.length;
  const firstPlayer = players[safeFirstIdx];
  const leaderChar = CHARACTERS.find((c) => c.id === firstPlayer.characterId) ?? CHARACTERS[0];

  const missionConstraint = config.enableMissionLeaders
    ? {
        leaderName: formatPlayerLabel(firstPlayer),
        leaderCharacterName: leaderChar.name,
        leaderBio: leaderChar.bio,
        title: leaderChar.missionTitle,
        constraint: leaderChar.missionConstraint,
        examples: leaderChar.missionExamples,
      }
    : null;

  const roundPoints = {};
  for (const p of players) {
    roundPoints[p.id] = 0;
  }

  return {
    poolReset,
    round: {
      roundId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      roundNumber,
      firstPlayerIndex: safeFirstIdx,
      password: word,
      packTitle,
      spyPlayerIds,
      citizenHints,
      citizenHintAnchorId,
      missionLeaderId: config.enableMissionLeaders ? firstPlayer.id : null,
      missionConstraint,
      revealIndex: 0,
      encodingCircle: 1,
      encodingTurnOffset: 0,
      roundPoints,
    },
  };
}
