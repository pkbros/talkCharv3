/**
 * Phoneme-to-viseme and viseme-to-SVG-mouth-shape mappings for InterviewerAvatar.
 */

export const PHONEME_TO_VISEME = {
  // Bilabials
  p: "PP",
  b: "PP",
  m: "PP",
  w: "OU",
  // Labiodentals
  f: "FF",
  v: "FF",
  // Dentals
  "θ": "TH",
  "ð": "TH",
  // Alveolars
  t: "DD",
  d: "DD",
  n: "NN",
  s: "SS",
  z: "SS",
  l: "NN",
  "ɾ": "DD",
  // Post-alveolars
  "ʃ": "CH",
  "ʒ": "CH",
  "tʃ": "CH",
  "dʒ": "CH",
  // Palatals
  j: "II",
  // Velars
  k: "KK",
  "ɡ": "KK",
  "ŋ": "KK",
  // Rhotics
  r: "RR",
  "ɹ": "RR",
  "ɻ": "RR",
  // Glottals
  h: "HH",
  "ʔ": "sil",
  // Short vowels
  "ɪ": "II",
  "ɛ": "EH",
  "æ": "AA",
  "ʌ": "AA",
  "ɑ": "AA",
  "ɒ": "AA",
  "ɔ": "OH",
  "ʊ": "OU",
  "ə": "AA",
  "ɐ": "AA",
  // Long vowels (ː already stripped or included)
  "iː": "II",
  "uː": "OU",
  "ɑː": "AA",
  "ɔː": "OH",
  "ɜː": "EH",
  "ɪː": "II",
  // Diphthongs — use start viseme, blend to end
  "eɪ": "EH",
  "aɪ": "AA",
  "ɔɪ": "OH",
  "aʊ": "AA",
  "oʊ": "OH",
  "ɪə": "II",
  "eə": "EH",
  "ʊə": "OU",
  // R-colored
  "ɚ": "EH",
  "ɝ": "EH",
  // Modifiers — strip before lookup
  "ː": null,
  "ˈ": null,
  "ˌ": null,
  // Silence
  sp: "sil",
};

export const VISEME_TO_MOUTH = {
  sil: "B_M_P",
  PP: "B_M_P",
  FF: "F_V",
  TH: "T_H",
  DD: "C_D_N_S_T_X_Y_Z",
  KK: "G_K",
  SS: "C_D_N_S_T_X_Y_Z",
  NN: "C_D_N_S_T_X_Y_Z",
  CH: "CH_J_SH",
  RR: "L",
  AA: "A_E_I",
  II: "Ee",
  HH: "A_E_I",
  EH: "E",
  OH: "O",
  OU: "U",
};

export const MOUTH_SHAPES = Object.freeze([
  "B_M_P",
  "F_V",
  "T_H",
  "C_D_N_S_T_X_Y_Z",
  "G_K",
  "CH_J_SH",
  "L",
  "A_E_I",
  "Ee",
  "E",
  "O",
  "U",
]);

export const INTERVIEWER_EMOTIONS = Object.freeze([
  "neutral",
  "warm",
  "skeptical",
  "thinking",
  "impressed",
  "serious",
]);

export const INTERVIEWER_POSES = Object.freeze([
  "idle",
  "listening",
  "note_taking",
  "thinking",
  "explaining",
  "probing",
  "arms_crossed",
  "chin_rest",
  "nod_lean",
]);

/**
 * Resolve a raw IPA phoneme token into one of the 16 viseme keys.
 * Strips stress/length marks [ːˈˌ] when needed and falls back to "sil".
 *
 * @param {string} rawPhoneme
 * @returns {string}
 */
export function resolveViseme(rawPhoneme) {
  if (typeof rawPhoneme !== "string") {
    return "sil";
  }
  const trimmed = rawPhoneme.trim();
  if (!trimmed) {
    return "sil";
  }
  if (PHONEME_TO_VISEME[trimmed]) {
    return PHONEME_TO_VISEME[trimmed];
  }
  const withoutStress = trimmed.replace(/[ˈˌ]/g, "");
  if (PHONEME_TO_VISEME[withoutStress]) {
    return PHONEME_TO_VISEME[withoutStress];
  }
  const stripped = trimmed.replace(/[ːˈˌ]/g, "");
  return PHONEME_TO_VISEME[stripped] || "sil";
}

/**
 * Resolve a viseme key (or raw phoneme) to one of the 12 SVG mouth shape IDs.
 *
 * @param {string} visemeOrPhoneme
 * @returns {string}
 */
export function resolveMouthShape(visemeOrPhoneme) {
  if (typeof visemeOrPhoneme === "string" && VISEME_TO_MOUTH[visemeOrPhoneme]) {
    return VISEME_TO_MOUTH[visemeOrPhoneme];
  }
  const viseme = resolveViseme(visemeOrPhoneme);
  return VISEME_TO_MOUTH[viseme] || "B_M_P";
}
