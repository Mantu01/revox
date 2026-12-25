const INDEPENDENT_VOWELS: Record<string, string> = {
  "\u0905": "a",
  "\u0906": "aa",
  "\u0907": "i",
  "\u0908": "ee",
  "\u0909": "u",
  "\u090A": "oo",
  "\u090B": "ri",
  "\u090F": "e",
  "\u0910": "ai",
  "\u0913": "o",
  "\u0914": "au",
  "\u090D": "ae",
  "\u0911": "au"
};

const CONSONANTS: Record<string, string> = {
  "\u0915": "k",
  "\u0916": "kh",
  "\u0917": "g",
  "\u0918": "gh",
  "\u0919": "ng",
  "\u091A": "ch",
  "\u091B": "chh",
  "\u091C": "j",
  "\u091D": "jh",
  "\u091E": "ny",
  "\u091F": "t",
  "\u0920": "th",
  "\u0921": "d",
  "\u0922": "dh",
  "\u0923": "n",
  "\u0924": "t",
  "\u0925": "th",
  "\u0926": "d",
  "\u0927": "dh",
  "\u0928": "n",
  "\u092A": "p",
  "\u092B": "ph",
  "\u092C": "b",
  "\u092D": "bh",
  "\u092E": "m",
  "\u092F": "y",
  "\u0930": "r",
  "\u0932": "l",
  "\u0935": "v",
  "\u0936": "sh",
  "\u0937": "sh",
  "\u0938": "s",
  "\u0939": "h",
  "\u0958": "q",
  "\u0959": "kh",
  "\u095A": "gh",
  "\u095B": "z",
  "\u095C": "r",
  "\u095D": "rh",
  "\u095E": "f",
  "\u095F": "y"
};

const MATRAS: Record<string, string> = {
  "\u093E": "aa",
  "\u093F": "i",
  "\u0940": "ee",
  "\u0941": "u",
  "\u0942": "oo",
  "\u0943": "ri",
  "\u0947": "e",
  "\u0948": "ai",
  "\u094B": "o",
  "\u094C": "au",
  "\u0945": "ae",
  "\u0949": "au"
};

const DIGITS: Record<string, string> = {
  "\u0966": "0",
  "\u0967": "1",
  "\u0968": "2",
  "\u0969": "3",
  "\u096A": "4",
  "\u096B": "5",
  "\u096C": "6",
  "\u096D": "7",
  "\u096E": "8",
  "\u096F": "9"
};

const VIRAMA = "\u094D";
const NUKTA = "\u093C";

const NUKTA_OVERRIDES: Record<string, string> = {
  "\u0915": "q",
  "\u0916": "kh",
  "\u0917": "gh",
  "\u091C": "z",
  "\u0921": "r",
  "\u0922": "rh",
  "\u092B": "f"
};

export function containsDevanagari(text: string): boolean {
  return /[\u0900-\u097F]/.test(text);
}

export function detectLanguageTag(text: string): "en" | "hi" | "hinglish" {
  const hasDev = containsDevanagari(text);
  const hasLat = /[A-Za-z]/.test(text);
  if (hasDev && hasLat) {
    return "hinglish";
  }
  return hasDev ? "hi" : "en";
}

export function toRomanHinglish(input: string): string {
  if (!containsDevanagari(input)) {
    return input;
  }
  const chars = Array.from(input);
  let out = "";

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const next = chars[i + 1];

    if (ch in DIGITS) {
      out += DIGITS[ch];
      continue;
    }
    if (ch === "\u0964") {
      out += ".";
      continue;
    }
    if (ch === "\u0965") {
      out += ".";
      continue;
    }
    if (ch === "\u0902" || ch === "\u0901") {
      out += "n";
      continue;
    }
    if (ch === "\u0903") {
      out += "h";
      continue;
    }
    if (ch in INDEPENDENT_VOWELS) {
      out += INDEPENDENT_VOWELS[ch];
      continue;
    }
    if (ch in CONSONANTS) {
      let base = CONSONANTS[ch]!;
      let cursor = i + 1;
      if (chars[cursor] === NUKTA) {
        base = NUKTA_OVERRIDES[ch] ?? base;
        cursor += 1;
      }
      const after = chars[cursor];
      if (after === VIRAMA) {
        out += base;
        i = cursor;
        continue;
      }
      if (after && after in MATRAS) {
        out += base + MATRAS[after];
        i = cursor;
        continue;
      }
      const isWordEnd =
        !after ||
        /[\s.,!?;:\-()"'\u0964\u0965]/.test(after) ||
        !(after in CONSONANTS || after in INDEPENDENT_VOWELS);
      out += isWordEnd ? base : `${base}a`;
      i = cursor - 1;
      continue;
    }
    if (ch in MATRAS) {
      out += MATRAS[ch];
      continue;
    }
    if (ch === VIRAMA || ch === NUKTA) {
      continue;
    }
    if (next === NUKTA) {
      continue;
    }
    out += ch;
  }

  return out;
}
