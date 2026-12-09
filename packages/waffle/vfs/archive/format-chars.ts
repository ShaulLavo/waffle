/** UTF-16 code units the archive control-JSON parser and the entry-name rules branch on. */
export const Ascii = {
  NUL: 0x00,
  TAB: 0x09,
  LINE_FEED: 0x0a,
  CARRIAGE_RETURN: 0x0d,
  SPACE: 0x20,
  QUOTE: 0x22,
  PLUS: 0x2b,
  COMMA: 0x2c,
  MINUS: 0x2d,
  DOT: 0x2e,
  SLASH: 0x2f,
  DIGIT_ZERO: 0x30,
  DIGIT_NINE: 0x39,
  COLON: 0x3a,
  UPPER_E: 0x45,
  BACKSLASH: 0x5c,
  LOWER_B: 0x62,
  LOWER_E: 0x65,
  LOWER_F: 0x66,
  LOWER_N: 0x6e,
  LOWER_R: 0x72,
  LOWER_T: 0x74,
  LOWER_U: 0x75,
  OPEN_BRACE: 0x7b,
  CLOSE_BRACE: 0x7d,
} as const;

/** The UTF-16 surrogate halves a JSON string may only carry as a pair. */
export const Utf16Surrogate = {
  HIGH_MIN: 0xd800,
  HIGH_MAX: 0xdbff,
  LOW_MIN: 0xdc00,
  LOW_MAX: 0xdfff,
} as const;

/** Deepest object nesting the control JSON allows. */
export const CONTROL_JSON_MAX_DEPTH = 3;
export const U32_MAX = 0xffff_ffff;
