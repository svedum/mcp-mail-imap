/**
 * Cyrillic single-byte charsets Bun's TextDecoder lacks (koi8-u and ibm866 it
 * has). postal-mime falls back to windows-1252 for an unknown label and turns
 * Russian mail into mojibake. The MCP process installs this once at start.
 */

/** Bytes 0x80–0xFF of each charset, from the WHATWG Encoding Standard. */
const HIGH_HALVES: Record<string, string> = {
  "windows-1251":
    "ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕїАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя",
  "koi8-r":
    "─│┌┐└┘├┤┬┴┼▀▄█▌▐░▒▓⌠■∙√≈≤≥\u00a0⌡°²·÷═║╒ё╓╔╕╖╗╘╙╚╛╜╝╞╟╠╡Ё╢╣╤╥╦╧╨╩╪╫╬©юабцдефгхийклмнопярстужвьызшэщчъЮАБЦДЕФГХИЙКЛМНОПЯРСТУЖВЬЫЗШЭЩЧЪ",
  "iso-8859-5":
    "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0ЁЂЃЄЅІЇЈЉЊЋЌ\u00adЎЏАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя№ёђѓєѕіїјљњћќ§ўџ",
};

/** Label spellings (lowercase, no x-/cs- prefix, no separators) → charset. */
const LABELS = new Map<string, string>([
  ["windows1251", "windows-1251"],
  ["cp1251", "windows-1251"],
  ["ms1251", "windows-1251"],
  ["koi8r", "koi8-r"],
  ["koi8", "koi8-r"],
  ["iso88595", "iso-8859-5"],
  ["isoir144", "iso-8859-5"],
  ["cyrillic", "iso-8859-5"],
  ["isolatincyrillic", "iso-8859-5"],
]);

function legacyCharset(label: string): string | null {
  const normalized = label
    .trim()
    .toLowerCase()
    .replace(/^(?:x-|cs)/u, "")
    .replace(/[\s._-]+/gu, "");
  return LABELS.get(normalized) ?? null;
}

class SingleByteDecoder {
  readonly fatal = false;
  readonly ignoreBOM = false;
  constructor(
    readonly encoding: string,
    private readonly highHalf: string,
  ) {}

  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return "";
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
    let out = "";
    for (const byte of bytes) {
      out +=
        byte < 0x80
          ? String.fromCharCode(byte)
          : (this.highHalf[byte - 0x80] ?? "\ufffd");
    }
    return out;
  }
}

/**
 * Wrap `globalThis.TextDecoder` so the labels above decode even where the
 * runtime refuses them; labels the runtime knows go to it untouched.
 * Returns the restore function.
 */
export function installLegacyCharsets(): () => void {
  const Native = globalThis.TextDecoder;
  type Options = ConstructorParameters<typeof TextDecoder>[1];
  function Decoder(label?: string, options?: Options) {
    try {
      return new Native(
        label as ConstructorParameters<typeof TextDecoder>[0],
        options,
      );
    } catch (error) {
      const charset = label ? legacyCharset(label) : null;
      const highHalf = charset ? HIGH_HALVES[charset] : undefined;
      if (!charset || !highHalf) throw error;
      return new SingleByteDecoder(charset, highHalf);
    }
  }
  Decoder.prototype = Native.prototype;
  globalThis.TextDecoder = Decoder as unknown as typeof TextDecoder;
  return () => {
    globalThis.TextDecoder = Native;
  };
}
