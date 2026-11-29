// CSS colour parsing and terminal colour conversion.

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0..1 */
  a: number;
}

const clamp255 = (value: number) => (value < 0 ? 0 : value > 255 ? 255 : Math.round(value));

function number(token: string, percentScale: number): number {
  if (token === "none") return 0;
  return token.endsWith("%") ? (parseFloat(token) / 100) * percentScale : parseFloat(token);
}

function linearToSrgb(value: number): number {
  const v = value <= 0.0031308 ? 12.92 * value : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
  return clamp255(v * 255);
}

function oklabToRgb(l: number, a: number, b: number): [number, number, number] {
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const L = l_ ** 3;
  const M = m_ ** 3;
  const S = s_ ** 3;
  return [
    linearToSrgb(4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S),
    linearToSrgb(-1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S),
    linearToSrgb(-0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S),
  ];
}

function labToRgb(l: number, a: number, b: number): [number, number, number] {
  // CIE Lab (D50) to XYZ, adapted to D65, to linear sRGB.
  const fy = (l + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const e = 216 / 24389;
  const k = 24389 / 27;
  const x = (fx ** 3 > e ? fx ** 3 : (116 * fx - 16) / k) * 0.96422;
  const y = l > k * e ? fy ** 3 : l / k;
  const z = (fz ** 3 > e ? fz ** 3 : (116 * fz - 16) / k) * 0.82521;
  const xd = 0.9555766 * x - 0.0230393 * y + 0.0631636 * z;
  const yd = -0.0282895 * x + 1.0099416 * y + 0.0210077 * z;
  const zd = 0.0122982 * x - 0.020483 * y + 1.3299098 * z;
  return [
    linearToSrgb(3.2404542 * xd - 1.5371385 * yd - 0.4985314 * zd),
    linearToSrgb(-0.969266 * xd + 1.8760108 * yd + 0.041556 * zd),
    linearToSrgb(0.0556434 * xd - 0.2040259 * yd + 1.0572252 * zd),
  ];
}

const cache = new Map<string, Rgba | null>();

/**
 * Parse a computed-style colour. Computed values are almost always
 * `rgb()`/`rgba()`, but colours authored in other spaces (oklch is common in
 * current CSS frameworks) keep their notation. Returns null when the notation
 * is not understood.
 */
export function parseColor(input: string | undefined): Rgba | null {
  if (!input) return null;
  const hit = cache.get(input);
  if (hit !== undefined) return hit;
  const result = parseUncached(input.trim().toLowerCase());
  if (cache.size > 5000) cache.clear();
  cache.set(input, result);
  return result;
}

function parseUncached(text: string): Rgba | null {
  if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const match = /^([a-z-]+)\((.*)\)$/.exec(text);
  if (!match) return null;
  const fn = match[1]!;
  const [body, alphaPart] = match[2]!.split("/").map((part) => part.trim());
  const tokens = body!.split(/[\s,]+/).filter(Boolean);
  let alpha = 1;
  if (alphaPart !== undefined) alpha = number(alphaPart, 1);
  else if ((fn === "rgba" || fn === "hsla") && tokens.length === 4) alpha = number(tokens.pop()!, 1);
  alpha = Math.min(1, Math.max(0, alpha));

  let rgb: [number, number, number];
  switch (fn) {
    case "rgb":
    case "rgba":
      if (tokens.length < 3) return null;
      rgb = [clamp255(number(tokens[0]!, 255)), clamp255(number(tokens[1]!, 255)), clamp255(number(tokens[2]!, 255))];
      break;
    case "oklab":
      rgb = oklabToRgb(number(tokens[0]!, 1), number(tokens[1]!, 0.4), number(tokens[2]!, 0.4));
      break;
    case "oklch": {
      const chroma = number(tokens[1]!, 0.4);
      const hue = (parseFloat(tokens[2]!) || 0) * (Math.PI / 180);
      rgb = oklabToRgb(number(tokens[0]!, 1), chroma * Math.cos(hue), chroma * Math.sin(hue));
      break;
    }
    case "lab":
      rgb = labToRgb(number(tokens[0]!, 100), number(tokens[1]!, 125), number(tokens[2]!, 125));
      break;
    case "lch": {
      const chroma = number(tokens[1]!, 150);
      const hue = (parseFloat(tokens[2]!) || 0) * (Math.PI / 180);
      rgb = labToRgb(number(tokens[0]!, 100), chroma * Math.cos(hue), chroma * Math.sin(hue));
      break;
    }
    case "color": {
      // color(srgb r g b); wider gamuts are approximated by clamping.
      const space = tokens.shift();
      if (tokens.length < 3) return null;
      const channels = tokens.slice(0, 3).map((token) => number(token, 1));
      rgb =
        space === "srgb-linear"
          ? [linearToSrgb(channels[0]!), linearToSrgb(channels[1]!), linearToSrgb(channels[2]!)]
          : [clamp255(channels[0]! * 255), clamp255(channels[1]! * 255), clamp255(channels[2]! * 255)];
      break;
    }
    default:
      return null;
  }
  if (rgb.some((channel) => Number.isNaN(channel))) return null;
  return { r: rgb[0], g: rgb[1], b: rgb[2], a: alpha };
}

/** Pack to 0xRRGGBB. */
export const pack = (r: number, g: number, b: number): number => (r << 16) | (g << 8) | b;

/** Composite `fg` with the given opacity over an opaque packed background. */
export function blendOver(fg: Rgba, opacity: number, bg: number): number {
  const a = fg.a * opacity;
  if (a >= 0.999) return pack(fg.r, fg.g, fg.b);
  const br = (bg >> 16) & 255;
  const bgG = (bg >> 8) & 255;
  const bb = bg & 255;
  return pack(
    Math.round(fg.r * a + br * (1 - a)),
    Math.round(fg.g * a + bgG * (1 - a)),
    Math.round(fg.b * a + bb * (1 - a)),
  );
}

export function mix(a: number, b: number, amount: number): number {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return pack(
    Math.round(ar + (br - ar) * amount),
    Math.round(ag + (bg - ag) * amount),
    Math.round(ab + (bb - ab) * amount),
  );
}

/** Perceived brightness, 0..255. */
export function luma(color: number): number {
  return (((color >> 16) & 255) * 299 + ((color >> 8) & 255) * 587 + (color & 255) * 114) / 1000;
}

const CUBE = [0, 95, 135, 175, 215, 255];

function nearestCubeIndex(value: number): number {
  let best = 0;
  for (let i = 1; i < 6; i++) if (Math.abs(CUBE[i]! - value) < Math.abs(CUBE[best]! - value)) best = i;
  return best;
}

const cache256 = new Map<number, number>();

/** Nearest xterm 256-colour palette index (colour cube or grey ramp). */
export function to256(color: number): number {
  const hit = cache256.get(color);
  if (hit !== undefined) return hit;
  const r = (color >> 16) & 255, g = (color >> 8) & 255, b = color & 255;
  const ri = nearestCubeIndex(r), gi = nearestCubeIndex(g), bi = nearestCubeIndex(b);
  const cubeDistance = (CUBE[ri]! - r) ** 2 + (CUBE[gi]! - g) ** 2 + (CUBE[bi]! - b) ** 2;
  const grey = Math.round((r + g + b) / 3);
  const greyIndex = Math.max(0, Math.min(23, Math.round((grey - 8) / 10)));
  const greyValue = 8 + greyIndex * 10;
  const greyDistance = (greyValue - r) ** 2 + (greyValue - g) ** 2 + (greyValue - b) ** 2;
  const result = greyDistance < cubeDistance ? 232 + greyIndex : 16 + 36 * ri + 6 * gi + bi;
  if (cache256.size > 20000) cache256.clear();
  cache256.set(color, result);
  return result;
}

const ANSI16: number[] = [
  0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0,
  0x808080, 0xff0000, 0x00ff00, 0xffff00, 0x0000ff, 0xff00ff, 0x00ffff, 0xffffff,
];

/** Nearest of the 16 basic ANSI colours. */
export function to16(color: number): number {
  const r = (color >> 16) & 255, g = (color >> 8) & 255, b = color & 255;
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < 16; i++) {
    const c = ANSI16[i]!;
    const distance = (((c >> 16) & 255) - r) ** 2 + (((c >> 8) & 255) - g) ** 2 + ((c & 255) - b) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}
